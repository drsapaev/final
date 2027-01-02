"""Persist and replay payment results in the transaction that moves money."""
from __future__ import annotations

import json
import logging
from time import monotonic
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.models.payment import PaymentClientRequest

logger = logging.getLogger(__name__)


def reserve_cashier_writer(db: Session, *, deadline: float | None) -> bool:
    """Queue new cashier writes before taking any financial row locks.

    Single and grouped payments already serialize on the same reconciliation
    row, even for different patients. A delayed worker must not burn the
    next worker's 2 s financial lock timeout. Use a transaction-scoped
    reservation in the same database, never a second connection. Neither
    refunds nor external reconciliation take this reservation, so all
    existing row locks, evidence checks and timeouts remain mandatory.
    """
    if db.get_bind().dialect.name != "postgresql":
        return False

    if deadline is None:  # Direct service calls without REST admission.
        deadline = monotonic() + 2.0

    # Fast path, including the single permitted probe for zero-wait pools.
    # Queue at most one connection per event loop. PostgreSQL wakes waiters
    # as the lock is released, without periodic probes or barging retries.
    if deadline == 0 or monotonic() < deadline:
        acquired, previous_timeout = db.execute(
            text(
                "SELECT pg_catalog.pg_try_advisory_xact_lock("
                "pg_catalog.hashtextextended('clinic:cashier:reconciliation-writer', 0)),"
                " pg_catalog.current_setting('lock_timeout')"
            )
        ).one()
        if acquired and (deadline == 0 or monotonic() < deadline):
            return True

        remaining_ms = int((deadline - monotonic()) * 1000)
        if not acquired and remaining_ms > 0:
            # Zero milliseconds would disable the timeout entirely. The
            # volatile FROM function runs before the lock in the target
            # list. Restore the prior value before any financial statement.
            try:
                db.execute(
                    text(
                        "SELECT pg_catalog.pg_advisory_xact_lock("
                        "pg_catalog.hashtextextended('clinic:cashier:reconciliation-writer', 0))"
                        " FROM pg_catalog.set_config('lock_timeout', :budget, true)"
                    ),
                    {"budget": f"{remaining_ms}ms"},
                )
            except OperationalError as exc:
                code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)
                if code != "55P03":
                    raise
            else:
                db.execute(
                    text("SELECT pg_catalog.set_config('lock_timeout', :previous, true)"),
                    {"previous": previous_timeout},
                )
                if monotonic() < deadline:
                    return True
    db.rollback()
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Service temporarily busy",
        headers={"Retry-After": "1"},
    )


def find_payment_client_request(
    db: Session, client_request_id: str
) -> PaymentClientRequest | None:
    """Look up the idempotency anchor row for a client key (issue 3859).

    Module-level (not a closure) so the concurrent-race test can simulate
    a lookup that missed the winner's row before either request committed.
    """
    return (
        db.query(PaymentClientRequest)
        .filter(PaymentClientRequest.client_request_id == client_request_id)
        .first()
    )


def replay_payment_client_request(
    db: Session,
    client_request_id: str,
    endpoint: str,
    *,
    request_fingerprint: str | None = None,
    current_user_id: int | None = None,
    require_fingerprint: bool = False,
) -> dict[str, Any] | None:
    """Return the stored response payload for a duplicate client key.

    A repeated ``client_request_id`` must get the ORIGINAL operation's
    result (200 + stored snapshot), never a second payment row and never
    a re-derivation from today's DB state — the visit debt may have moved
    on since the first attempt, so re-running validation would 400 a
    legitimate retry. A key minted by the OTHER endpoint is refused with
    409 instead of being replayed through a mismatched response model.

    RETRO-FIN-001 (intent binding): the anchor also stores the SHA-256
    fingerprint of the original request's SEMANTIC intent (endpoint +
    patient/visit allocation + amount + method). A repeated key carrying
    a DIFFERENT intent is refused with 409
    ``client_request_id_intent_mismatch`` — it must never replay the
    original success as if the new intent had been charged. Historical
    anchors (fingerprint NULL, minted before this guard) keep the
    existing fingerprint compatibility for the verified anchor owner.
    A receipt with an unknown owner requires reconciliation.
    """
    stored = find_payment_client_request(db, client_request_id)
    if stored is None:
        return None
    if current_user_id is None or stored.created_by is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "reason": "client_request_id_owner_unverified",
                "message": "Владелец квитанции не подтверждён. Сверьте операцию перед повтором.",
            },
        )
    if stored.created_by != current_user_id:
        logger.warning("payment.client_request_owner_mismatch")
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "reason": "client_request_id_owner_mismatch",
                "message": (
                    "Ключ идемпотентности принадлежит другой учётной записи. "
                    "Сгенерируйте новый ключ для новой операции."
                ),
            },
        )
    if stored.endpoint != endpoint:
        logger.warning("payment.client_request_endpoint_mismatch")
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "reason": "client_request_id_endpoint_mismatch",
                "message": (
                    "Этот ключ идемпотентности был создан другим эндпоинтом "
                    "оплаты. Сгенерируйте новый ключ для новой операции."
                ),
            },
        )
    if (
        (require_fingerprint and not (request_fingerprint and stored.request_fingerprint))
        or (endpoint in {"refund", "billing"} and not stored.request_fingerprint)
        or (request_fingerprint is not None and stored.request_fingerprint is not None
            and stored.request_fingerprint != request_fingerprint)
    ):
        logger.warning("payment.client_request_intent_mismatch")
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "reason": "client_request_id_intent_mismatch",
                "message": (
                    "Ключ идемпотентности использован с другим платёжным "
                    "назначением (пациент/визит/сумма/метод). Сгенерируйте "
                    "новый ключ для новой операции."
                ),
            },
        )
    payload = stored.response_payload
    if isinstance(payload, str):  # Historical serialized JSON responses.
        try:
            payload = json.loads(payload)
        except ValueError:
            payload = None
    if not isinstance(payload, dict):
        raise HTTPException(status_code=409, detail="Запись платежа требует сверки")
    logger.info("payment.client_request_replayed")
    return payload


def commit_with_client_request(
    db: Session,
    *,
    client_request_id: str,
    endpoint: str,
    response_payload: dict[str, Any],
    created_by: int | None,
    request_fingerprint: str | None = None,
) -> dict[str, Any] | None:
    """Commit the payment rows together with their idempotency anchor.

    The anchor insert rides the CALLER-OWNED transaction (the payment
    service must be invoked with ``commit=False``), so a crash can never
    leave a payment without its anchor (duplicate charge window) or an
    anchor without its payment (phantom replay). A concurrent duplicate
    loses the unique-index race here: its whole transaction (payments +
    anchor) rolls back and the caller replays the winner's snapshot.

    RETRO-FIN-001: the anchor persists the request intent fingerprint.
    Concurrent recovery applies the same endpoint, intent and owner
    checks as an ordinary replay.

    Returns ``None`` on a clean commit, or the WINNER's stored payload
    when this request lost the concurrent race (the caller must replay it
    with 200 instead of surfacing an error to the cashier).
    """
    db.add(
        PaymentClientRequest(
            client_request_id=client_request_id,
            endpoint=endpoint,
            response_payload=response_payload,
            request_fingerprint=request_fingerprint,
            created_by=created_by,
        )
    )
    try:
        db.commit()
        logger.info("payment.client_request_committed")
        return None
    except IntegrityError:
        db.rollback()
        replay = replay_payment_client_request(
            db,
            client_request_id,
            endpoint,
            request_fingerprint=request_fingerprint,
            current_user_id=created_by,
        )
        if replay is not None:
            logger.info("payment.client_request_race_recovered")
            return replay
        if endpoint == "refund":
            raise HTTPException(status_code=409, detail="Запись возврата требует сверки") from None
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "reason": "payment_already_in_progress",
                "message": (
                    "Платёж с этим ключом уже обрабатывается. "
                    "Обновите список платежей."
                ),
            },
        )

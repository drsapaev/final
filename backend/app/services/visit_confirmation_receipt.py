"""Short-lived, read-only PWA ticket receipts.

Only the winning confirmation publishes a receipt, after commit. Neither an
invitation nor a page's random history locator on its own authorizes a read.
Redis carries sealed evidence, never a ticket authority or a clinical write.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
from datetime import UTC, datetime
from functools import lru_cache

import redis
from cryptography.fernet import Fernet, InvalidToken
from redis.backoff import NoBackoff
from redis.retry import Retry
from sqlalchemy.orm import Session

from app.core.config import settings
from app.crud.clinic import clinic_today
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.visit import Visit
from app.services.context_facades.patient_facade import lock_patient_subject

logger = logging.getLogger(__name__)
MAX_AGE = 900
_NAMESPACE = "visit-confirmation-receipt:v1:"


def _mac(purpose: str, value: str) -> str:
    return hmac.new(
        settings.SECRET_KEY.encode(), f"{_NAMESPACE}{purpose}:{value}".encode(), hashlib.sha256
    ).hexdigest()


def cookie_name() -> str:
    return "__Host-visit-browser" if settings.is_production else "visit-browser"


def browser_proof(value: str | None) -> str | None:
    if not value or not re.fullmatch(r"[a-f0-9]{96}", value):
        return None
    nonce, signature = value[:32], value[32:]
    return nonce if hmac.compare_digest(_mac("browser", nonce), signature) else None


def issue_cookie(existing: str | None) -> str:
    # Reuse a single browser secret. Parallel tabs have independent locators.
    nonce = browser_proof(existing) or secrets.token_hex(16)
    return nonce + _mac("browser", nonce)


@lru_cache(maxsize=1)
def _client(url: str) -> redis.Redis:
    return redis.Redis.from_url(
        url, socket_connect_timeout=0.25, socket_timeout=0.25, retry=Retry(NoBackoff(), 0)
    )


def _store() -> redis.Redis | None:
    url = os.getenv("REDIS_URL", "").strip()
    return _client(url) if url else None


def _timestamp(value: datetime) -> float:
    return (value if value.tzinfo else value.replace(tzinfo=UTC)).timestamp()


def _key(proof: str, selector: str) -> str:
    return _NAMESPACE + _mac("index", f"{proof}:{selector}")


def _cipher(proof: str) -> Fernet:
    key = bytes.fromhex(_mac("seal", proof))
    return Fernet(base64.urlsafe_b64encode(key))


def _snapshot(db: Session, patient: Patient, visit: Visit) -> tuple[str, list[int]] | None:
    """Bind exact active queue rows, not just their reusable numbers."""
    if (
        patient.is_deleted or visit.patient_id != patient.id or visit.status != "open"
        or visit.confirmation_channel not in {"pwa", "auto"}
        or not (visit.confirmed_by or "").startswith("pwa_")
        or not visit.confirmed_at or not visit.confirmation_token
        or not visit.confirmation_expires_at or visit.visit_date != clinic_today(db)
    ):
        return None
    rows = (
        db.query(
            OnlineQueueEntry.id, OnlineQueueEntry.number, DailyQueue.id,
            DailyQueue.queue_tag, DailyQueue.specialist_id, DailyQueue.queue_resource_id,
        )
        .join(DailyQueue, DailyQueue.id == OnlineQueueEntry.queue_id)
        .filter(
            OnlineQueueEntry.visit_id == visit.id,
            OnlineQueueEntry.patient_id == patient.id,
            OnlineQueueEntry.status.in_(("waiting", "called")),
            DailyQueue.active.is_(True),
            DailyQueue.day == visit.visit_date,
        )
        .order_by(OnlineQueueEntry.id)
        .with_for_update(read=True)
        .all()
    )
    if not rows:
        return None
    context = [
        patient.id, patient.user_id, patient.notification_owner_generation,
        visit.id, visit.doctor_id, visit.confirmation_context_epoch,
        visit.confirmation_channel, visit.confirmed_by, _timestamp(visit.confirmed_at),
        _timestamp(visit.confirmation_expires_at), _mac("current", visit.confirmation_token),
        visit.visit_date.isoformat(), [tuple(row) for row in rows],
    ]
    return _mac("context", json.dumps(context)), [row.number for row in rows]


def freeze_receipt(
    db: Session, *, browser: str | None, receipt_id: str | None, token: str,
    invitation_expires: datetime, visit: Visit, patient: Patient, queue_numbers: list[dict],
) -> tuple[str, str, bytes, int] | None:
    """Capture the locked pre-commit subject. No cache access during the write."""
    if not (receipt_id and browser and patient and queue_numbers):
        return None
    try:
        with db.begin_nested():
            snapshot = _snapshot(db, patient, visit)
        if not snapshot or sorted(snapshot[1]) != sorted(q["number"] for q in queue_numbers):
            return None
        now = int(datetime.now(UTC).timestamp())
        expiry = min(
            now + MAX_AGE, int(_timestamp(invitation_expires)),
            int(_timestamp(visit.confirmation_expires_at)),
        )
        if expiry <= now:
            return None
        by_id = _key(browser, "ref:" + receipt_id)
        by_link = _key(browser, "link:" + token)
        envelope = json.dumps({
            "patient": patient.id, "visit": visit.id, "context": snapshot[0],
            "receipt_id": receipt_id, "by_id": by_id, "by_link": by_link, "expires": expiry,
        })
        return by_id, by_link, _cipher(browser).encrypt(envelope.encode()), expiry
    except Exception:
        logger.warning("PWA receipt unavailable during confirmation")
        return None


def publish_receipt(prepared: tuple[str, str, bytes, int] | None) -> None:
    if not prepared:
        return
    try:
        by_id, by_link, sealed, expiry = prepared
        store = _store()
        ttl = expiry - int(datetime.now(UTC).timestamp())
        if store is None or ttl <= 0:
            return
        # On a reused locator, never let a reload show a different ticket.
        # Quarantine that locator until all corresponding evidence expires.
        for key in (by_id, by_link):
            if not store.set(key, sealed, ex=ttl, nx=True):
                store.set(key, b"ambiguous", ex=MAX_AGE)
    except Exception:
        # The visit and ticket are already committed. Do not signal failure
        # of the clinical operation when the optional recovery store is down.
        logger.warning("PWA receipt store unavailable")


def recover_result(
    db: Session, *, browser: str | None, receipt_id: str | None, token: str | None,
) -> dict | None:
    """A successful reply requires a matching, live record AND a durable audit."""
    if not browser or bool(token) == bool(receipt_id):
        return None
    lookup = _key(browser, "link:" + token if token else "ref:" + receipt_id)
    try:
        store = _store()
        sealed = store.get(lookup) if store is not None else None
        if not sealed or sealed == b"ambiguous":
            return None
        evidence = json.loads(_cipher(browser).decrypt(sealed, ttl=MAX_AGE))
        if (
            not hmac.compare_digest(lookup, evidence["by_link" if token else "by_id"])
            or evidence["expires"] <= datetime.now(UTC).timestamp()
            or not lock_patient_subject(db, evidence["patient"])
        ):
            return None
        patient = db.get(Patient, evidence["patient"], populate_existing=True)
        visit = (
            db.query(Visit)
            .filter(Visit.id == evidence["visit"], Visit.patient_id == evidence["patient"])
            .populate_existing().with_for_update(read=True).one_or_none()
        )
        snapshot = _snapshot(db, patient, visit) if patient and visit else None
        valid = bool(snapshot and hmac.compare_digest(snapshot[0], evidence["context"]))
        db.add(PatientAccessAuditLog(
            subject_patient_id=evidence["patient"], actor_type="unknown",
            resource_type="visit_confirmation_receipt", resource_id=str(evidence["visit"]),
            action="view", outcome="success" if valid else "denied",
        ))
        db.commit()
        if valid and snapshot and evidence["expires"] > datetime.now(UTC).timestamp():
            return {"receipt_id": evidence["receipt_id"], "queue_numbers": snapshot[1]}
    except InvalidToken:
        return None
    except Exception:
        db.rollback()
        logger.warning("PWA receipt verification unavailable")
    return None

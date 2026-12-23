"""Durable delivery of public-booking notifications to the Registrar inbox."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import or_, select, update
from sqlalchemy.orm import Session

from app.models.public_booking_request import (
    PublicBookingRequest,
    PublicBookingRequestNotificationOutbox,
)
from app.services.registrar_notification_service import RegistrarNotificationService

logger = logging.getLogger(__name__)

OUTBOX_BATCH_SIZE = 25
OUTBOX_LEASE = timedelta(minutes=10)
OUTBOX_BASE_RETRY_SECONDS = 60
OUTBOX_MAX_RETRY_SECONDS = 60 * 60
# NOTIFYPBROUTRETRYMAX-BE-001: bound the retry budget instead of retrying a
# permanent failure forever. 20 attempts with the capped backoff above span
# roughly 13 hours, after which the row becomes a dead letter for an Admin.
OUTBOX_MAX_ATTEMPTS = 20
OUTBOX_SUPERSEDED_ERROR_CODE = "superseded"


def booking_request_is_actionable(
    request: PublicBookingRequest | None, *, request_version: int
) -> bool:
    """Return whether an outbox event still describes the live request state.

    NOTIFYPBROUTSTALE-BE-001: a queued submitted/resubmitted event is only
    actionable while the request is still pending at the exact version that
    produced it. Withdrawal, rejection, confirmation or a resubmit bump the
    version, so the newer event owns the notification instead.
    """
    return (
        request is not None
        and request.version == request_version
        and request.status == "pending"
    )


@dataclass(frozen=True)
class OutboxClaim:
    """A claimed outbox row plus the attempt generation that owns its lease.

    The attempt counter is incremented atomically with the lease acquisition,
    so completion/deferral can be fenced on it: a worker whose lease expired
    and was re-claimed by another worker has an older counter and loses the
    write instead of clearing the live lease.
    """

    outbox_id: int
    attempt_count: int


def retry_delay_seconds(attempt_count: int) -> int:
    """Return capped exponential backoff for a 1-based delivery attempt."""
    exponent = max(0, min(int(attempt_count) - 1, 10))
    return min(OUTBOX_BASE_RETRY_SECONDS * (2**exponent), OUTBOX_MAX_RETRY_SECONDS)


class PublicBookingRequestNotificationOutboxService:
    """Claim and retry durable internal inbox notification intents.

    Canonical notification event/delivery deduplication makes delivery
    at-least-once safe if a worker dies after persisting the inbox rows but
    before it marks the outbox item complete.
    """

    def __init__(self, db: Session) -> None:
        self.db = db

    async def process_due_batch(
        self,
        *,
        limit: int = OUTBOX_BATCH_SIZE,
        request_id: UUID | None = None,
        request_version: int | None = None,
    ) -> dict[str, int]:
        claims = self._claim_due(
            limit=limit,
            request_id=request_id,
            request_version=request_version,
        )
        result = {
            "claimed": len(claims),
            "delivered": 0,
            "deferred": 0,
            "superseded": 0,
            "dead_lettered": 0,
        }

        for claim in claims:
            # NOTIFYPBROUTBATCHABORT-BE-001: the post-claim read belongs to the
            # same per-item failure boundary as delivery. If it raises (for
            # example a transient connection error after the claim commit), the
            # remaining already-leased items must still be processed instead of
            # waiting out the whole batch's lease.
            superseded = False
            try:
                item = self.db.get(
                    PublicBookingRequestNotificationOutbox, claim.outbox_id
                )
                if item is None:
                    continue
                request = self.db.get(PublicBookingRequest, item.request_id)
                if not booking_request_is_actionable(
                    request, request_version=item.request_version
                ):
                    # NOTIFYPBROUTSTALE-BE-001: drop the stale event instead of
                    # emitting an actionable "new booking" notification after
                    # the live request was withdrawn, confirmed or resubmitted.
                    superseded = True
                    delivered = False
                    error_code = OUTBOX_SUPERSEDED_ERROR_CODE
                else:
                    delivered = await RegistrarNotificationService(
                        self.db
                    ).notify_public_booking_request(
                        request_id=str(item.request_id),
                        request_version=item.request_version,
                        resubmitted=(
                            item.event_type == "public_booking_request_resubmitted"
                        ),
                    )
            except Exception as exc:
                self.db.rollback()
                logger.warning(
                    "public booking notification outbox delivery raised",
                    extra={"error_type": type(exc).__name__},
                )
                delivered = False
                error_code = type(exc).__name__[:80]
            else:
                if not superseded:
                    error_code = "delivery_not_recorded"

            if superseded:
                if self._try_mark_completed(
                    claim, error_code=OUTBOX_SUPERSEDED_ERROR_CODE
                ):
                    result["superseded"] += 1
                else:
                    result["deferred"] += 1
                continue

            if delivered:
                if not self._try_mark_completed(claim):
                    result["deferred"] += 1
                    continue
                result["delivered"] += 1
            else:
                deferred_state = self._try_defer(claim, error_code=error_code)
                if deferred_state == "dead_lettered":
                    result["dead_lettered"] += 1
                else:
                    result["deferred"] += 1

        return result

    def _claim_due(
        self,
        *,
        limit: int,
        request_id: UUID | None,
        request_version: int | None,
    ) -> list[OutboxClaim]:
        if limit < 1:
            return []
        now = datetime.now(UTC)
        query = select(PublicBookingRequestNotificationOutbox.id).where(
            PublicBookingRequestNotificationOutbox.completed_at.is_(None),
            PublicBookingRequestNotificationOutbox.dead_lettered_at.is_(None),
            PublicBookingRequestNotificationOutbox.next_attempt_at <= now,
            or_(
                PublicBookingRequestNotificationOutbox.lease_expires_at.is_(None),
                PublicBookingRequestNotificationOutbox.lease_expires_at <= now,
            ),
        )
        if request_id is not None:
            query = query.where(
                PublicBookingRequestNotificationOutbox.request_id == request_id
            )
        if request_version is not None:
            query = query.where(
                PublicBookingRequestNotificationOutbox.request_version
                == request_version
            )
        ids = list(
            self.db.scalars(
                query.order_by(
                    PublicBookingRequestNotificationOutbox.next_attempt_at,
                    PublicBookingRequestNotificationOutbox.id,
                )
                .limit(min(limit, OUTBOX_BATCH_SIZE))
                .with_for_update(skip_locked=True)
            )
        )
        claims: list[OutboxClaim] = []
        for outbox_id in ids:
            item = self.db.get(PublicBookingRequestNotificationOutbox, outbox_id)
            if item is None:
                continue
            item.attempt_count += 1
            item.lease_expires_at = now + OUTBOX_LEASE
            claims.append(
                OutboxClaim(
                    outbox_id=outbox_id,
                    attempt_count=item.attempt_count,
                )
            )
        self.db.commit()
        return claims

    def _mark_completed(
        self, claim: OutboxClaim, *, error_code: str | None = None
    ) -> bool:
        result = self.db.execute(
            update(PublicBookingRequestNotificationOutbox)
            .where(
                PublicBookingRequestNotificationOutbox.id == claim.outbox_id,
                PublicBookingRequestNotificationOutbox.completed_at.is_(None),
                PublicBookingRequestNotificationOutbox.attempt_count
                == claim.attempt_count,
            )
            .values(
                completed_at=datetime.now(UTC),
                lease_expires_at=None,
                last_error_code=error_code,
            )
        )
        self.db.commit()
        return bool(result.rowcount)

    def _try_mark_completed(
        self, claim: OutboxClaim, *, error_code: str | None = None
    ) -> bool:
        try:
            completed = self._mark_completed(claim, error_code=error_code)
        except Exception as exc:
            self.db.rollback()
            logger.warning(
                "public booking notification outbox completion deferred",
                extra={"error_type": type(exc).__name__},
            )
            return False
        if not completed:
            logger.warning(
                "public booking notification outbox completion lost its lease",
                extra={"outbox_id": claim.outbox_id},
            )
        return completed

    def _defer(self, claim: OutboxClaim, *, error_code: str) -> str | None:
        """Schedule the next attempt or dead-letter the exhausted item.

        Returns ``"dead_lettered"``, ``"deferred"`` or ``None`` when the
        claim lost its lease before the write.
        """
        now = datetime.now(UTC)
        dead_letter = claim.attempt_count >= OUTBOX_MAX_ATTEMPTS
        values: dict[str, object] = {
            "next_attempt_at": now
            + timedelta(seconds=retry_delay_seconds(claim.attempt_count)),
            "lease_expires_at": None,
            "last_error_code": error_code[:80],
        }
        if dead_letter:
            values["dead_lettered_at"] = now
            values["next_attempt_at"] = now
        result = self.db.execute(
            update(PublicBookingRequestNotificationOutbox)
            .where(
                PublicBookingRequestNotificationOutbox.id == claim.outbox_id,
                PublicBookingRequestNotificationOutbox.completed_at.is_(None),
                PublicBookingRequestNotificationOutbox.attempt_count
                == claim.attempt_count,
            )
            .values(**values)
        )
        self.db.commit()
        if not result.rowcount:
            return None
        if dead_letter:
            logger.error(
                "public booking notification outbox dead-lettered",
                extra={
                    "outbox_id": claim.outbox_id,
                    "attempt_count": claim.attempt_count,
                    "error_code": error_code[:80],
                },
            )
            return "dead_lettered"
        return "deferred"

    def _try_defer(self, claim: OutboxClaim, *, error_code: str) -> str | None:
        try:
            state = self._defer(claim, error_code=error_code)
        except Exception as exc:
            self.db.rollback()
            logger.warning(
                "public booking notification outbox retry scheduling failed",
                extra={"error_type": type(exc).__name__},
            )
            return None
        if state is None:
            logger.warning(
                "public booking notification outbox deferral lost its lease",
                extra={"outbox_id": claim.outbox_id},
            )
        return state

    def list_dead_letters(
        self, *, limit: int = 50, offset: int = 0
    ) -> list[PublicBookingRequestNotificationOutbox]:
        """Return dead-lettered rows for Admin disposition/replay."""
        return list(
            self.db.scalars(
                select(PublicBookingRequestNotificationOutbox)
                .where(
                    PublicBookingRequestNotificationOutbox.dead_lettered_at.is_not(
                        None
                    ),
                    PublicBookingRequestNotificationOutbox.completed_at.is_(None),
                )
                .order_by(
                    PublicBookingRequestNotificationOutbox.dead_lettered_at.desc(),
                    PublicBookingRequestNotificationOutbox.id.desc(),
                )
                .limit(min(limit, 100))
                .offset(offset)
            )
        )

    def replay_dead_letter(self, outbox_id: int) -> bool:
        """Reset a dead-lettered item's retry budget for the next sweep."""
        result = self.db.execute(
            update(PublicBookingRequestNotificationOutbox)
            .where(
                PublicBookingRequestNotificationOutbox.id == outbox_id,
                PublicBookingRequestNotificationOutbox.dead_lettered_at.is_not(None),
                PublicBookingRequestNotificationOutbox.completed_at.is_(None),
            )
            .values(
                attempt_count=0,
                next_attempt_at=datetime.now(UTC),
                lease_expires_at=None,
                dead_lettered_at=None,
                last_error_code=None,
            )
        )
        self.db.commit()
        return bool(result.rowcount)

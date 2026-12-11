"""Durable delivery of public-booking notifications to the Registrar inbox."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import or_, select, update
from sqlalchemy.orm import Session

from app.models.public_booking_request import (
    PublicBookingRequestNotificationOutbox,
)
from app.services.registrar_notification_service import RegistrarNotificationService

logger = logging.getLogger(__name__)

OUTBOX_BATCH_SIZE = 25
OUTBOX_LEASE = timedelta(minutes=10)
OUTBOX_BASE_RETRY_SECONDS = 60
OUTBOX_MAX_RETRY_SECONDS = 60 * 60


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
        result = {"claimed": len(claims), "delivered": 0, "deferred": 0}

        for claim in claims:
            # NOTIFYPBROUTBATCHABORT-BE-001: the post-claim read belongs to the
            # same per-item failure boundary as delivery. If it raises (for
            # example a transient connection error after the claim commit), the
            # remaining already-leased items must still be processed instead of
            # waiting out the whole batch's lease.
            try:
                item = self.db.get(
                    PublicBookingRequestNotificationOutbox, claim.outbox_id
                )
                if item is None:
                    continue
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
                error_code = "delivery_not_recorded"

            if delivered:
                try:
                    completed = self._mark_completed(claim)
                except Exception as exc:
                    self.db.rollback()
                    logger.warning(
                        "public booking notification outbox completion deferred",
                        extra={"error_type": type(exc).__name__},
                    )
                    result["deferred"] += 1
                    continue
                if not completed:
                    logger.warning(
                        "public booking notification outbox completion lost its lease",
                        extra={"outbox_id": claim.outbox_id},
                    )
                    result["deferred"] += 1
                    continue
                result["delivered"] += 1
            else:
                try:
                    deferred = self._defer(claim, error_code=error_code)
                except Exception as exc:
                    self.db.rollback()
                    logger.warning(
                        "public booking notification outbox retry scheduling failed",
                        extra={"error_type": type(exc).__name__},
                    )
                else:
                    if not deferred:
                        logger.warning(
                            "public booking notification outbox deferral lost its lease",
                            extra={"outbox_id": claim.outbox_id},
                        )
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

    def _mark_completed(self, claim: OutboxClaim) -> bool:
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
                last_error_code=None,
            )
        )
        self.db.commit()
        return bool(result.rowcount)

    def _defer(self, claim: OutboxClaim, *, error_code: str) -> bool:
        now = datetime.now(UTC)
        result = self.db.execute(
            update(PublicBookingRequestNotificationOutbox)
            .where(
                PublicBookingRequestNotificationOutbox.id == claim.outbox_id,
                PublicBookingRequestNotificationOutbox.completed_at.is_(None),
                PublicBookingRequestNotificationOutbox.attempt_count
                == claim.attempt_count,
            )
            .values(
                next_attempt_at=now
                + timedelta(seconds=retry_delay_seconds(claim.attempt_count)),
                lease_expires_at=None,
                last_error_code=error_code[:80],
            )
        )
        self.db.commit()
        return bool(result.rowcount)

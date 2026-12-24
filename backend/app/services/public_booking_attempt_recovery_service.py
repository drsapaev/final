"""Persist and retrieve exact patient booking attempts for bounded recovery."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.public_booking_attempt_recovery import PublicBookingAttemptRecovery
from app.schemas.public_booking_attempt_recovery import (
    PublicBookingAttemptOperation,
    PublicBookingAttemptRecoveryCreate,
)
from app.services.patient_subject_lock import (
    PatientSubjectLockError,
    lock_patient_subject,
)

RECOVERY_TTL = timedelta(minutes=15)


class PublicBookingAttemptRecoveryError(Exception):
    def __init__(self, code: str, status_code: int) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


class PublicBookingAttemptRecoveryService:
    def __init__(self, db: Session) -> None:
        self.db = db

    def create_for_patient(
        self, *, patient_id: int, payload: PublicBookingAttemptRecoveryCreate
    ) -> PublicBookingAttemptRecovery:
        body = payload.request_body.encode("utf-8")
        body_hash = hashlib.sha256(body).hexdigest()
        now = datetime.now(UTC)

        # Serialize by patient using the established booking lock. PostgreSQL
        # grants the narrow capability, not UPDATE on patients to the runtime.
        try:
            patient_exists = lock_patient_subject(self.db, patient_id, for_booking=True)
        except PatientSubjectLockError as exc:
            raise PublicBookingAttemptRecoveryError(
                "public_booking_unavailable", exc.status_code
            ) from None
        if not patient_exists:
            raise PublicBookingAttemptRecoveryError(
                "booking_attempt_recovery_not_found", 404
            )

        self.db.execute(
            delete(PublicBookingAttemptRecovery).where(
                PublicBookingAttemptRecovery.patient_id == patient_id,
                PublicBookingAttemptRecovery.expires_at <= func.now(),
            )
        )
        existing = self.db.execute(
            select(PublicBookingAttemptRecovery).where(
                PublicBookingAttemptRecovery.patient_id == patient_id,
                PublicBookingAttemptRecovery.expires_at > func.now(),
            )
        ).scalar_one_or_none()
        if existing is not None:
            same_attempt = (
                existing.idempotency_key == payload.idempotency_key
                and existing.request_body_sha256 == body_hash
                and existing.operation == payload.operation.value
                and existing.request_id == payload.request_id
            )
            self.db.commit()
            if same_attempt:
                return existing
            code = (
                "booking_attempt_recovery_conflict"
                if existing.idempotency_key == payload.idempotency_key
                else "booking_attempt_recovery_pending"
            )
            raise PublicBookingAttemptRecoveryError(code, 409)

        attempt = PublicBookingAttemptRecovery(
            id=uuid4(),
            patient_id=patient_id,
            operation=payload.operation.value,
            request_id=payload.request_id,
            idempotency_key=payload.idempotency_key,
            request_body=body,
            request_body_sha256=body_hash,
            created_at=now,
            expires_at=now + RECOVERY_TTL,
        )
        self.db.add(attempt)
        try:
            self.db.commit()
        except IntegrityError as exc:
            self.db.rollback()
            current = self.db.execute(
                select(PublicBookingAttemptRecovery).where(
                    PublicBookingAttemptRecovery.patient_id == patient_id,
                    PublicBookingAttemptRecovery.expires_at > func.now(),
                )
            ).scalar_one_or_none()
            if current is not None:
                same_attempt = (
                    current.idempotency_key == payload.idempotency_key
                    and current.request_body_sha256 == body_hash
                    and current.operation == payload.operation.value
                    and current.request_id == payload.request_id
                )
                if same_attempt:
                    return current
                code = (
                    "booking_attempt_recovery_conflict"
                    if current.idempotency_key == payload.idempotency_key
                    else "booking_attempt_recovery_pending"
                )
                raise PublicBookingAttemptRecoveryError(code, 409) from exc
            raise
        self.db.refresh(attempt)
        return attempt

    def get_current_for_patient(
        self, *, patient_id: int
    ) -> PublicBookingAttemptRecovery | None:
        self._delete_expired(patient_id=patient_id)
        self.db.commit()
        return self.db.execute(
            select(PublicBookingAttemptRecovery).where(
                PublicBookingAttemptRecovery.patient_id == patient_id,
                PublicBookingAttemptRecovery.expires_at > func.now(),
            )
        ).scalar_one_or_none()

    def resolve_for_patient(self, *, patient_id: int, attempt_id: UUID) -> None:
        self.db.execute(
            delete(PublicBookingAttemptRecovery).where(
                PublicBookingAttemptRecovery.id == attempt_id,
                PublicBookingAttemptRecovery.patient_id == patient_id,
            )
        )
        self.db.commit()

    def delete_expired(self) -> int:
        result = self.db.execute(
            delete(PublicBookingAttemptRecovery).where(
                PublicBookingAttemptRecovery.expires_at <= func.now()
            )
        )
        self.db.commit()
        return int(result.rowcount or 0)

    def _delete_expired(self, *, patient_id: int) -> None:
        self.db.execute(
            delete(PublicBookingAttemptRecovery).where(
                PublicBookingAttemptRecovery.patient_id == patient_id,
                PublicBookingAttemptRecovery.expires_at <= func.now(),
            )
        )


def recovery_payload(attempt: PublicBookingAttemptRecovery) -> dict[str, object]:
    """Return the exact UTF-8 body only to its authenticated owner."""
    if hashlib.sha256(attempt.request_body).hexdigest() != attempt.request_body_sha256:
        raise RuntimeError("Public booking recovery payload integrity check failed")
    try:
        body = attempt.request_body.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise RuntimeError(
            "Public booking recovery payload is not valid UTF-8"
        ) from exc
    return {
        "id": attempt.id,
        "operation": PublicBookingAttemptOperation(attempt.operation),
        "request_id": attempt.request_id,
        "idempotency_key": attempt.idempotency_key,
        "request_body": body,
        "expires_at": attempt.expires_at,
    }

"""Short-lived exact requests used to recover ambiguous public bookings."""

from __future__ import annotations

from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    UniqueConstraint,
    Uuid,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base_class import Base


class PublicBookingAttemptRecovery(Base):
    """One unresolved exact booking operation per patient, retained for 15 min."""

    __tablename__ = "public_booking_attempt_recoveries"
    __table_args__ = (
        CheckConstraint(
            "operation IN ('create_request', 'confirmed_appointment', 'resubmit_request')",
            name="ck_public_booking_attempt_recovery_operation",
        ),
        CheckConstraint(
            "(operation = 'resubmit_request') = (request_id IS NOT NULL)",
            name="ck_public_booking_attempt_recovery_request_id",
        ),
        CheckConstraint(
            "length(request_body) BETWEEN 1 AND 16384",
            name="ck_public_booking_attempt_recovery_body_size",
        ),
        CheckConstraint(
            "length(request_body_sha256) = 64",
            name="ck_public_booking_attempt_recovery_body_hash",
        ),
        CheckConstraint(
            "expires_at > created_at",
            name="ck_public_booking_attempt_recovery_expiry",
        ),
        Index(
            "ix_public_booking_attempt_recoveries_expiry",
            "expires_at",
        ),
        Index(
            "ix_public_booking_attempt_recoveries_patient_expiry",
            "patient_id",
            "expires_at",
        ),
        UniqueConstraint(
            "patient_id", name="uq_public_booking_attempt_recoveries_patient"
        ),
        # A second tab cannot start another operation while the first result
        # is ambiguous. The same key is idempotently returned by the service.
    )

    id: Mapped[UUID] = mapped_column(
        Uuid(as_uuid=True), primary_key=True, default=uuid4
    )
    patient_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("patients.id", ondelete="CASCADE"),
        nullable=False,
    )
    operation: Mapped[str] = mapped_column(String(32), nullable=False)
    request_id: Mapped[UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    idempotency_key: Mapped[str] = mapped_column(String(128), nullable=False)
    request_body: Mapped[bytes] = mapped_column(LargeBinary(), nullable=False)
    request_body_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    expires_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )

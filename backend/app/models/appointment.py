from __future__ import annotations

from datetime import UTC, date, datetime
from typing import TYPE_CHECKING

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    Float,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    false,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base_class import Base

if TYPE_CHECKING:
    from app.models.clinic import Doctor
    from app.models.department import Department
    from app.models.patient import Patient


class Appointment(Base):
    __tablename__ = "appointments"
    __table_args__ = (
        Index("ux_appointments_id_patient", "id", "patient_id", unique=True),
        CheckConstraint(
            "duration_minutes_snapshot IS NULL OR duration_minutes_snapshot > 0",
            name="ck_appointments_duration_snapshot_positive",
        ),
        ForeignKeyConstraint(
            ["encounter_id", "patient_id"], ["encounters.id", "encounters.patient_id"],
            name="fk_appointments_encounter_patient", deferrable=True, initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["source_visit_id", "patient_id"], ["visits.id", "visits.patient_id"],
            name="fk_appointments_source_patient", deferrable=True, initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["source_visit_id", "patient_id", "encounter_id"],
            ["visits.id", "visits.patient_id", "visits.encounter_id"],
            name="fk_appointments_source_encounter", deferrable=True, initially="DEFERRED",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    patient_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("patients.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )  # ✅ FIX: Appointments must always reference a patient (medical domain requirement)
    encounter_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("encounters.id", ondelete="SET NULL"), nullable=True, index=True
    )
    source_visit_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("visits.id", ondelete="SET NULL"), nullable=True, index=True
    )
    doctor_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("doctors.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )  # ✅ SECURITY: SET NULL to preserve appointment if doctor deleted
    department_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("departments.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    appointment_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    appointment_time: Mapped[str | None] = mapped_column(
        String(8), nullable=True
    )  # HH:MM
    duration_minutes_snapshot: Mapped[int | None] = mapped_column(
        Integer, nullable=True
    )
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="scheduled")

    # Patient RSVP is independent of the financial/lifecycle status.  A DB
    # trigger advances the occurrence revision when the booked encounter is
    # materially changed, including changes made by old or bulk writers.
    occurrence_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default=text("0")
    )
    patient_rsvp_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    patient_rsvp_revision: Mapped[int | None] = mapped_column(
        BigInteger, nullable=True
    )

    # Дополнительные поля для регистратуры
    visit_type: Mapped[str | None] = mapped_column(
        String(16), nullable=True, default="paid"
    )  # paid, repeat, free
    payment_type: Mapped[str | None] = mapped_column(
        String(16), nullable=True, default="cash"
    )  # cash, card, online
    services: Mapped[list[str] | None] = mapped_column(
        JSON, nullable=True
    )  # Список услуг в JSON

    # Поля для интеграции с платежами
    payment_amount: Mapped[float | None] = mapped_column(Float, nullable=True)
    payment_currency: Mapped[str | None] = mapped_column(
        String(3), nullable=True, default="UZS"
    )
    payment_provider: Mapped[str | None] = mapped_column(String(32), nullable=True)
    payment_transaction_id: Mapped[str | None] = mapped_column(
        String(128), nullable=True
    )
    payment_webhook_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    payment_processed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=lambda: datetime.now(UTC)
    )
    updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # DOCWORKFLOW-BE-001: actual completion performer (nullable; historical
    # rows stay unknown) and whether they covered for the routing owner.
    completed_by_user_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey(
            "users.id",
            ondelete="SET NULL",
            name="fk_appointments_completed_by_user",
        ),
        nullable=True,
    )
    completed_as_covering: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )

    # Relationships
    department: Mapped[Department] = relationship(back_populates="appointments")
    # PR-3: Added doctor relationship so mobile_api endpoints can read
    # appointment.doctor without a separate CRUD lookup.
    doctor: Mapped[Doctor | None] = relationship("Doctor", foreign_keys=[doctor_id])
    # GQL-AUDIT-28 follow-up: patient relationship for the GraphQL layer
    # (mirrors the doctor relationship above; no back_populates needed).
    patient: Mapped[Patient | None] = relationship("Patient", foreign_keys=[patient_id])

    # ── Round-4 (owner P1, PR #3340): read-side department accessors ──────
    #
    # `department` is the RELATIONSHIP (a Department row), while the
    # historical read DTO declared `department: str | None` under the SAME
    # attribute name — the moment a row got a non-NULL department_id (which
    # the portal booking now persists), `Appointment.model_validate(apt)`
    # tried to coerce a Department OBJECT into a string and every canonical
    # read (`GET /appointments/`, `GET /appointments/{id}`) answered 500.
    # These explicit accessors give the read DTO stable, correctly-typed
    # fields (`department_key`, `department_name`) that never collide with
    # the relationship attribute.

    @property
    def department_key(self) -> str | None:
        """Canonical `Department.key` of the booked department (None when unset)."""
        return getattr(self.department, "key", None)

    @property
    def patient_confirmed_at(self) -> datetime | None:
        """Expose an RSVP only for the current occurrence, never an old slot."""
        if self.patient_rsvp_revision != self.occurrence_revision:
            return None
        return self.patient_rsvp_at

    @property
    def department_name(self) -> str | None:
        """Display label for the booked department (`name_ru`, `key` fallback).

        `Department` has NO `name` column (only `key` / `name_ru` / `name_uz`),
        so a bare `getattr(department, "name")` silently produced None in the
        cabinet summaries even after the routing FK was persisted."""
        return getattr(self.department, "name_ru", None) or getattr(
            self.department, "key", None
        )

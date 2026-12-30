"""Room privileges, physician orders and append-only signed result versions."""

from datetime import datetime
from decimal import Decimal

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base_class import Base


class DiagnosticAssignment(Base):
    __tablename__ = "diagnostic_assignments"
    __table_args__ = (UniqueConstraint("doctor_id", "queue_resource_id"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    doctor_id: Mapped[int] = mapped_column(ForeignKey("doctors.id"))
    queue_resource_id: Mapped[int] = mapped_column(ForeignKey("queue_resources.id"))
    active: Mapped[bool] = mapped_column(default=True)
    updated_by: Mapped[int] = mapped_column(ForeignKey("users.id"))
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class DiagnosticReferral(Base):
    __tablename__ = "diagnostic_referrals"
    __table_args__ = (
        ForeignKeyConstraint(
            ["source_visit_id", "patient_id"], ["visits.id", "visits.patient_id"]
        ),
        ForeignKeyConstraint(
            ["visit_id", "patient_id"], ["visits.id", "visits.patient_id"]
        ),
        ForeignKeyConstraint(
            ["visit_service_id", "visit_id", "service_id"],
            [
                "visit_services.id",
                "visit_services.visit_id",
                "visit_services.service_id",
            ],
        ),
        Index(
            "uq_study_original",
            "source_visit_id",
            "service_id",
            unique=True,
            postgresql_where=text("repeat_of_id IS NULL"),
            sqlite_where=text("repeat_of_id IS NULL"),
        ),
        UniqueConstraint(
            "id",
            "source_visit_id",
            "patient_id",
            "source_doctor_id",
            "service_id",
            name="uq_study_context",
        ),
        ForeignKeyConstraint(
            [
                "repeat_of_id",
                "source_visit_id",
                "patient_id",
                "source_doctor_id",
                "service_id",
            ],
            [
                "diagnostic_referrals.id",
                "diagnostic_referrals.source_visit_id",
                "diagnostic_referrals.patient_id",
                "diagnostic_referrals.source_doctor_id",
                "diagnostic_referrals.service_id",
            ],
            name="fk_study_repeat",
        ),
        UniqueConstraint("repeat_of_id", name="uq_study_repeat"),
        UniqueConstraint("repeat_request_id", name="uq_study_request"),
        CheckConstraint(
            "(repeat_of_id IS NULL AND repeat_version IS NULL "
            "AND repeat_reason IS NULL AND repeat_request_id IS NULL) OR "
            "(repeat_of_id IS NOT NULL AND repeat_of_id < id "
            "AND repeat_version IS NOT NULL AND repeat_version > 0 "
            "AND repeat_reason IS NOT NULL AND length(trim(repeat_reason)) BETWEEN 1 AND 500 "
            "AND repeat_request_id IS NOT NULL AND length(repeat_request_id) = 36)",
            name="ck_study_repeat",
        ),
        CheckConstraint(
            "(visit_id IS NULL AND visit_service_id IS NULL AND confirmed_by IS NULL AND confirmed_at IS NULL AND price IS NULL AND currency IS NULL)"
            " OR (visit_id IS NOT NULL AND visit_id <> source_visit_id AND visit_service_id IS NOT NULL AND confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL AND price > 0 AND price IS NOT NULL AND currency IS NOT NULL)",
            name="ck_diagnostic_confirmation",
        ),
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    source_visit_id: Mapped[int]
    patient_id: Mapped[int]
    source_doctor_id: Mapped[int] = mapped_column(ForeignKey("doctors.id"), index=True)
    service_id: Mapped[int] = mapped_column(ForeignKey("services.id"))
    queue_resource_id: Mapped[int] = mapped_column(ForeignKey("queue_resources.id"))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    visit_id: Mapped[int | None] = mapped_column(index=True)
    visit_service_id: Mapped[int | None] = mapped_column(unique=True)
    price: Mapped[Decimal | None] = mapped_column(Numeric(12, 2))
    currency: Mapped[str | None] = mapped_column(String(8))
    confirmed_by: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    repeat_of_id: Mapped[int | None]
    repeat_version: Mapped[int | None]
    repeat_reason: Mapped[str | None] = mapped_column(String(500))
    repeat_request_id: Mapped[str | None] = mapped_column(String(36))


class DiagnosticResult(Base):
    __tablename__ = "diagnostic_results"
    __table_args__ = (
        UniqueConstraint("visit_service_id", "version"),
        ForeignKeyConstraint(
            ["visit_id", "patient_id"], ["visits.id", "visits.patient_id"]
        ),
        ForeignKeyConstraint(
            ["visit_service_id", "visit_id", "service_id"],
            [
                "visit_services.id",
                "visit_services.visit_id",
                "visit_services.service_id",
            ],
        ),
        CheckConstraint(
            "version > 0 AND length(trim(conclusion)) > 0", name="ck_diagnostic_result"
        ),
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    execution_id: Mapped[int] = mapped_column(ForeignKey("service_executions.id"))
    visit_service_id: Mapped[int]
    visit_id: Mapped[int]
    patient_id: Mapped[int]
    service_id: Mapped[int]
    signed_by: Mapped[int] = mapped_column(ForeignKey("doctors.id"))
    signed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    version: Mapped[int]
    conclusion: Mapped[str] = mapped_column(Text)


class DiagnosticAcknowledgement(Base):
    __tablename__ = "diagnostic_acknowledgements"
    result_id: Mapped[int] = mapped_column(
        ForeignKey("diagnostic_results.id"), primary_key=True
    )
    acknowledged_by: Mapped[int] = mapped_column(ForeignKey("doctors.id"))
    acknowledged_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )

"""Immutable history for a live queue entry moving between doctor queues."""

from __future__ import annotations

from datetime import UTC, date, datetime

from sqlalchemy import CheckConstraint, Date, DateTime, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base_class import Base


class QueueEntryTransfer(Base):
    """Append-only snapshot of a deliberate same-day queue reassignment.

    Queue and doctor IDs are facts, not foreign keys: the transfer history
    remains readable if a queue or doctor is later retired or removed.
    """

    __tablename__ = "queue_entry_transfers"
    __table_args__ = (
        CheckConstraint(
            "source_queue_id <> target_queue_id",
            name="ck_queue_transfer_distinct_queues",
        ),
        CheckConstraint(
            "source_doctor_id <> target_doctor_id",
            name="ck_queue_transfer_distinct_doctors",
        ),
        CheckConstraint(
            "source_number > 0 AND target_number > 0",
            name="ck_queue_transfer_positive_numbers",
        ),
        Index("ix_queue_transfer_entry_created", "entry_id", "transferred_at"),
        Index("ix_queue_transfer_source_ticket", "source_queue_id", "source_number"),
        Index("ix_queue_transfer_target_ticket", "target_queue_id", "target_number"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entry_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    queue_day: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    queue_tag: Mapped[str | None] = mapped_column(String(32), nullable=True)
    source_queue_id: Mapped[int] = mapped_column(Integer, nullable=False)
    target_queue_id: Mapped[int] = mapped_column(Integer, nullable=False)
    source_doctor_id: Mapped[int] = mapped_column(Integer, nullable=False)
    target_doctor_id: Mapped[int] = mapped_column(Integer, nullable=False)
    source_number: Mapped[int] = mapped_column(Integer, nullable=False)
    target_number: Mapped[int] = mapped_column(Integer, nullable=False)
    actor_user_id: Mapped[int] = mapped_column(Integer, nullable=False)
    actor_role_snapshot: Mapped[str] = mapped_column(String(32), nullable=False)
    reason_code: Mapped[str] = mapped_column(
        String(40), nullable=False, default="doctor_replacement"
    )
    transferred_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
        index=True,
    )

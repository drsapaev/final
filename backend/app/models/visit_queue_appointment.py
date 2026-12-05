"""Patient-bound appointment evidence for the doctor queue lifecycle."""

from sqlalchemy import ForeignKeyConstraint, Integer, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base_class import Base


class VisitQueueAppointmentLink(Base):
    """An explicit pairing decision, not a lookup by mutable visit time.

    A row with a NULL appointment records that no pair was proven. A missing
    row is not evidence of any pair either (including old in-progress visits).
    Deleting either parent removes its evidence, not the other parent. A
    consumer must not infer a replacement from the schedule after a start.
    """

    __tablename__ = "visit_queue_appointment_links"
    __table_args__ = (
        ForeignKeyConstraint(
            ["visit_id", "patient_id"],
            ["visits.id", "visits.patient_id"],
            name="fk_queue_appointment_link_visit_patient",
            ondelete="CASCADE",
        ),
        ForeignKeyConstraint(
            ["appointment_id", "patient_id"],
            ["appointments.id", "appointments.patient_id"],
            name="fk_queue_appointment_link_appointment_patient",
            ondelete="CASCADE",
        ),
        UniqueConstraint(
            "appointment_id", name="uq_queue_appointment_link_appointment"
        ),
    )

    visit_id: Mapped[int] = mapped_column(
        Integer, primary_key=True, autoincrement=False
    )
    patient_id: Mapped[int] = mapped_column(Integer, nullable=False)
    appointment_id: Mapped[int | None] = mapped_column(Integer, nullable=True)

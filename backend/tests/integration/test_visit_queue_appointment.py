"""Storage contract for a doctor queue's immutable choice of booking ID."""

from datetime import date
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, delete, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db.base import Base
from app.models import Appointment, Patient, Visit, VisitQueueAppointmentLink

pytestmark = pytest.mark.integration


@pytest.fixture
def records():
    # SQLite PRAGMAs survive ORM rollback on a pooled connection. Keep this
    # stricter storage test off the shared session-scoped suite engine.
    engine = create_engine("sqlite://")
    try:
        Base.metadata.create_all(engine)
        with engine.connect() as conn:
            conn.exec_driver_sql("PRAGMA foreign_keys = ON")
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1
            conn.commit()
            with Session(conn) as db:
                day = date(2026, 12, 5)
                marker = uuid4().hex[:8]
                first = Patient(first_name="SYNTHETIC", last_name=marker)
                second = Patient(first_name="SYNTHETIC", last_name=f"Other-{marker}")
                db.add_all([first, second])
                db.flush()
                visit = Visit(patient_id=first.id, visit_date=day, visit_time="10:45")
                sibling = Visit(patient_id=first.id, visit_date=day, visit_time="11:00")
                appointment = Appointment(
                    patient_id=first.id,
                    appointment_date=day,
                    appointment_time="10:45",
                    status="confirmed",
                )
                foreign = Appointment(
                    patient_id=second.id,
                    appointment_date=day,
                    appointment_time="10:45",
                    status="confirmed",
                )
                db.add_all([visit, sibling, appointment, foreign])
                db.flush()
                yield db, visit, sibling, appointment, foreign
                db.rollback()
    finally:
        engine.dispose()


def test_link_survives_changed_start_time_and_distinguishes_no_pair(records):
    db, visit, sibling, appointment, _ = records
    assert db.get(VisitQueueAppointmentLink, sibling.id) is None
    db.add_all(
        [
            VisitQueueAppointmentLink(
                visit_id=visit.id,
                patient_id=visit.patient_id,
                appointment_id=appointment.id,
            ),
            VisitQueueAppointmentLink(
                visit_id=sibling.id, patient_id=sibling.patient_id
            ),
        ]
    )
    visit.visit_time = "11:02"
    db.flush()
    db.expire_all()
    assert db.get(VisitQueueAppointmentLink, visit.id).appointment_id == appointment.id
    assert db.get(VisitQueueAppointmentLink, sibling.id).appointment_id is None
    assert appointment.appointment_time == "10:45"


@pytest.mark.parametrize("wrong_side", ["visit", "appointment"])
def test_database_refuses_cross_patient_pairing(records, wrong_side):
    db, visit, _, _, foreign = records
    patient_id = foreign.patient_id if wrong_side == "visit" else visit.patient_id
    with pytest.raises(IntegrityError), db.begin_nested():
        db.add(
            VisitQueueAppointmentLink(
                visit_id=visit.id,
                patient_id=patient_id,
                appointment_id=foreign.id,
            )
        )
        db.flush()


def test_one_appointment_cannot_belong_to_two_visits(records):
    db, visit, sibling, appointment, _ = records
    db.add(
        VisitQueueAppointmentLink(
            visit_id=visit.id,
            patient_id=visit.patient_id,
            appointment_id=appointment.id,
        )
    )
    db.flush()
    with pytest.raises(IntegrityError), db.begin_nested():
        db.add(
            VisitQueueAppointmentLink(
                visit_id=sibling.id,
                patient_id=sibling.patient_id,
                appointment_id=appointment.id,
            )
        )
        db.flush()


def test_hard_delete_removes_proof_not_the_other_parent(records):
    db, visit, _, appointment, _ = records
    visit_id, appointment_id = visit.id, appointment.id
    db.add(
        VisitQueueAppointmentLink(
            visit_id=visit_id,
            patient_id=visit.patient_id,
            appointment_id=appointment_id,
        )
    )
    db.flush()
    db.execute(delete(Appointment).where(Appointment.id == appointment_id))
    assert (
        db.execute(
            text(
                "SELECT COUNT(*) FROM visit_queue_appointment_links WHERE visit_id = :id"
            ),
            {"id": visit_id},
        ).scalar_one()
        == 0
    )
    assert db.get(Visit, visit_id) is not None

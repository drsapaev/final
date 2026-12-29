"""Explicit same-day transfers keep queue ownership and ticket history truthful."""

import pytest
from sqlalchemy import event

from app.crud.clinic import clinic_today
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
from app.models.patient import Patient
from app.models.queue_entry_transfer import QueueEntryTransfer
from app.models.user import User
from app.models.visit import Visit
from app.services.queue_service import queue_service

pytestmark = pytest.mark.integration


def _target_doctor(db_session, *, specialty="Кардиология", username="transfer_target"):
    user = User(
        username=username,
        email=f"{username}@example.test",
        full_name="SYNTHETIC-TRANSFER-DOCTOR",
        hashed_password="disabled",
        role="cardio",
        is_active=True,
    )
    db_session.add(user)
    db_session.flush()
    doctor = Doctor(user_id=user.id, specialty=specialty, active=True, cabinet="302")
    db_session.add(doctor)
    db_session.flush()
    return doctor


def _entry(db_session, queue, number, *, patient_id=None, visit_id=None):
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        number=number,
        patient_id=patient_id,
        visit_id=visit_id,
        patient_name="SYNTHETIC-TRANSFER-PATIENT",
        source="desk",
        status="waiting",
    )
    db_session.add(entry)
    db_session.flush()
    return entry


def _source_queue(db_session, doctor):
    queue = DailyQueue(
        day=clinic_today(db_session),
        specialist_id=doctor.id,
        queue_tag="cardiology_common",
        active=True,
    )
    db_session.add(queue)
    db_session.flush()
    return queue


def test_admin_can_transfer_and_source_ticket_number_stays_consumed(
    client, db_session, auth_headers, admin_user, test_doctor
):
    source_queue = _source_queue(db_session, test_doctor)
    target_doctor = _target_doctor(db_session)
    today = clinic_today(db_session)
    target_queue = DailyQueue(
        day=today,
        specialist_id=target_doctor.id,
        queue_tag=source_queue.queue_tag,
        active=True,
    )
    db_session.add(target_queue)
    db_session.flush()
    source_entry = _entry(db_session, source_queue, 7)
    _entry(db_session, target_queue, 3)
    db_session.commit()

    worklist = client.get(
        "/api/v1/registrar/queues/today",
        params={"target_date": today.isoformat()},
        headers=auth_headers,
    )
    assert worklist.status_code == 200, worklist.text
    worklist_rows = [
        row for queue in worklist.json()["queues"] for row in queue["entries"]
    ]
    source_row = next(
        row for row in worklist_rows if row["queue_entry_id"] == source_entry.id
    )
    assert "transfer_queue" in source_row["available_actions"]

    targets = client.get(
        f"/api/v1/registrar/queue/entries/{source_entry.id}/transfer-targets",
        headers=auth_headers,
    )
    assert targets.status_code == 200
    assert [target["queue_id"] for target in targets.json()["targets"]] == [
        target_queue.id
    ]

    transferred = client.post(
        f"/api/v1/registrar/queue/entries/{source_entry.id}/transfer",
        json={
            "target_queue_id": target_queue.id,
            "source_queue_id": source_queue.id,
            "source_number": source_entry.number,
        },
        headers=auth_headers,
    )
    assert transferred.status_code == 200, transferred.text
    result = transferred.json()
    assert result["source_queue_id"] == source_queue.id
    assert result["target_queue_id"] == target_queue.id
    assert result["source_number"] == 7
    assert result["target_number"] == 4
    repeated = client.post(
        f"/api/v1/registrar/queue-entries/{source_entry.id}/transfer",
        json={
            "target_queue_id": target_queue.id,
            "source_queue_id": source_queue.id,
            "source_number": 7,
            "reason_code": "doctor_replacement",
        },
        headers=auth_headers,
    )
    assert repeated.status_code == 409
    assert repeated.json()["detail"]["code"] == "entry_queue_changed"

    db_session.refresh(source_entry)
    assert (source_entry.queue_id, source_entry.number) == (target_queue.id, 4)
    history = (
        db_session.query(QueueEntryTransfer)
        .filter(QueueEntryTransfer.entry_id == source_entry.id)
        .one()
    )
    assert history.actor_role_snapshot.lower() == "admin"
    assert history.actor_user_id == admin_user.id
    assert history.reason_code == "doctor_replacement"
    assert history.transferred_at == source_entry.queue_time
    assert (history.source_doctor_id, history.target_doctor_id) == (
        test_doctor.id,
        target_doctor.id,
    )
    assert (history.source_queue_id, history.source_number) == (source_queue.id, 7)
    assert (history.target_queue_id, history.target_number) == (target_queue.id, 4)
    assert (
        queue_service.get_next_queue_number(
            db_session, daily_queue=source_queue, live_numbering=True
        )
        == 8
    )
    assert (
        queue_service.get_next_queue_number(db_session, daily_queue=source_queue) == 8
    )


@pytest.mark.parametrize("failure", [None, "audit", "ambiguous"])
def test_registrar_transfer_moves_exact_linked_visit_and_appointment(
    failure,
    client,
    db_session,
    registrar_auth_headers,
    test_doctor,
    test_patient,
):
    source_queue = _source_queue(db_session, test_doctor)
    target_doctor = _target_doctor(db_session, username="transfer_target_linked")
    today = clinic_today(db_session)
    target_queue = DailyQueue(
        day=today,
        specialist_id=target_doctor.id,
        queue_tag=source_queue.queue_tag,
        active=True,
    )
    visit = Visit(
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        visit_date=today,
        visit_time="10:30",
        status="open",
    )
    db_session.add_all([target_queue, visit])
    db_session.flush()
    appointment = Appointment(
        patient_id=test_patient.id,
        source_visit_id=visit.id,
        doctor_id=test_doctor.id,
        appointment_date=today,
        appointment_time="10:30",
        duration_minutes_snapshot=30,
        status="scheduled",
    )
    db_session.add(appointment)
    db_session.flush()
    entry = _entry(
        db_session,
        source_queue,
        5,
        patient_id=test_patient.id,
        visit_id=visit.id,
    )
    db_session.commit()

    if failure == "ambiguous":
        _entry(
            db_session, source_queue, 6, patient_id=test_patient.id, visit_id=visit.id
        )
        db_session.commit()
    audit_failure = failure == "audit"

    def invalidate_audit_row(mapper, connection, target):
        # Exercise the real positive-number constraint during flush.
        target.target_number = 0

    if audit_failure:
        event.listen(QueueEntryTransfer, "before_insert", invalidate_audit_row)
    try:
        response = client.post(
            f"/api/v1/registrar/queue/entries/{entry.id}/transfer",
            json={
                "target_queue_id": target_queue.id,
                "source_queue_id": source_queue.id,
                "source_number": entry.number,
            },
            headers=registrar_auth_headers,
        )
    finally:
        if audit_failure:
            event.remove(QueueEntryTransfer, "before_insert", invalidate_audit_row)
    if failure:
        assert response.status_code == 409
        expected = (
            "queue_transfer_conflict" if audit_failure else "linked_visit_ambiguous"
        )
        assert response.json()["detail"]["code"] == expected
        db_session.expire_all()
        assert (entry.queue_id, entry.number) == (source_queue.id, 5)
        assert visit.doctor_id == appointment.doctor_id == test_doctor.id
        assert (
            not db_session.query(QueueEntryTransfer)
            .filter_by(entry_id=entry.id)
            .count()
        )
        return
    assert response.status_code == 200, response.text
    db_session.refresh(visit)
    db_session.refresh(appointment)
    assert visit.doctor_id == target_doctor.id
    assert appointment.doctor_id == target_doctor.id


def test_transfer_refuses_target_appointment_slot_conflict_without_moving_entry(
    client,
    db_session,
    registrar_auth_headers,
    test_doctor,
    test_patient,
):
    source_queue = _source_queue(db_session, test_doctor)
    target_doctor = _target_doctor(db_session, username="transfer_target_conflict")
    today = clinic_today(db_session)
    target_queue = DailyQueue(
        day=today,
        specialist_id=target_doctor.id,
        queue_tag=source_queue.queue_tag,
        active=True,
    )
    visit = Visit(
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        visit_date=today,
        visit_time="10:30",
        status="open",
    )
    conflict_patient = Patient(first_name="SYNTHETIC-CONFLICT", last_name="Conflict")
    db_session.add_all([target_queue, visit, conflict_patient])
    db_session.flush()
    linked_appointment = Appointment(
        patient_id=test_patient.id,
        source_visit_id=visit.id,
        doctor_id=test_doctor.id,
        appointment_date=today,
        appointment_time="10:30",
        duration_minutes_snapshot=30,
        status="scheduled",
    )
    conflicting_appointment = Appointment(
        patient_id=conflict_patient.id,
        doctor_id=target_doctor.id,
        appointment_date=today,
        appointment_time="10:30",
        duration_minutes_snapshot=30,
        status="scheduled",
    )
    db_session.add_all([linked_appointment, conflicting_appointment])
    db_session.flush()
    entry = _entry(
        db_session,
        source_queue,
        6,
        patient_id=test_patient.id,
        visit_id=visit.id,
    )
    db_session.commit()

    response = client.post(
        f"/api/v1/registrar/queue/entries/{entry.id}/transfer",
        json={
            "target_queue_id": target_queue.id,
            "source_queue_id": source_queue.id,
            "source_number": entry.number,
        },
        headers=registrar_auth_headers,
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "target_appointment_slot_occupied"
    db_session.refresh(entry)
    db_session.refresh(visit)
    assert (entry.queue_id, entry.number) == (source_queue.id, 6)
    assert visit.doctor_id == test_doctor.id
    assert (
        db_session.query(QueueEntryTransfer).filter_by(entry_id=entry.id).count() == 0
    )


def test_transfer_rejects_wrong_specialty_tag_or_nonwaiting_entry(
    client, db_session, auth_headers, test_doctor
):
    source_queue = _source_queue(db_session, test_doctor)
    today = clinic_today(db_session)
    wrong_specialty = _target_doctor(
        db_session, specialty="Дерматология", username="transfer_wrong_specialty"
    )
    wrong_tag = _target_doctor(db_session, username="transfer_wrong_tag")
    wrong_specialty_queue = DailyQueue(
        day=today,
        specialist_id=wrong_specialty.id,
        queue_tag=source_queue.queue_tag,
        active=True,
    )
    wrong_tag_queue = DailyQueue(
        day=today,
        specialist_id=wrong_tag.id,
        queue_tag="cardiology_other",
        active=True,
    )
    nonwaiting = _entry(db_session, source_queue, 9)
    nonwaiting.status = "called"
    db_session.add_all([wrong_specialty_queue, wrong_tag_queue])
    db_session.commit()

    targets = client.get(
        f"/api/v1/registrar/queue/entries/{nonwaiting.id}/transfer-targets",
        headers=auth_headers,
    )
    assert targets.status_code == 409
    assert targets.json()["detail"]["code"] == "entry_not_waiting"

    waiting = _entry(db_session, source_queue, 10)
    db_session.commit()
    for target_queue in (wrong_specialty_queue, wrong_tag_queue):
        response = client.post(
            f"/api/v1/registrar/queue/entries/{waiting.id}/transfer",
            json={
                "target_queue_id": target_queue.id,
                "source_queue_id": source_queue.id,
                "source_number": waiting.number,
            },
            headers=auth_headers,
        )
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "target_queue_unavailable"


def test_doctor_cannot_use_registrar_transfer_route(
    client, db_session, cardio_auth_headers, test_doctor
):
    source_queue = _source_queue(db_session, test_doctor)
    entry = _entry(db_session, source_queue, 11)
    db_session.commit()
    response = client.get(
        f"/api/v1/registrar/queue/entries/{entry.id}/transfer-targets",
        headers=cardio_auth_headers,
    )
    assert response.status_code == 403
    worklist = client.get(
        "/api/v1/registrar/queues/today",
        headers=cardio_auth_headers,
    )
    assert worklist.status_code == 200, worklist.text
    worklist_rows = [
        row for queue in worklist.json()["queues"] for row in queue["entries"]
    ]
    source_row = next(row for row in worklist_rows if row["queue_entry_id"] == entry.id)
    assert "transfer_queue" not in source_row["available_actions"]


def test_reception_call_capability_is_actor_and_day_scoped(
    client, db_session, registrar_auth_headers, registrar_user, test_doctor
):
    from datetime import timedelta

    from app.services.qr_queue_service import QRQueueService

    physician = _source_queue(db_session, test_doctor)
    resource_doctor = _target_doctor(
        db_session, specialty="lab", username="synthetic_call_resource_owner"
    )
    resource = db_session.query(QueueResource).filter_by(queue_tag="lab").first()
    if resource is None:
        resource = QueueResource(
            code="lab", queue_tag="lab", display_name="SYNTHETIC-LAB", active=True
        )
        db_session.add(resource)
        db_session.flush()
    current = DailyQueue(
        day=physician.day, queue_resource_id=resource.id, queue_tag="lab", active=True
    )
    prior = DailyQueue(
        day=physician.day - timedelta(days=1),
        queue_resource_id=resource.id,
        queue_tag="lab",
        active=True,
    )
    db_session.add_all([current, prior])
    db_session.commit()
    for specialist, queue, allowed in (
        (test_doctor, physician, False),
        (resource_doctor, current, True),
        (resource_doctor, prior, False),
    ):
        response = client.get(
            "/api/v1/registrar/reception",
            params={"day": queue.day.isoformat(), "specialist_id": specialist.id},
            headers=registrar_auth_headers,
        )
        assert response.status_code == 200, response.text
        rows = response.json()["queues"]
        assert [row["id"] for row in rows] == [queue.id]
        assert rows[0]["can_call_next"] is allowed

    entry = _entry(db_session, current, 1)
    db_session.commit()
    called = QRQueueService(db_session).call_next_patient(
        resource_doctor.id,
        registrar_user.id,
        current.day,
        resource_allowed_roles=("Admin", "Doctor", "Registrar"),
        expected_daily_queue_id=current.id,
    )
    assert called["patient"]["id"] == entry.id
    db_session.refresh(entry)
    assert entry.status == "called" and entry.called_by_user_id == registrar_user.id


def test_reception_locks_the_selected_queue_and_rejects_outdated_commands(
    client, db_session, auth_headers, test_doctor
):
    first = _source_queue(db_session, test_doctor)
    second = DailyQueue(
        day=first.day, specialist_id=test_doctor.id, queue_tag="other", active=True
    )
    db_session.add(second)
    db_session.commit()
    query = {"day": first.day.isoformat(), "specialist_id": test_doctor.id}
    path = "/api/v1/registrar/open-reception"
    assert client.post(path, params=query, headers=auth_headers).status_code == 409
    selection = dict(query, daily_queue_id=second.id)
    assert client.post(path, params=selection, headers=auth_headers).status_code == 200
    assert client.post(path, params=selection, headers=auth_headers).status_code == 409
    state = client.get(
        "/api/v1/registrar/reception", params=query, headers=auth_headers
    )
    assert state.status_code == 200
    opened = {row["id"]: row["opened_at"] for row in state.json()["queues"]}
    assert opened[first.id] is None and opened[second.id]
    close = "/api/v1/queue/legacy/close"
    assert (
        client.post(
            close,
            params=dict(selection, expected_opened_at="2020-01-01T01:00:00Z"),
            headers=auth_headers,
        ).status_code
        == 409
    )
    assert (
        client.post(
            close,
            params=dict(selection, expected_opened_at=opened[second.id]),
            headers=auth_headers,
        ).status_code
        == 200
    )


@pytest.mark.parametrize(
    "case",
    [
        "stale_number",
        "missing_source",
        "extra_text",
        "yesterday",
        "same_doctor",
        "inactive",
        "mismatched_patient",
    ],
)
def test_rejected_commands_leave_ticket_and_history_unchanged(
    client, db_session, test_doctor, test_patient, registrar_auth_headers, case
):
    from datetime import timedelta

    source = _source_queue(db_session, test_doctor)
    target_doctor = _target_doctor(db_session)
    target = _source_queue(db_session, target_doctor)
    entry = _entry(db_session, source, 4, patient_id=test_patient.id)
    command = {
        "target_queue_id": target.id,
        "source_queue_id": source.id,
        "source_number": 4,
    }
    if case == "stale_number":
        command["source_number"] = 3
    elif case == "missing_source":
        del command["source_queue_id"]
    elif case == "extra_text":
        command["reason_code"] = "SYNTHETIC-UNSUPPORTED"
    elif case == "yesterday":
        source.day -= timedelta(days=1)
    elif case == "same_doctor":
        target.specialist_id = test_doctor.id
        target.queue_tag = "other"
    elif case == "inactive":
        target_doctor.active = False
    else:
        other = Patient(first_name="SYNTHETIC-OTHER", last_name="TEST")
        db_session.add(other)
        db_session.flush()
        visit = Visit(
            patient_id=other.id,
            doctor_id=test_doctor.id,
            visit_date=source.day,
            status="open",
        )
        db_session.add(visit)
        db_session.flush()
        entry.visit_id = visit.id
    db_session.commit()
    response = client.post(
        f"/api/v1/registrar/queue/entries/{entry.id}/transfer",
        json=command,
        headers=registrar_auth_headers,
    )
    assert response.status_code == (
        422 if case in {"missing_source", "extra_text"} else 409
    )
    db_session.refresh(entry)
    assert (entry.queue_id, entry.number, entry.status) == (source.id, 4, "waiting")
    assert (
        db_session.query(QueueEntryTransfer).filter_by(entry_id=entry.id).count() == 0
    )

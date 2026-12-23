from __future__ import annotations

from datetime import date

import pytest

from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.service import Service
from app.models.visit import Visit
from app.services.batch_patient_service import (
    BatchPatientService,
    BatchUpdateRequest,
    EntryAction,
)
from app.services.service_mapping import normalize_service_code


def _create_batch_service(
    db_session,
    *,
    service_code: str,
    doctor_id: int | None,
    queue_tag: str = "cardiology",
) -> Service:
    service = Service(
        code=service_code,
        service_code=service_code,
        name=f"Service {service_code}",
        active=True,
        queue_tag=queue_tag,
        doctor_id=doctor_id,
        requires_doctor=doctor_id is not None,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)
    return service


def _create_existing_entry(
    db_session,
    *,
    patient_id: int,
    doctor_id: int,
    number: int,
    queue_tag: str,
    entry_id: int | None = None,
    status: str = "waiting",
    source: str = "desk",
) -> OnlineQueueEntry:
    queue = DailyQueue(
        day=date.today(),
        specialist_id=doctor_id,
        queue_tag=queue_tag,
        active=True,
    )
    db_session.add(queue)
    db_session.commit()
    db_session.refresh(queue)

    entry = OnlineQueueEntry(
        id=entry_id,
        queue_id=queue.id,
        number=number,
        patient_id=patient_id,
        patient_name="Characterization Patient",
        phone="+998900000121",
        source=source,
        status=status,
    )
    db_session.add(entry)
    db_session.commit()
    db_session.refresh(entry)
    return entry


def _create_visit_with_id(
    db_session,
    *,
    visit_id: int,
    patient_id: int,
    doctor_id: int,
    status: str = "open",
) -> Visit:
    visit = Visit(
        id=visit_id,
        patient_id=patient_id,
        doctor_id=doctor_id,
        visit_date=date.today(),
        visit_time="11:30",
        status=status,
        discount_mode="none",
        department="cardiology",
    )
    db_session.add(visit)
    db_session.commit()
    db_session.refresh(visit)
    return visit


def _create_other_patient(db_session) -> Patient:
    patient = Patient(
        first_name="Other",
        last_name="Batch",
        phone="+998900000109",
        birth_date=date(1991, 1, 1),
    )
    db_session.add(patient)
    db_session.commit()
    db_session.refresh(patient)
    return patient


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_create_action_characterization_mounted_path_creates_queue_row(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
):
    service = _create_batch_service(
        db_session,
        service_code="W2C-BATCH-CREATE",
        doctor_id=test_doctor.id,
        queue_tag="cardiology",
    )
    target_day = date.today().isoformat()

    response = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{target_day}",
        headers=registrar_auth_headers,
        json={
            "entries": [
                {
                    "action": "create",
                    "specialty": "cardiology",
                    "service_code": service.service_code,
                }
            ]
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["updated_entries"][0]["status"] == "created"

    created_entries = (
        db_session.query(OnlineQueueEntry)
        .filter(OnlineQueueEntry.patient_id == test_patient.id)
        .order_by(OnlineQueueEntry.id.asc())
        .all()
    )
    assert len(created_entries) == 1
    assert created_entries[0].source == "batch_update"
    assert created_entries[0].status == "waiting"
    assert created_entries[0].number == 1
    assert created_entries[0].service_codes == [
        normalize_service_code(service.service_code)
    ]
    assert created_entries[0].queue_time is not None

    created_queue = (
        db_session.query(DailyQueue)
        .filter(DailyQueue.id == created_entries[0].queue_id)
        .first()
    )
    assert created_queue is not None
    assert created_queue.specialist_id == test_doctor.id
    assert created_queue.queue_tag == service.queue_tag


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_create_action_characterization_service_path_returns_created_entry(
    db_session,
    test_patient,
    test_doctor,
):
    service = _create_batch_service(
        db_session,
        service_code="W2C-BATCH-CREATE-SVC",
        doctor_id=test_doctor.id,
        queue_tag="cardiology",
    )
    batch_service = BatchPatientService(db_session)

    result = batch_service.batch_update(
        patient_id=test_patient.id,
        target_date=date.today(),
        request=BatchUpdateRequest(
            entries=[
                EntryAction(
                    action="create",
                    specialty="cardiology",
                    service_code=service.service_code,
                )
            ]
        ),
    )

    assert result.success is True
    assert len(result.updated_entries) == 1
    assert result.updated_entries[0].status == "created"

    created_entry = (
        db_session.query(OnlineQueueEntry)
        .filter(OnlineQueueEntry.id == result.updated_entries[0].id)
        .first()
    )
    assert created_entry is not None
    assert created_entry.source == "batch_update"
    assert created_entry.service_codes == [normalize_service_code(service.service_code)]


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_create_action_characterization_duplicate_scenario_creates_next_number(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
):
    service = _create_batch_service(
        db_session,
        service_code="W2C-BATCH-DUP",
        doctor_id=test_doctor.id,
        queue_tag="cardiology",
    )
    existing_entry = _create_existing_entry(
        db_session,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        number=8,
        queue_tag="cardiology",
        status="diagnostics",
        source="online",
    )
    target_day = date.today().isoformat()

    response = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{target_day}",
        headers=registrar_auth_headers,
        json={
            "entries": [
                {
                    "action": "create",
                    "specialty": "cardiology",
                    "service_code": service.service_code,
                }
            ]
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["updated_entries"][0]["status"] == "created"

    patient_entries = (
        db_session.query(OnlineQueueEntry)
        .filter(OnlineQueueEntry.patient_id == test_patient.id)
        .order_by(OnlineQueueEntry.number.asc(), OnlineQueueEntry.id.asc())
        .all()
    )
    assert [entry.id for entry in patient_entries] == [
        existing_entry.id,
        payload["updated_entries"][0]["id"],
    ]
    assert patient_entries[0].number == 8
    assert patient_entries[0].status == "diagnostics"
    assert patient_entries[1].number == 9
    assert patient_entries[1].source == "batch_update"
    assert patient_entries[1].service_codes == [
        normalize_service_code(service.service_code)
    ]


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_cancel_rejects_queue_entry_for_other_patient(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
):
    other_patient = _create_other_patient(db_session)
    unrelated_entry = _create_existing_entry(
        db_session,
        patient_id=other_patient.id,
        doctor_id=test_doctor.id,
        number=22,
        queue_tag="cardiology",
        status="waiting",
    )
    target_day = date.today().isoformat()

    response = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{target_day}",
        headers=registrar_auth_headers,
        json={
            "entries": [
                {
                    "id": unrelated_entry.id,
                    "action": "cancel",
                    "reason": "wrong patient collision",
                }
            ]
        },
    )

    assert response.status_code == 400
    db_session.refresh(unrelated_entry)
    assert unrelated_entry.status == "waiting"


@pytest.mark.integration
@pytest.mark.queue
@pytest.mark.parametrize(
    ("stored_mode", "approval", "requested_mode", "status"),
    (
        ("none", "none", "percent_10", 200),
        ("none", "none", " ALL_FREE ", 409),
        ("none", "none", "benefit", 409),
        ("all_free", "pending", "none", 409),
        ("all_free", "approved", "none", 409),
        ("all_free", "rejected", "none", 409),
    ),
)
def test_registrar_batch_preserves_discount_decisions_before_changes(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
    stored_mode,
    approval,
    requested_mode,
    status,
):
    entry = _create_existing_entry(
        db_session,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        number=40,
        queue_tag="cardiology",
    )
    visit = _create_visit_with_id(
        db_session,
        visit_id=900000 + entry.id,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
    )
    visit.discount_mode = stored_mode
    visit.approval_status = approval
    db_session.commit()

    response = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{visit.visit_date}",
        headers=registrar_auth_headers,
        json={
            # A routine registrar edit must exercise discount atomicity
            # independently of the physician-only call transition.
            "entries": [
                {
                    "id": entry.id,
                    "entry_type": "online_queue",
                    "action": "update",
                    "status": "queued",
                }
            ],
            "common_updates": {
                "discount_mode": requested_mode,
                "notes": "SYNTHETIC-Routine edit",
            },
        },
    )
    assert response.status_code == status, response.text
    db_session.refresh(entry)
    db_session.refresh(visit)
    assert visit.approval_status == approval
    assert entry.called_by_user_id is None
    if status == 200:
        assert entry.status == "queued"
        assert (visit.discount_mode, visit.notes) == (
            requested_mode,
            "SYNTHETIC-Routine edit",
        )
    else:
        assert "согласован" in response.json()["detail"]
        assert (entry.status, visit.discount_mode, visit.notes) == (
            "waiting",
            stored_mode,
            None,
        )


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_update_rejects_visit_for_other_patient(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
):
    other_patient = _create_other_patient(db_session)
    unrelated_visit = Visit(
        patient_id=other_patient.id,
        doctor_id=test_doctor.id,
        visit_date=date.today(),
        visit_time="11:30",
        status="open",
        discount_mode="none",
        department="cardiology",
    )
    db_session.add(unrelated_visit)
    db_session.commit()
    db_session.refresh(unrelated_visit)
    target_day = date.today().isoformat()

    response = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{target_day}",
        headers=registrar_auth_headers,
        json={
            "entries": [
                {
                    "id": unrelated_visit.id,
                    "action": "update",
                    "status": "canceled",
                }
            ]
        },
    )

    assert response.status_code == 400
    db_session.refresh(unrelated_visit)
    assert unrelated_visit.status == "open"


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_update_rejects_ambiguous_untyped_entry_id(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
):
    collision_id = 700000 + test_patient.id
    queue_entry = _create_existing_entry(
        db_session,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        number=31,
        queue_tag="cardiology",
        entry_id=collision_id,
        status="waiting",
    )
    visit = _create_visit_with_id(
        db_session,
        visit_id=collision_id,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        status="open",
    )
    target_day = date.today().isoformat()

    response = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{target_day}",
        headers=registrar_auth_headers,
        json={
            "entries": [
                {
                    "id": collision_id,
                    "action": "update",
                    "status": "canceled",
                }
            ]
        },
    )

    assert response.status_code == 400
    db_session.refresh(queue_entry)
    db_session.refresh(visit)
    assert queue_entry.status == "waiting"
    assert visit.status == "open"


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_update_uses_typed_visit_when_ids_collide(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
):
    collision_id = 710000 + test_patient.id
    queue_entry = _create_existing_entry(
        db_session,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        number=32,
        queue_tag="cardiology",
        entry_id=collision_id,
        status="waiting",
    )
    visit = _create_visit_with_id(
        db_session,
        visit_id=collision_id,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        status="open",
    )
    target_day = date.today().isoformat()

    response = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{target_day}",
        headers=registrar_auth_headers,
        json={
            "entries": [
                {
                    "id": collision_id,
                    "entry_type": "visit",
                    "action": "update",
                    "status": "canceled",
                }
            ]
        },
    )

    assert response.status_code == 200
    db_session.refresh(queue_entry)
    db_session.refresh(visit)
    assert queue_entry.status == "waiting"
    assert visit.status in (
        "canceled",
        "cancelled",
    )  # Issue #06: state machine normalizes to "canceled"


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_cancel_all_uses_typed_actions_when_ids_collide(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
):
    collision_id = 720000 + test_patient.id
    queue_entry = _create_existing_entry(
        db_session,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        number=33,
        queue_tag="cardiology",
        entry_id=collision_id,
        status="waiting",
    )
    visit = _create_visit_with_id(
        db_session,
        visit_id=collision_id,
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        status="open",
    )
    target_day = date.today().isoformat()

    response = client.delete(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/{target_day}",
        headers=registrar_auth_headers,
        params={"reason": "collision bulk cancel"},
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["cancelled_count"] == 2
    db_session.refresh(queue_entry)
    db_session.refresh(visit)
    assert queue_entry.status in (
        "canceled",
        "cancelled",
    )  # Issue #06: state machine normalizes to "canceled"
    assert queue_entry.cancel_reason == "collision bulk cancel"
    assert visit.status in (
        "canceled",
        "cancelled",
    )  # Issue #06: state machine normalizes to "canceled"

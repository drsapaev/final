from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app.models.clinic import ClinicSettings, Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.service import Service
from app.models.user import User
from app.services.queue_svc import _core


def _create_specialist_user(
    db_session,
    *,
    username: str,
    email: str,
    full_name: str,
) -> User:
    user = User(
        username=username,
        email=email,
        full_name=full_name,
        hashed_password="hashed",
        role="Doctor",
        is_active=True,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


def _create_doctor_profile(
    db_session,
    *,
    user: User,
    specialty: str,
) -> Doctor:
    doctor = Doctor(
        user_id=user.id,
        specialty=specialty,
        active=True,
    )
    db_session.add(doctor)
    db_session.commit()
    db_session.refresh(doctor)
    return doctor


def _create_service(
    db_session,
    *,
    code: str,
    name: str,
    queue_tag: str,
) -> Service:
    service = Service(
        code=code,
        name=name,
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=True,
        queue_tag=queue_tag,
        is_consultation=True,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)
    return service


@pytest.fixture(
    params=[
        ("Asia/Tokyo", "2026-09-01T23:45:00+00:00"),
        ("America/Los_Angeles", "2026-09-02T01:15:00+00:00"),
    ]
)
def clinic_clock(db_session, monkeypatch, request):
    """Seed and exercise the same configured clinic day across UTC midnight."""
    timezone_name, utc_instant = request.param
    instant = datetime.fromisoformat(utc_instant)
    expected = instant.astimezone(ZoneInfo(timezone_name))
    assert expected.date() != instant.date()

    setting = db_session.query(ClinicSettings).filter_by(key="timezone").first()
    if setting is None:
        setting = ClinicSettings(key="timezone", category="queue")
        db_session.add(setting)
    setting.category = "queue"
    setting.value = timezone_name
    db_session.commit()

    def frozen_now(tz):
        return instant.astimezone(tz)

    monkeypatch.setattr(_core, "_now", frozen_now)
    return expected


def _create_daily_queue(
    db_session,
    *,
    specialist_id: int,
    clinic_time: datetime,
) -> DailyQueue:
    queue = DailyQueue(
        day=clinic_time.date(),
        specialist_id=specialist_id,
        queue_tag="cardiology_common",
        active=True,
    )
    db_session.add(queue)
    db_session.commit()
    db_session.refresh(queue)
    return queue


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_characterization_preserves_request_source_on_create(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
    test_service,
):
    response = client.post(
        "/api/v1/registrar-integration/queue/entries/batch",
        headers=registrar_auth_headers,
        json={
            "patient_id": test_patient.id,
            "source": "morning_assignment",
            "services": [
                {
                    "specialist_id": test_doctor.id,
                    "service_id": test_service.id,
                    "quantity": 1,
                }
            ],
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert len(payload["entries"]) == 1

    entry = (
        db_session.query(OnlineQueueEntry)
        .filter(OnlineQueueEntry.patient_id == test_patient.id)
        .order_by(OnlineQueueEntry.id.desc())
        .one()
    )

    assert entry.source == "morning_assignment"
    assert entry.session_id is not None
    assert entry.status == "waiting"
    assert entry.queue_time is not None
    assert payload["entries"][0]["number"] == entry.number
    assert payload["entries"][0]["queue_time"].startswith(entry.queue_time.isoformat())


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_characterization_groups_services_by_specialist_not_queue_tag(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
    test_service,
):
    diagnostics_service = _create_service(
        db_session,
        code="BATCH-DIAG-01",
        name="Batch Diagnostics",
        queue_tag="cardiology_diagnostics",
    )

    response = client.post(
        "/api/v1/registrar-integration/queue/entries/batch",
        headers=registrar_auth_headers,
        json={
            "patient_id": test_patient.id,
            "source": "desk",
            "services": [
                {
                    "specialist_id": test_doctor.id,
                    "service_id": test_service.id,
                    "quantity": 1,
                },
                {
                    "specialist_id": test_doctor.id,
                    "service_id": diagnostics_service.id,
                    "quantity": 1,
                },
            ],
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert len(payload["entries"]) == 1

    patient_entries = (
        db_session.query(OnlineQueueEntry)
        .filter(OnlineQueueEntry.patient_id == test_patient.id)
        .all()
    )
    assert len(patient_entries) == 1
    assert patient_entries[0].source == "desk"


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_characterization_mixed_specialist_batch_reuses_one_and_creates_one(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
    test_service,
    clinic_clock,
):
    second_specialist = _create_specialist_user(
        db_session,
        username="batch_second_specialist",
        email="batch_second_specialist@test.local",
        full_name="Batch Second Specialist",
    )
    second_doctor = _create_doctor_profile(
        db_session,
        user=second_specialist,
        specialty="batch_second",
    )
    second_service = _create_service(
        db_session,
        code="BATCH-LAB-01",
        name="Batch Second Service",
        queue_tag="laboratory_general",
    )
    existing_queue = _create_daily_queue(
        db_session, specialist_id=test_doctor.id, clinic_time=clinic_clock
    )
    existing_queue_time = clinic_clock
    existing_entry = OnlineQueueEntry(
        queue_id=existing_queue.id,
        number=7,
        patient_id=test_patient.id,
        patient_name=test_patient.short_name(),
        phone=test_patient.phone,
        source="online",
        status="waiting",
        queue_time=existing_queue_time,
    )
    db_session.add(existing_entry)
    db_session.commit()
    db_session.refresh(existing_entry)

    response = client.post(
        "/api/v1/registrar-integration/queue/entries/batch",
        headers=registrar_auth_headers,
        json={
            "patient_id": test_patient.id,
            "source": "desk",
            "services": [
                {
                    "specialist_id": test_doctor.id,
                    "service_id": test_service.id,
                    "quantity": 1,
                },
                {
                    "specialist_id": second_doctor.id,
                    "service_id": second_service.id,
                    "quantity": 1,
                },
            ],
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert len(payload["entries"]) == 2

    entries_by_specialist = {item["specialist_id"]: item for item in payload["entries"]}
    assert entries_by_specialist[test_doctor.id]["number"] == 7

    patient_entries = (
        db_session.query(OnlineQueueEntry)
        .filter(OnlineQueueEntry.patient_id == test_patient.id)
        .order_by(OnlineQueueEntry.queue_id.asc(), OnlineQueueEntry.number.asc())
        .all()
    )
    assert len(patient_entries) == 2

    created_entry = next(
        entry for entry in patient_entries if entry.id != existing_entry.id
    )
    assert created_entry.source == "desk"
    assert created_entry.status == "waiting"
    assert entries_by_specialist[second_doctor.id]["number"] == created_entry.number

    db_session.refresh(existing_entry)
    assert existing_entry.queue_time == existing_queue_time.replace(tzinfo=None)
    assert existing_entry.source == "online"


@pytest.mark.integration
@pytest.mark.queue
def test_registrar_batch_characterization_existing_diagnostics_entry_still_allocates_new_row(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    test_doctor,
    test_service,
    clinic_clock,
):
    existing_queue = _create_daily_queue(
        db_session, specialist_id=test_doctor.id, clinic_time=clinic_clock
    )
    diagnostics_entry = OnlineQueueEntry(
        queue_id=existing_queue.id,
        number=5,
        patient_id=test_patient.id,
        patient_name=test_patient.short_name(),
        phone=test_patient.phone,
        source="online",
        status="diagnostics",
        queue_time=clinic_clock,
    )
    db_session.add(diagnostics_entry)
    db_session.commit()

    response = client.post(
        "/api/v1/registrar-integration/queue/entries/batch",
        headers=registrar_auth_headers,
        json={
            "patient_id": test_patient.id,
            "source": "desk",
            "services": [
                {
                    "specialist_id": test_doctor.id,
                    "service_id": test_service.id,
                    "quantity": 1,
                }
            ],
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True

    queue_entries = (
        db_session.query(OnlineQueueEntry)
        .filter(
            OnlineQueueEntry.queue_id == existing_queue.id,
            OnlineQueueEntry.patient_id == test_patient.id,
        )
        .order_by(OnlineQueueEntry.number.asc())
        .all()
    )

    assert len(queue_entries) == 2
    assert [entry.status for entry in queue_entries] == ["diagnostics", "waiting"]
    assert queue_entries[0].number == 5
    assert queue_entries[1].number > queue_entries[0].number
    assert payload["entries"][0]["number"] == queue_entries[1].number

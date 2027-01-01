"""Characterization tests for the 14 broken endpoints in mobile_api_extended.py.

PR-1 of the backend audit remediation. These tests hit each broken endpoint
with valid input and assert a 200 response. Before the fix all 14 endpoints
returned HTTP 500 (the RED state). After Phase 1-3 fixes they should all
return 200 (the GREEN state).

Audit report: /home/z/my-project/download/AUDIT_PR1_MOBILE_EXTENDED.md
"""
from __future__ import annotations

from datetime import date, datetime, time, timedelta
from uuid import uuid4

import pytest

from app.core.security import get_password_hash
from app.models.appointment import Appointment
from app.models.clinic import Doctor, Schedule, ServiceCategory
from app.models.patient import Patient
from app.models.user import User


def _suffix() -> str:
    return uuid4().hex[:10]


def _make_patient_user(db_session, *, label: str = "mob") -> tuple[User, Patient]:
    """Create a Patient user + linked Patient profile and return both."""
    suffix = _suffix()
    user = User(
        username=f"mob_pt_{label}_{suffix}",
        email=f"mob-pt-{label}-{suffix}@test.local",
        full_name=f"Mobile Patient {label}",
        hashed_password=get_password_hash("patient123"),
        role="Patient",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)

    patient = Patient(
        user_id=user.id,
        first_name=f"Patient {label}",
        last_name="Mobile",
        phone=f"+99890{suffix[:7]}",
        birth_date=date(1990, 1, 1),
    )
    db_session.add(patient)
    db_session.commit()
    db_session.refresh(patient)
    return user, patient


def _patient_headers(client, user: User) -> dict[str, str]:
    response = client.post(
        "/api/v1/authentication/login",
        json={"username": user.username, "password": "patient123"},
    )
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def _make_doctor(db_session, *, label: str = "mob") -> Doctor:
    suffix = _suffix()
    user = User(
        username=f"mob_dr_{label}_{suffix}",
        email=f"mob-dr-{label}-{suffix}@test.local",
        full_name=f"Dr Mobile {label}",
        hashed_password=get_password_hash("doctor123"),
        role="Doctor",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)

    doctor = Doctor(
        user_id=user.id,
        specialty="therapy",
        active=True,
    )
    db_session.add(doctor)
    db_session.commit()
    db_session.refresh(doctor)
    return doctor


# ==================== 1. POST /doctors/search ====================


def test_search_doctors_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="search")
    headers = _patient_headers(client, user)

    response = client.post(
        "/api/v1/mobile/doctors/search",
        json={"specialty": None, "name": None, "limit": 5},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert "doctors" in payload
    assert "total_found" in payload


@pytest.mark.parametrize(
    ("timezone_name", "utc_instant", "weekday", "next_slot"),
    [
        ("Asia/Tashkent", "2026-12-27T20:30:00+00:00", 6, "2027-01-03"),
        ("America/Los_Angeles", "2026-12-28T01:30:00+00:00", 0, "2026-12-28"),
    ],
)
def test_search_doctors_uses_one_clinic_day_for_weekly_hints(
    client, db_session, monkeypatch, timezone_name, utc_instant, weekday, next_slot
) -> None:
    from zoneinfo import ZoneInfo

    from app.crud import clinic
    from app.models.clinic import ClinicSettings

    instant = datetime.fromisoformat(utc_instant)
    expected_day = instant.astimezone(ZoneInfo(timezone_name)).date()
    assert instant.date().weekday() == weekday
    assert expected_day.weekday() != weekday

    class HostDate(date):
        @classmethod
        def today(cls):
            return instant.date()

    monkeypatch.setattr(clinic, "_date", HostDate)
    # The route must use the settings-backed clinic-day service once. Its
    # clock is fixed here to keep the request deterministic across host zones.
    calls = []

    def fixed_clinic_day(db):
        calls.append(True)
        zone = ZoneInfo(clinic.get_queue_settings(db)["timezone"])
        return instant.astimezone(zone).date()

    monkeypatch.setattr(clinic, "clinic_today", fixed_clinic_day)
    setting = db_session.query(ClinicSettings).filter_by(key="timezone").first()
    if setting is None:
        setting = ClinicSettings(key="timezone", category="queue")
        db_session.add(setting)
    setting.category = "queue"
    setting.value = timezone_name
    label = f"weekly-{_suffix()}"
    doctor = _make_doctor(db_session, label=label)
    db_session.add(
        Schedule(
            doctor_id=doctor.id,
            weekday=weekday,
            active=True,
            start_time=time(9),
            end_time=time(17),
        )
    )
    db_session.commit()
    user, _patient = _make_patient_user(db_session, label="weekly")
    headers = _patient_headers(client, user)
    response = client.post(
        "/api/v1/mobile/doctors/search",
        json={"name": label, "limit": 5},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    rows = response.json()["doctors"]
    assert len(rows) == 1 and rows[0]["id"] == doctor.id
    assert rows[0]["available_today"] is False
    assert rows[0]["next_available_slot"] == next_slot
    assert calls == [True]


# ==================== 2. GET /doctors/{id}/schedule ====================


def test_get_doctor_schedule_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="sched")
    headers = _patient_headers(client, user)
    doctor = _make_doctor(db_session, label="sched")

    today = date.today()
    date_from = today.isoformat()
    date_to = (today + timedelta(days=7)).isoformat()

    response = client.get(
        f"/api/v1/mobile/doctors/{doctor.id}/schedule",
        params={"date_from": date_from, "date_to": date_to},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["doctor_id"] == doctor.id
    assert "schedule" in payload


# ==================== 3. POST /services/search ====================


def test_search_services_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="svc")
    headers = _patient_headers(client, user)

    response = client.post(
        "/api/v1/mobile/services/search",
        json={"category": None, "name": None, "limit": 5},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert "services" in payload
    assert "total_found" in payload


# ==================== 4. GET /services/categories ====================


def test_get_service_categories_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="cat")
    headers = _patient_headers(client, user)

    # Seed a category so the response has at least one row.
    category = ServiceCategory(
        code=f"MOB_{_suffix()}",
        name_ru="Мобильная категория",
        specialty="therapy",
        active=True,
    )
    db_session.add(category)
    db_session.commit()
    db_session.refresh(category)

    response = client.get(
        "/api/v1/mobile/services/categories",
        headers=headers,
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert "categories" in payload


# ==================== 5. GET /queues/status ====================


def test_get_queues_status_returns_200(client, db_session) -> None:
    from app.models.online_queue import DailyQueue

    user, _patient = _make_patient_user(db_session, label="qst")
    headers = _patient_headers(client, user)
    doctor = _make_doctor(db_session, label="qst")

    queue = DailyQueue(
        day=date.today(),
        specialist_id=doctor.id,
        active=True,
    )
    db_session.add(queue)
    db_session.commit()
    db_session.refresh(queue)

    response = client.get(
        "/api/v1/mobile/queues/status",
        headers=headers,
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert "queues" in payload
    assert "last_updated" in payload


# ==================== 6. GET /queues/my-position ====================


def test_get_my_queue_position_returns_200(client, db_session) -> None:
    from app.models.online_queue import DailyQueue, OnlineQueueEntry

    user, patient = _make_patient_user(db_session, label="qpos")
    headers = _patient_headers(client, user)
    doctor = _make_doctor(db_session, label="qpos")

    queue = DailyQueue(
        day=date.today(),
        specialist_id=doctor.id,
        active=True,
    )
    db_session.add(queue)
    db_session.commit()
    db_session.refresh(queue)

    entry = OnlineQueueEntry(
        queue_id=queue.id,
        number=1,
        patient_id=patient.id,
        patient_name=patient.short_name(),
        phone=patient.phone,
        source="online",
        status="waiting",
    )
    db_session.add(entry)
    db_session.commit()
    db_session.refresh(entry)

    response = client.get(
        "/api/v1/mobile/queues/my-position",
        headers=headers,
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert "positions" in payload


# ==================== 7. POST /appointments/cancel ====================


def test_cancel_appointment_returns_200(client, db_session) -> None:
    user, patient = _make_patient_user(db_session, label="cancel")
    headers = _patient_headers(client, user)
    doctor = _make_doctor(db_session, label="cancel")

    # Appointment must be more than 2 hours in the future for the cancel
    # check to pass.
    future_date = date.today() + timedelta(days=1)
    appointment = Appointment(
        patient_id=patient.id,
        doctor_id=doctor.id,
        appointment_date=future_date,
        appointment_time="10:00",
        status="scheduled",
    )
    db_session.add(appointment)
    db_session.commit()
    db_session.refresh(appointment)

    response = client.post(
        "/api/v1/mobile/appointments/cancel",
        json={"appointment_id": appointment.id, "reason": "test cancel"},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["success"] is True


# ==================== 8. POST /appointments/reschedule ====================


def test_reschedule_appointment_returns_200(client, db_session) -> None:
    user, patient = _make_patient_user(db_session, label="resched")
    headers = _patient_headers(client, user)
    doctor = _make_doctor(db_session, label="resched")

    # Appointment must be more than 4 hours in the future for the reschedule
    # check to pass.
    future_date = date.today() + timedelta(days=2)
    appointment = Appointment(
        patient_id=patient.id,
        doctor_id=doctor.id,
        appointment_date=future_date,
        appointment_time="10:00",
        status="scheduled",
    )
    db_session.add(appointment)
    db_session.commit()
    db_session.refresh(appointment)

    new_date = (date.today() + timedelta(days=5)).isoformat()
    response = client.post(
        "/api/v1/mobile/appointments/reschedule",
        json={
            "appointment_id": appointment.id,
            "new_date": new_date,
            "new_time": "11:30",
            "reason": "test reschedule",
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["success"] is True


# ==================== 9. POST /feedback ====================


def test_submit_feedback_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="fb")
    headers = _patient_headers(client, user)

    response = client.post(
        "/api/v1/mobile/feedback",
        json={
            "type": "review",
            "rating": 5,
            "message": "Отличная клиника!",
            "appointment_id": None,
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["success"] is True


# ==================== 10. POST /emergency/contact ====================


def test_emergency_contact_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="emrg")
    headers = _patient_headers(client, user)

    response = client.post(
        "/api/v1/mobile/emergency/contact",
        json={
            "type": "clinic",
            "message": "Test emergency",
            "location": {"lat": 41.0, "lng": 69.0},
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["success"] is True


# ==================== 11. PUT /profile ====================


def test_update_profile_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="prof")
    headers = _patient_headers(client, user)

    response = client.put(
        "/api/v1/mobile/profile",
        json={
            "full_name": "Updated Name",
            "birth_date": "1985-05-05",
            "address": "New Address",
            "emergency_contact": "+998900000121",
            "allergies": "Penicillin",
            "chronic_conditions": "Asthma",
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["success"] is True


# ==================== 12. POST /profile/avatar ====================


def test_upload_avatar_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="avatar")
    headers = _patient_headers(client, user)

    response = client.post(
        "/api/v1/mobile/profile/avatar",
        files={
            "file": ("avatar.png", b"\x89PNG\r\n\x1a\nfake-png-bytes", "image/png"),
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["success"] is True
    assert "avatar_url" in response.json()


# ==================== 13. PUT /settings/notifications ====================


def test_update_notification_settings_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="nsu")
    headers = _patient_headers(client, user)

    response = client.put(
        "/api/v1/mobile/settings/notifications",
        json={
            "push_enabled": True,
            "sms_enabled": False,
            "email_enabled": True,
            "appointment_reminders": True,
            "lab_results": True,
            "promotions": False,
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["success"] is True


# ==================== 14. GET /settings/notifications ====================


def test_get_notification_settings_returns_200(client, db_session) -> None:
    user, _patient = _make_patient_user(db_session, label="nsg")
    headers = _patient_headers(client, user)

    response = client.get(
        "/api/v1/mobile/settings/notifications",
        headers=headers,
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert "push_enabled" in payload
    assert "sms_enabled" in payload


def test_mobile_notification_categories_and_channels_are_independent(client, db_session):
    from itertools import product

    from app.crud.user import get_notification_settings, update_notification_settings
    from app.models.user_profile import UserNotificationSettings, UserPreferences
    from app.services.notifications_pkg import NotificationSenderService

    user, _ = _make_patient_user(db_session, label="categories")
    headers = _patient_headers(client, user)
    path = "/api/v1/mobile/settings/notifications"
    sender = NotificationSenderService()
    assert client.get(path, headers=headers).json()["sms_enabled"] is False
    assert db_session.query(UserPreferences).filter_by(user_id=user.id).count() == 0

    assert not sender._channel_opted_in(
        db=db_session, user_id=user.id, channel="sms", event_type="lab_results"
    )
    disabled = {
        "push_enabled": False, "sms_enabled": False, "email_enabled": False,
        "appointment_reminders": True, "lab_results": True, "promotions": False,
    }
    assert client.put(path, headers=headers, json=disabled).status_code == 200
    db_session.expire_all()
    assert client.get(path, headers=headers).json() == disabled
    for channel in ("push", "email", "sms"):
        assert not sender._channel_opted_in(
            db=db_session, user_id=user.id, channel=channel, event_type="appointment_reminder"
        )

    partial = {"push_enabled": True, "lab_results": False}
    assert client.put(path, headers=headers, json=partial).status_code == 200
    db_session.expire_all()
    assert client.get(path, headers=headers).json() == {**disabled, **partial}
    for event, expected in (
        ("lab_results", False), ("lab_result_sent_confirmation", False), ("queue_position", True),
    ):
        assert sender._channel_opted_in(
            db=db_session, user_id=user.id, channel="push", event_type=event
        ) is expected

    # All six switches round-trip independently, including an existing
    # event-specific opt-out that the coarse mobile settings must not clear.
    notif = db_session.query(UserNotificationSettings).filter_by(user_id=user.id).one()
    notif.push_appointment_reminder = False
    db_session.commit()
    keys = tuple(get_notification_settings(db_session, user_id=user.id))
    assert len(keys) == 6
    for values in product((False, True), repeat=len(keys)):
        requested = dict(zip(keys, values, strict=True))
        update_notification_settings(db_session, user_id=user.id, settings=requested)
        db_session.expire_all()
        assert get_notification_settings(db_session, user_id=user.id) == requested
    assert not sender._channel_opted_in(
        db=db_session, user_id=user.id, channel="push", event_type="appointment_reminder"
    )

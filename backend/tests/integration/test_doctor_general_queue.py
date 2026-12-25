from __future__ import annotations

import secrets
from datetime import date, datetime, time
from decimal import Decimal

import pytest

from app.core.security import get_password_hash
from app.crud.clinic import clinic_today
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.emr_v2 import EMRRecord
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.payment import Payment
from app.models.user import User
from app.models.visit import Visit


def _create_doctor_queue_world(
    db_session,
    test_patient,
    *,
    suffix,
    emr_status,
    visit_id=None,
    specialty="dermatology",
):
    is_cardiology = specialty in {"cardio", "cardiology", "cardiologist"}
    username_prefix = "cardio" if is_cardiology else "derma"
    password = secrets.token_urlsafe(24)
    user = User(
        username=f"{username_prefix}_completion_{suffix}",
        email=f"{username_prefix}_completion_{suffix}@example.test",
        full_name=(
            "Test Cardiology Doctor" if is_cardiology else "Test Dermatology Doctor"
        ),
        hashed_password=get_password_hash(password),
        role="cardio" if is_cardiology else "derma",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)

    doctor = Doctor(
        user_id=user.id,
        specialty=specialty,
        active=True,
        cabinet="404",
    )
    db_session.add(doctor)
    db_session.commit()
    db_session.refresh(doctor)

    clinic_day = clinic_today(db_session)
    queue = DailyQueue(
        day=clinic_day,
        specialist_id=doctor.id,
        queue_tag=specialty,
        active=True,
    )
    db_session.add(queue)
    db_session.commit()
    db_session.refresh(queue)

    visit = Visit(
        id=visit_id,
        patient_id=test_patient.id,
        doctor_id=doctor.id,
        visit_date=clinic_day,
        status="in_progress",
    )
    db_session.add(visit)
    db_session.flush()
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        number=1,
        patient_id=test_patient.id,
        patient_name=test_patient.short_name(),
        phone=test_patient.phone,
        source="registrar",
        status="in_progress",
        visit_id=visit.id,
    )
    db_session.add(entry)
    if emr_status is not None:
        db_session.add(
            EMRRecord(
                patient_id=test_patient.id,
                visit_id=visit.id,
                created_by=user.id,
                status=emr_status,
                data={},
            )
        )
    db_session.commit()
    db_session.refresh(visit)
    db_session.refresh(entry)
    return user, entry, visit, password


@pytest.mark.integration
class TestDoctorGeneralQueue:
    def test_general_queue_uses_current_user_when_doctor_row_is_missing(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        queue = DailyQueue(
            day=clinic_today(db_session),
            specialist_id=test_doctor_user.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="waiting",
        )
        db_session.add(entry)
        db_session.commit()
        db_session.refresh(entry)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/general/queue/today", headers=headers)

        assert response.status_code == 200
        payload = response.json()
        assert payload["queue_exists"] is True
        assert payload["doctor"]["id"] == test_doctor_user.id
        assert payload["doctor"]["name"] == (
            test_doctor_user.full_name or test_doctor_user.username
        )
        assert payload["doctor"]["specialty"] == "general"
        assert payload["stats"]["waiting"] == 1
        assert len(payload["entries"]) == 1
        assert payload["entries"][0]["id"] == entry.id
        assert payload["entries"][0]["patient_id"] == test_patient.id
        assert payload["entries"][0]["visit_id"] is None
        assert payload["entries"][0]["patient_name"] == test_patient.short_name()
        assert payload["can_call_next"] is True
        assert payload["next_call_entry_id"] == entry.id
        assert set(payload["entries"][0]["available_actions"]) == {"call", "no_show"}
        assert payload["entries"][0]["can_call"] is True
        assert payload["entries"][0]["can_no_show"] is True
        assert payload["entries"][0]["can_start_visit"] is False
        assert payload["entries"][0]["can_complete"] is False

    def test_general_queue_exposes_backend_owned_start_and_complete_actions(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=clinic_today(db_session),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        called_entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="called",
        )
        in_progress_entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=2,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="in_progress",
        )
        db_session.add_all([called_entry, in_progress_entry])
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/general/queue/today", headers=headers)

        assert response.status_code == 200
        entries = response.json()["entries"]
        called_payload = entries[0]
        in_progress_payload = entries[1]

        assert called_payload["status"] == "called"
        assert "start_visit" in called_payload["available_actions"]
        assert "complete" not in called_payload["available_actions"]
        assert called_payload["can_start_visit"] is True
        assert called_payload["can_complete"] is False

        assert in_progress_payload["status"] == "in_progress"
        assert set(in_progress_payload["available_actions"]) == {"complete"}
        assert in_progress_payload["can_start_visit"] is False
        assert in_progress_payload["can_complete"] is True

    @pytest.mark.parametrize("emr_status", [None, "draft"])
    def test_dermatology_queue_hides_complete_without_saved_non_draft_emr(
        self,
        client,
        db_session,
        test_patient,
        emr_status,
    ):
        user, entry, _visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="missing" if emr_status is None else "draft",
            emr_status=emr_status,
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/dermatology/queue/today", headers=headers)

        assert response.status_code == 200
        payload = next(
            row for row in response.json()["entries"] if row["id"] == entry.id
        )
        assert payload["can_complete"] is False
        assert "complete" not in payload["available_actions"]

    def test_dermatology_queue_allows_completion_for_unsigned_non_draft_emr(
        self,
        client,
        db_session,
        test_patient,
    ):
        user, entry, _visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="in_progress",
            emr_status="in_progress",
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/dermatology/queue/today", headers=headers)

        assert response.status_code == 200
        payload = next(
            row for row in response.json()["entries"] if row["id"] == entry.id
        )
        assert payload["can_complete"] is True
        assert "complete" in payload["available_actions"]

    @pytest.mark.parametrize("emr_status", [None, "draft"])
    def test_dermatology_completion_rejects_missing_or_draft_emr_atomically(
        self,
        client,
        db_session,
        test_patient,
        emr_status,
    ):
        user, entry, visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="complete_missing" if emr_status is None else "complete_draft",
            emr_status=emr_status,
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete", headers=headers
        )

        assert response.status_code == 409
        db_session.refresh(entry)
        db_session.refresh(visit)
        assert entry.status == "in_progress"
        assert entry.served_by_user_id is None
        assert entry.served_at is None
        assert visit.status == "in_progress"

    def test_dermatology_completion_accepts_unsigned_non_draft_emr(
        self,
        client,
        db_session,
        test_patient,
    ):
        user, entry, visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="complete_unsigned",
            emr_status="in_progress",
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete", headers=headers
        )

        assert response.status_code == 200, response.text
        db_session.refresh(entry)
        db_session.refresh(visit)
        assert entry.status == "served"
        assert visit.status == "completed"
        emr = db_session.query(EMRRecord).filter(EMRRecord.visit_id == visit.id).one()
        assert emr.status == "in_progress"
        assert emr.signed_at is None
        assert emr.signed_by is None

    @pytest.mark.parametrize("legacy_kind", ["visit", "appointment"])
    def test_dermatology_legacy_completion_also_requires_saved_emr(
        self,
        client,
        db_session,
        test_patient,
        legacy_kind,
    ):
        legacy_visit_id = 990001 if legacy_kind == "visit" else None
        user, entry, visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix=f"legacy_{legacy_kind}",
            emr_status=None,
            visit_id=legacy_visit_id,
        )
        legacy_record_id = visit.id
        appointment = None
        if legacy_kind == "appointment":
            appointment = Appointment(
                id=990002,
                patient_id=test_patient.id,
                doctor_id=visit.doctor_id,
                appointment_date=date.today(),
                appointment_time="10:00",
                status="in_visit",
                visit_type="paid",
                payment_type="cash",
                services=["consultation"],
            )
            db_session.add(appointment)
            db_session.commit()
            legacy_record_id = appointment.id

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{legacy_record_id}/complete", headers=headers
        )

        assert response.status_code == 409
        db_session.refresh(entry)
        db_session.refresh(visit)
        assert entry.status == "in_progress"
        assert visit.status == "in_progress"
        if appointment is not None:
            db_session.refresh(appointment)
            assert appointment.status == "in_visit"

    @pytest.mark.parametrize("emr_status", [None, "draft"])
    def test_cardiology_queue_hides_complete_without_saved_non_draft_emr(
        self,
        client,
        db_session,
        test_patient,
        emr_status,
    ):
        user, entry, _visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="queue_missing" if emr_status is None else "queue_draft",
            emr_status=emr_status,
            specialty="cardiology",
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/cardiology/queue/today", headers=headers)

        assert response.status_code == 200
        payload = next(
            row for row in response.json()["entries"] if row["id"] == entry.id
        )
        assert payload["can_complete"] is False
        assert "complete" not in payload["available_actions"]

    def test_cardiology_queue_allows_completion_for_saved_non_draft_emr(
        self,
        client,
        db_session,
        test_patient,
    ):
        user, entry, _visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="queue_ready",
            emr_status="in_progress",
            specialty="cardiology",
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/cardiology/queue/today", headers=headers)

        assert response.status_code == 200
        payload = next(
            row for row in response.json()["entries"] if row["id"] == entry.id
        )
        assert payload["can_complete"] is True
        assert "complete" in payload["available_actions"]

    @pytest.mark.parametrize("emr_status", [None, "draft"])
    def test_cardiology_queue_completion_rejects_missing_or_draft_emr_atomically(
        self,
        client,
        db_session,
        test_patient,
        emr_status,
    ):
        user, entry, visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="complete_missing" if emr_status is None else "complete_draft",
            emr_status=emr_status,
            specialty="cardiology",
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete", headers=headers, json={}
        )

        assert response.status_code == 409
        db_session.refresh(entry)
        db_session.refresh(visit)
        assert entry.status == "in_progress"
        assert entry.served_by_user_id is None
        assert entry.served_at is None
        assert visit.status == "in_progress"

    def test_cardiology_queue_completion_accepts_saved_non_draft_emr(
        self,
        client,
        db_session,
        test_patient,
    ):
        user, entry, visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="complete_ready",
            emr_status="in_progress",
            specialty="cardiology",
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete", headers=headers, json={}
        )

        assert response.status_code == 200, response.text
        db_session.refresh(entry)
        db_session.refresh(visit)
        assert entry.status == "served"
        assert visit.status == "completed"

    @pytest.mark.parametrize("legacy_kind", ["visit", "appointment"])
    @pytest.mark.parametrize("emr_status", [None, "draft"])
    def test_cardiology_legacy_completion_rejects_missing_or_draft_emr(
        self,
        client,
        db_session,
        test_patient,
        legacy_kind,
        emr_status,
    ):
        legacy_visit_id = 990001 if legacy_kind == "visit" else None
        user, entry, visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix=f"legacy_{legacy_kind}_{emr_status or 'missing'}",
            emr_status=emr_status,
            visit_id=legacy_visit_id,
            specialty="cardiology",
        )
        legacy_record_id = visit.id
        appointment = None
        if legacy_kind == "appointment":
            appointment = Appointment(
                id=990002,
                patient_id=test_patient.id,
                doctor_id=visit.doctor_id,
                appointment_date=date.today(),
                appointment_time=None,
                status="in_visit",
                visit_type="paid",
                payment_type="cash",
                services=["consultation"],
            )
            db_session.add(appointment)
            db_session.commit()
            legacy_record_id = appointment.id

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{legacy_record_id}/complete",
            headers=headers,
            json={},
        )

        assert response.status_code == 409
        db_session.refresh(entry)
        db_session.refresh(visit)
        assert entry.status == "in_progress"
        assert visit.status == "in_progress"
        if appointment is not None:
            db_session.refresh(appointment)
            assert appointment.status == "in_visit"

    def test_queue_commands_reject_statuses_without_backend_action(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        waiting_entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="waiting",
        )
        called_entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=2,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="called",
        )
        db_session.add_all([waiting_entry, called_entry])
        db_session.commit()
        db_session.refresh(waiting_entry)
        db_session.refresh(called_entry)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        start_response = client.post(
            f"/api/v1/doctor/queue/{waiting_entry.id}/start-visit",
            headers=headers,
        )
        complete_response = client.post(
            f"/api/v1/doctor/queue/{called_entry.id}/complete",
            headers=headers,
        )

        assert start_response.status_code == 400
        assert complete_response.status_code == 400
        db_session.refresh(waiting_entry)
        db_session.refresh(called_entry)
        assert waiting_entry.status == "waiting"
        assert called_entry.status == "called"

    def test_start_visit_does_not_reuse_another_doctors_open_visit(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        other_doctor = Doctor(
            user_id=None,
            specialty="dermatology",
            active=True,
            cabinet="202",
        )
        db_session.add_all([doctor, other_doctor])
        db_session.commit()
        db_session.refresh(doctor)
        db_session.refresh(other_doctor)

        unrelated_visit = Visit(
            patient_id=test_patient.id,
            doctor_id=other_doctor.id,
            visit_date=date.today(),
            visit_time="08:00",
            status="open",
            notes="do not touch",
            discount_mode="none",
            source="desk",
        )
        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add_all([unrelated_visit, queue])
        db_session.commit()
        db_session.refresh(unrelated_visit)
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="called",
        )
        db_session.add(entry)
        db_session.commit()
        db_session.refresh(entry)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/start-visit",
            headers=headers,
        )

        assert response.status_code == 200, response.text
        start_payload = response.json()
        db_session.refresh(entry)
        db_session.refresh(unrelated_visit)
        created_visit = (
            db_session.query(Visit)
            .filter(
                Visit.patient_id == test_patient.id,
                Visit.visit_date == date.today(),
                Visit.doctor_id == doctor.id,
            )
            .one()
        )

        assert entry.status == "in_progress"
        assert start_payload["entry_id"] == entry.id
        assert start_payload["patient_id"] == test_patient.id
        assert start_payload["visit_id"] == created_visit.id
        assert entry.visit_id == created_visit.id
        assert created_visit.id != unrelated_visit.id
        assert created_visit.notes is not None
        assert unrelated_visit.status == "open"
        assert unrelated_visit.visit_time == "08:00"
        assert unrelated_visit.notes == "do not touch"

    @pytest.mark.parametrize(
        ("notes_length", "expect_stamp"),
        [
            (None, True),
            (64, True),
            (512 - len("\nПрием начат в 00:00"), True),
            (513 - len("\nПрием начат в 00:00"), False),
            (512, False),
        ],
        ids=["empty", "existing", "exact-fit", "one-over", "full"],
    )
    def test_start_visit_preserves_pre_existing_visit_notes(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
        monkeypatch,
        notes_length,
        expect_stamp,
    ):
        """Preserve the full narrative even when the optional stamp cannot fit."""
        notes = (
            "SYNTHETIC заметка регистратора".ljust(notes_length, "я")
            if notes_length is not None
            else None
        )
        visit_day = clinic_today(db_session)
        start_time = time(14, 27)
        monkeypatch.setattr(
            "app.api.v1.endpoints.doctor_integration._queue_ops._clinic_now",
            lambda _db: datetime.combine(visit_day, start_time),
        )
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        pre_existing_visit = Visit(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            visit_date=visit_day,
            visit_time="08:00",
            status="open",
            notes=notes,
            discount_mode="none",
            source="desk",
        )
        queue = DailyQueue(
            day=visit_day,
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add_all([pre_existing_visit, queue])
        db_session.commit()
        db_session.refresh(pre_existing_visit)
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="called",
            visit_id=pre_existing_visit.id,
        )
        db_session.add(entry)
        db_session.commit()
        db_session.refresh(entry)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/start-visit",
            headers=headers,
        )
        assert response.status_code == 200, response.text

        db_session.refresh(entry)
        db_session.refresh(pre_existing_visit)
        assert entry.status == "in_progress"
        assert pre_existing_visit.status == "in_progress"
        assert pre_existing_visit.visit_time == "14:27"
        expected_notes = notes
        if expect_stamp:
            stamp = "Прием начат в 14:27"
            expected_notes = f"{notes}\n{stamp}" if notes else stamp
        assert pre_existing_visit.notes == expected_notes

    def test_general_queue_returns_empty_payload_without_configuration(
        self,
        client,
        test_doctor_user,
    ):
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/general/queue/today", headers=headers)

        assert response.status_code == 200
        payload = response.json()
        assert payload["queue_exists"] is False
        assert payload["entries"] == []
        assert payload["stats"] == {
            "total": 0,
            "waiting": 0,
            "called": 0,
            "served": 0,
        }
        assert payload["can_call_next"] is False
        assert payload["next_call_entry_id"] is None
        assert payload["doctor"]["id"] == test_doctor_user.id
        assert payload["doctor"]["name"] == (
            test_doctor_user.full_name or test_doctor_user.username
        )
        assert payload["doctor"]["specialty"] == "general"

    def test_call_patient_rejects_non_callable_queue_status(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="served",
        )
        db_session.add(entry)
        db_session.commit()
        db_session.refresh(entry)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/call",
            headers=headers,
        )

        assert response.status_code == 400
        db_session.refresh(entry)
        assert entry.status == "served"

    def test_complete_queue_entry_prefers_queue_entry_over_id_collision_with_visit(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        other_patient = Patient(
            first_name="Петр",
            last_name="Смирнов",
            middle_name="Тестовый",
            phone="+998900000150",
            birth_date=date(1988, 5, 5),
            address="Тестовый адрес 2",
        )
        db_session.add(other_patient)
        db_session.commit()
        db_session.refresh(other_patient)

        collision_id = 9001
        unrelated_visit = Visit(
            id=collision_id,
            patient_id=other_patient.id,
            doctor_id=None,
            visit_date=date.today(),
            status="open",
            discount_mode="none",
            source="desk",
        )
        db_session.add(unrelated_visit)

        entry = OnlineQueueEntry(
            id=collision_id,
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="diagnostics",
        )
        db_session.add(entry)
        db_session.commit()
        db_session.refresh(entry)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{collision_id}/complete",
            headers=headers,
        )

        assert response.status_code == 200
        payload = response.json()
        assert payload["success"] is True
        assert payload["entry_id"] == collision_id
        assert payload["status"] == "completed"

        db_session.refresh(entry)
        db_session.refresh(unrelated_visit)
        assert entry.status == "served"
        assert unrelated_visit.status == "open"

    def test_complete_does_not_mutate_unrelated_queue_entry_on_appointment_collision(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        other_patient = Patient(
            first_name="Collision",
            last_name="Queue",
            middle_name="Patient",
            phone="+998900000110",
            birth_date=date(1985, 4, 4),
            address="Queue patient address",
        )
        db_session.add(other_patient)
        db_session.commit()
        db_session.refresh(other_patient)

        collision_id = 9002
        appointment = Appointment(
            id=collision_id,
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            appointment_date=date.today(),
            appointment_time="12:00",
            status="paid",
            visit_type="paid",
            payment_type="cash",
            services=["consultation"],
        )
        entry = OnlineQueueEntry(
            id=collision_id,
            queue_id=queue.id,
            number=2,
            patient_id=other_patient.id,
            patient_name=other_patient.short_name(),
            phone=other_patient.phone,
            source="registrar",
            status="diagnostics",
        )
        db_session.add_all([appointment, entry])
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{collision_id}/complete",
            json={"patient_id": test_patient.id, "notes": "appointment complete"},
            headers=headers,
        )

        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["success"] is True
        assert payload["status"] == "completed"

        db_session.refresh(appointment)
        db_session.refresh(entry)
        assert appointment.status == "completed"
        assert entry.status == "diagnostics"

    def test_complete_skips_unrelated_visit_when_appointment_id_collides(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        other_patient = Patient(
            first_name="Unrelated",
            last_name="Visit",
            middle_name="Collision",
            phone="+998900000117",
            birth_date=date(1982, 6, 6),
            address="Unrelated visit address",
        )
        db_session.add(other_patient)
        db_session.commit()
        db_session.refresh(other_patient)

        collision_id = 9003
        unrelated_visit = Visit(
            id=collision_id,
            patient_id=other_patient.id,
            doctor_id=None,
            visit_date=date.today(),
            status="open",
            discount_mode="none",
            source="desk",
        )
        appointment = Appointment(
            id=collision_id,
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            appointment_date=date.today(),
            appointment_time="12:30",
            status="paid",
            visit_type="paid",
            payment_type="cash",
            services=["consultation"],
        )
        db_session.add_all([unrelated_visit, appointment])
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{collision_id}/complete",
            json={"patient_id": test_patient.id, "notes": "appointment complete"},
            headers=headers,
        )

        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["success"] is True
        assert payload["entry_id"] == collision_id
        assert payload["status"] == "completed"

        db_session.refresh(unrelated_visit)
        db_session.refresh(appointment)
        assert unrelated_visit.status == "open"
        assert appointment.status == "completed"

    @pytest.mark.parametrize(
        ("scenario", "appointment_status"),
        [
            ("linked", "completed"),
            ("linked_explicit", "completed"),
            ("foreign_source", "paid"),
            ("generated_slot", "paid"),
            ("unpaired_move", "paid"),
            ("paired_move", "completed"),
        ],
    )
    def test_completion_updates_only_a_proven_appointment(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
        monkeypatch,
        scenario,
        appointment_status,
    ):
        from datetime import UTC, datetime, time, timedelta

        from app.api.v1.endpoints.doctor_integration import _queue_ops
        from app.crud.clinic import clinic_today

        if scenario in {"linked_explicit", "foreign_source"} and not hasattr(
            Appointment, "source_visit_id"
        ):
            pytest.skip("Appointment source ownership requires the newer schema")

        day = clinic_today(db_session)
        original_day = day - timedelta(days=1) if scenario.endswith("_move") else day
        monkeypatch.setattr(
            _queue_ops,
            "_clinic_now",
            lambda _db: datetime.combine(day, time(13), tzinfo=UTC),
        )
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=day,
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        linked_visit = None
        if scenario != "generated_slot":
            linked_visit = Visit(
                patient_id=test_patient.id,
                doctor_id=doctor.id,
                visit_date=original_day,
                visit_time="13:00",
                department="general",
                status="open",
            )
            db_session.add(linked_visit)
            db_session.flush()

        appointment_source_id = None
        if scenario == "linked_explicit":
            appointment_source_id = linked_visit.id
        elif scenario == "foreign_source":
            foreign_visit = Visit(
                patient_id=test_patient.id,
                doctor_id=doctor.id,
                visit_date=day - timedelta(days=1),
                visit_time="12:00",
                department="general",
                status="open",
            )
            db_session.add(foreign_visit)
            db_session.flush()
            appointment_source_id = foreign_visit.id

        entry = OnlineQueueEntry(
            id=9004,
            queue_id=queue.id,
            number=4,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="diagnostics",
            visit_id=linked_visit.id if linked_visit is not None else None,
        )
        appointment = Appointment(
            id=9104,
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            appointment_date=original_day if scenario == "paired_move" else day,
            appointment_time="13:00",
            status="paid",
            visit_type="paid",
            payment_type="cash",
            services=["consultation"],
        )
        if appointment_source_id is not None:
            appointment.source_visit_id = appointment_source_id
        db_session.add_all([entry, appointment])
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete",
            headers=headers,
        )

        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["success"] is True
        assert payload["entry_id"] == entry.id
        assert payload["status"] == "completed"

        db_session.refresh(entry)
        db_session.refresh(appointment)
        visit = (
            db_session.query(Visit)
            .filter(
                Visit.patient_id == test_patient.id,
                Visit.doctor_id == doctor.id,
                Visit.visit_date == day,
            )
            .one()
        )

        assert entry.status == "served"
        assert visit.status == "completed"
        assert appointment.appointment_date == day
        assert appointment.status == appointment_status

    @pytest.mark.parametrize(
        ("dateless", "duplicate_status", "cancel_after_start", "diagnostics_mode"),
        [
            (False, None, False, None),
            (True, None, False, None),
            (False, "cancelled", False, None),
            (False, "paid", False, None),
            (False, None, True, None),
            (False, None, False, "resume"),
            (False, None, False, "finish-paused"),
            (True, None, False, "resume"),
            (False, "cancelled", False, "resume"),
            (False, None, True, "resume"),
        ],
        ids=[
            "late",
            "dateless",
            "rebooked",
            "ambiguous-active",
            "saved-cancelled",
            "late-pause-resume",
            "late-finish-paused",
            "dateless-pause-resume",
            "rebooked-pause-resume",
            "saved-cancelled-pause-resume",
        ],
    )
    def test_start_remembers_appointment_before_actual_time(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
        monkeypatch,
        dateless,
        duplicate_status,
        cancel_after_start,
        diagnostics_mode,
    ):
        day = clinic_today(db_session)
        monkeypatch.setattr(
            "app.api.v1.endpoints.doctor_integration._queue_ops._clinic_now",
            lambda _db: datetime.combine(day, time(13)),
        )
        doctor = Doctor(
            user_id=test_doctor_user.id, specialty="general", active=True, cabinet="101"
        )
        db_session.add(doctor)
        db_session.flush()
        queue = DailyQueue(
            day=day, specialist_id=doctor.id, queue_tag="general", active=True
        )
        visit = Visit(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            visit_date=None if dateless else day,
            visit_time="12:15",
            department="general",
            status="open",
        )
        db_session.add_all([queue, visit])
        db_session.flush()
        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="called",
            visit_id=visit.id,
        )

        def appointment(at):
            return Appointment(
                patient_id=test_patient.id,
                doctor_id=doctor.id,
                appointment_date=day,
                appointment_time=at,
                status="paid",
                visit_type="paid",
                payment_type="cash",
                services=["consultation"],
            )

        neighbor = appointment("13:00")
        original = None if dateless else appointment("12:15")
        db_session.add_all([entry, neighbor])
        if original is not None:
            db_session.add(original)
        duplicate = None
        if duplicate_status is not None:
            duplicate = appointment("12:15")
            duplicate.status = duplicate_status
            db_session.add(duplicate)
        db_session.commit()

        login = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login.status_code == 200
        headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
        base = f"/api/v1/doctor/queue/{entry.id}"
        start = client.post(f"{base}/start-visit", headers=headers)
        if duplicate_status == "paid":
            assert start.status_code == 409, start.text
            db_session.refresh(visit)
            db_session.refresh(entry)
            db_session.refresh(original)
            db_session.refresh(duplicate)
            assert visit.started_appointment_checked is False
            assert entry.status == "called"
            assert original.status == duplicate.status == "paid"
            return

        assert start.status_code == 200, start.text
        db_session.refresh(visit)
        assert visit.visit_time == "13:00"
        assert visit.started_appointment_checked is True
        expected_appointment_id = original.id if original else None
        assert visit.started_appointment_id == expected_appointment_id

        if diagnostics_mode:
            original_visit_id = visit.id
            original_visit_count = db_session.query(Visit).count()
            actual_time, notes = visit.visit_time, visit.notes
            pause = client.post(
                f"/api/v1/queue/entry/{entry.id}/diagnostics", headers=headers
            )
            assert pause.status_code == 200, pause.text
            assert pause.json()["new_status"] == "diagnostics"
            if diagnostics_mode == "resume":
                monkeypatch.setattr(
                    "app.api.v1.endpoints.doctor_integration._queue_ops._clinic_now",
                    lambda _db: datetime.combine(day, time(13, 45)),
                )
                resume = client.post(f"{base}/start-visit", headers=headers)
                assert resume.status_code == 200, resume.text
                assert resume.json()["visit_id"] == original_visit_id
            db_session.refresh(entry)
            db_session.refresh(visit)
            assert visit.started_appointment_checked is True
            assert visit.started_appointment_id == expected_appointment_id
            assert entry.visit_id == original_visit_id
            assert visit.visit_time == actual_time
            assert visit.notes == notes
            assert db_session.query(Visit).count() == original_visit_count

        if cancel_after_start:
            original.status = "cancelled"
            db_session.commit()

        finish = client.post(f"{base}/complete", headers=headers)
        assert finish.status_code == (409 if cancel_after_start else 200), finish.text
        db_session.refresh(neighbor)
        assert neighbor.status == "paid"
        if original is not None:
            db_session.refresh(original)
            assert original.status == (
                "cancelled" if cancel_after_start else "completed"
            )
        if duplicate is not None:
            db_session.refresh(duplicate)
            assert duplicate.status == "cancelled"

    def test_cardiologist_role_can_complete_queue_entry(
        self,
        client,
        db_session,
        test_patient,
    ):
        cardiologist_user = User(
            username="test_cardiologist",
            email="cardiologist@test.com",
            full_name="Test Cardiologist",
            hashed_password=get_password_hash("cardiologist123"),
            role="Cardiologist",
            is_active=True,
            is_superuser=False,
        )
        db_session.add(cardiologist_user)
        db_session.commit()
        db_session.refresh(cardiologist_user)

        doctor = Doctor(
            user_id=cardiologist_user.id,
            specialty="cardiology",
            active=True,
            cabinet="202",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="cardiology",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        visit = Visit(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            visit_date=date.today(),
            status="in_progress",
        )
        db_session.add(visit)
        db_session.flush()

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=11,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="in_progress",
            visit_id=visit.id,
        )
        emr = EMRRecord(
            patient_id=test_patient.id,
            visit_id=visit.id,
            created_by=cardiologist_user.id,
            status="in_progress",
            data={},
        )
        db_session.add_all([entry, emr])
        db_session.commit()
        db_session.refresh(entry)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={
                "username": cardiologist_user.username,
                "password": "cardiologist123",
            },
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete",
            json={"notes": "done"},
            headers=headers,
        )

        assert response.status_code == 200
        payload = response.json()
        assert payload["success"] is True
        assert payload["entry_id"] == entry.id
        assert payload["status"] == "completed"

    def test_complete_queue_entry_preserves_registration_discount_mode_when_paid(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=21,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="in_progress",
        )
        visit = Visit(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            visit_date=date.today(),
            status="open",
            discount_mode="benefit",
        )
        db_session.add_all([entry, visit])
        db_session.commit()
        db_session.refresh(entry)
        db_session.refresh(visit)

        payment = Payment(
            visit_id=visit.id,
            amount=Decimal("10000"),
            currency="UZS",
            method="cash",
            status="paid",
        )
        db_session.add(payment)
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete",
            headers=headers,
        )

        assert response.status_code == 200, response.text
        db_session.refresh(visit)
        db_session.refresh(entry)
        assert entry.status == "served"
        assert visit.status == "completed"
        assert visit.discount_mode == "benefit"

    def test_complete_visit_record_preserves_registration_discount_mode_when_paid(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        visit = Visit(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            visit_date=date.today(),
            status="open",
            discount_mode="repeat",
        )
        db_session.add(visit)
        db_session.commit()
        db_session.refresh(visit)

        payment = Payment(
            visit_id=visit.id,
            amount=Decimal("10000"),
            currency="UZS",
            method="cash",
            status="paid",
        )
        db_session.add(payment)
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{visit.id}/complete",
            headers=headers,
        )

        assert response.status_code == 200, response.text
        db_session.refresh(visit)
        assert visit.status == "completed"
        assert visit.discount_mode == "repeat"

    def test_complete_visit_record_rejects_other_doctor_visit(
        self,
        client,
        db_session,
        test_doctor_user,
    ):
        actor_doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="301",
        )
        other_user = User(
            username="other_visit_doctor",
            email="other.visit.doctor@test.com",
            full_name="Other Visit Doctor",
            hashed_password=get_password_hash("other123"),
            role="Doctor",
            is_active=True,
            is_superuser=False,
        )
        other_patient = Patient(
            first_name="Other",
            last_name="Visit",
            middle_name="Doctor",
            phone="+998900000128",
            birth_date=date(1984, 7, 7),
            address="Other doctor visit address",
        )
        db_session.add_all([actor_doctor, other_user, other_patient])
        db_session.commit()
        db_session.refresh(actor_doctor)
        db_session.refresh(other_user)
        db_session.refresh(other_patient)

        other_doctor = Doctor(
            user_id=other_user.id,
            specialty="cardiology",
            active=True,
            cabinet="303",
        )
        db_session.add(other_doctor)
        db_session.commit()
        db_session.refresh(other_doctor)

        visit = Visit(
            patient_id=other_patient.id,
            doctor_id=other_doctor.id,
            visit_date=date.today(),
            status="open",
            discount_mode="none",
        )
        db_session.add(visit)
        db_session.commit()
        db_session.refresh(visit)

        assert actor_doctor.id != other_doctor.id

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{visit.id}/complete",
            json={"patient_id": other_patient.id, "notes": "wrong doctor"},
            headers=headers,
        )

        assert response.status_code == 403
        db_session.refresh(visit)
        assert visit.status == "open"

    def test_complete_appointment_record_rejects_other_doctor_appointment(
        self,
        client,
        db_session,
        test_doctor_user,
    ):
        actor_doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="302",
        )
        other_user = User(
            username="other_appointment_doctor",
            email="other.appointment.doctor@test.com",
            full_name="Other Appointment Doctor",
            hashed_password=get_password_hash("other123"),
            role="Doctor",
            is_active=True,
            is_superuser=False,
        )
        other_patient = Patient(
            first_name="Other",
            last_name="Appointment",
            middle_name="Doctor",
            phone="+998900000130",
            birth_date=date(1986, 8, 8),
            address="Other doctor appointment address",
        )
        db_session.add_all([actor_doctor, other_user, other_patient])
        db_session.commit()
        db_session.refresh(actor_doctor)
        db_session.refresh(other_user)
        db_session.refresh(other_patient)

        other_doctor = Doctor(
            user_id=other_user.id,
            specialty="cardiology",
            active=True,
            cabinet="304",
        )
        db_session.add(other_doctor)
        db_session.commit()
        db_session.refresh(other_doctor)

        appointment = Appointment(
            patient_id=other_patient.id,
            doctor_id=other_doctor.id,
            appointment_date=date.today(),
            appointment_time="14:30",
            status="paid",
            visit_type="paid",
            payment_type="cash",
            services=["consultation"],
        )
        db_session.add(appointment)
        db_session.commit()
        db_session.refresh(appointment)

        assert actor_doctor.id != other_doctor.id

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{appointment.id}/complete",
            json={"patient_id": other_patient.id, "notes": "wrong doctor"},
            headers=headers,
        )

        assert response.status_code == 403
        db_session.refresh(appointment)
        assert appointment.status == "paid"

    def test_doctor_stats_reads_daily_queue_by_doctor_id(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        queue = DailyQueue(
            day=date.today(),
            specialist_id=doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=5,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="served",
        )
        db_session.add(entry)
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/stats", headers=headers)

        assert response.status_code == 200
        payload = response.json()
        assert payload["doctor"]["cabinet"] == "101"
        assert payload["stats"]["total_patients"] >= 1

    def test_complete_visit_record_persists_medical_payload(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        """DOCCOMP-BE-001: a non-empty payload must persist, not 500."""
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        visit = Visit(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            visit_date=date.today(),
            status="in_progress",
            discount_mode="none",
        )
        db_session.add(visit)
        db_session.commit()
        db_session.refresh(visit)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{visit.id}/complete",
            headers=headers,
            json={
                "diagnosis": "J06.9",
                "treatment": "rest and fluids",
                "recommendations": "follow-up in 5 days",
                "next_visit": "2026-12-20",
            },
        )

        assert response.status_code == 200, response.text
        db_session.refresh(visit)
        assert visit.status == "completed"
        assert "\u0414\u0438\u0430\u0433\u043d\u043e\u0437: J06.9" in (
            visit.notes or ""
        )
        assert "\u041b\u0435\u0447\u0435\u043d\u0438\u0435: rest and fluids" in (
            visit.notes or ""
        )
        assert (
            "\u0420\u0435\u043a\u043e\u043c\u0435\u043d\u0434\u0430\u0446\u0438\u0438: follow-up in 5 days"
            in (visit.notes or "")
        )
        assert (
            "\u0421\u043b\u0435\u0434\u0443\u044e\u0449\u0438\u0439 \u0432\u0438\u0437\u0438\u0442: 2026-12-20"
            in (visit.notes or "")
        )

    def test_complete_visit_record_rejects_oversized_medical_payload_atomically(
        self,
        client,
        db_session,
        test_doctor_user,
        test_patient,
    ):
        """DOCCOMP-BE-001: an unpresentable payload must not complete first."""
        doctor = Doctor(
            user_id=test_doctor_user.id,
            specialty="general",
            active=True,
            cabinet="101",
        )
        db_session.add(doctor)
        db_session.commit()
        db_session.refresh(doctor)

        visit = Visit(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            visit_date=date.today(),
            status="in_progress",
            discount_mode="none",
            notes="n" * 500,
        )
        db_session.add(visit)
        db_session.commit()
        db_session.refresh(visit)

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": test_doctor_user.username, "password": "doctor123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{visit.id}/complete",
            headers=headers,
            json={"diagnosis": "D" * 100},
        )

        assert response.status_code == 422, response.text
        db_session.refresh(visit)
        assert visit.status == "in_progress"
        assert visit.notes == "n" * 500

    def test_complete_queue_entry_persists_medical_payload(
        self,
        client,
        db_session,
        test_patient,
    ):
        """DOCCOMP-BE-001: the queue branch must not silently drop the payload."""
        user, entry, visit, password = _create_doctor_queue_world(
            db_session,
            test_patient,
            suffix="complete_payload",
            emr_status=None,
            specialty="general",
        )
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": password},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.post(
            f"/api/v1/doctor/queue/{entry.id}/complete",
            headers=headers,
            json={"diagnosis": "J06.9", "treatment": "rest and fluids"},
        )

        assert response.status_code == 200, response.text
        db_session.refresh(entry)
        db_session.refresh(visit)
        assert entry.status == "served"
        assert visit.status == "completed"
        assert "\u0414\u0438\u0430\u0433\u043d\u043e\u0437: J06.9" in (
            visit.notes or ""
        )
        assert "\u041b\u0435\u0447\u0435\u043d\u0438\u0435: rest and fluids" in (
            visit.notes or ""
        )

    def test_general_queue_fails_closed_for_staff_user_id_collision(
        self,
        client,
        db_session,
        registrar_user,
        test_patient,
    ):
        """DOCGENERAL-BE-001: a staff User.id must never select a Doctor queue."""
        owner = User(
            username="general_owner_doctor",
            email="general.owner.doctor@example.test",
            full_name="General Owner Doctor",
            hashed_password=get_password_hash(secrets.token_urlsafe(24)),
            role="Doctor",
            is_active=True,
            is_superuser=False,
        )
        db_session.add(owner)
        db_session.commit()
        db_session.refresh(owner)

        # Historical collision: Doctor.id equals an unrelated Registrar User.id.
        colliding_doctor = Doctor(
            id=registrar_user.id,
            user_id=owner.id,
            specialty="general",
            active=True,
            cabinet="777",
        )
        db_session.add(colliding_doctor)
        db_session.commit()
        db_session.refresh(colliding_doctor)

        queue = DailyQueue(
            day=clinic_today(db_session),
            specialist_id=colliding_doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="waiting",
        )
        db_session.add(entry)
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": registrar_user.username, "password": "registrar123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/general/queue/today", headers=headers)

        assert response.status_code == 200
        payload = response.json()
        assert payload["queue_exists"] is False
        assert payload["entries"] == []
        assert payload["stats"]["total"] == 0

    def test_general_queue_fails_closed_for_doctor_user_id_collision(
        self,
        client,
        db_session,
        test_patient,
    ):
        """DOCGENERAL-BE-001: even a doctor cannot inherit a colliding queue."""
        doctor_user = User(
            username="colliding_general_doctor",
            email="colliding.general.doctor@example.test",
            full_name="Colliding General Doctor",
            hashed_password=get_password_hash("colliding123"),
            role="Doctor",
            is_active=True,
            is_superuser=False,
        )
        owner = User(
            username="collision_queue_owner",
            email="collision.queue.owner@example.test",
            full_name="Collision Queue Owner",
            hashed_password=get_password_hash(secrets.token_urlsafe(24)),
            role="Doctor",
            is_active=True,
            is_superuser=False,
        )
        db_session.add_all([doctor_user, owner])
        db_session.commit()
        db_session.refresh(doctor_user)
        db_session.refresh(owner)

        colliding_doctor = Doctor(
            id=doctor_user.id,
            user_id=owner.id,
            specialty="general",
            active=True,
            cabinet="778",
        )
        db_session.add(colliding_doctor)
        db_session.commit()
        db_session.refresh(colliding_doctor)

        queue = DailyQueue(
            day=clinic_today(db_session),
            specialist_id=colliding_doctor.id,
            queue_tag="general",
            active=True,
        )
        db_session.add(queue)
        db_session.commit()
        db_session.refresh(queue)

        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            patient_id=test_patient.id,
            patient_name=test_patient.short_name(),
            phone=test_patient.phone,
            source="registrar",
            status="waiting",
        )
        db_session.add(entry)
        db_session.commit()

        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": doctor_user.username, "password": "colliding123"},
        )
        assert login_response.status_code == 200
        headers = {"Authorization": f"Bearer {login_response.json()['access_token']}"}

        response = client.get("/api/v1/doctor/general/queue/today", headers=headers)

        assert response.status_code == 200
        payload = response.json()
        assert payload["queue_exists"] is False
        assert payload["entries"] == []

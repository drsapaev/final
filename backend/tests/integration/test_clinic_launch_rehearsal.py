"""Synthetic clinic launch. No live data, SMS, QR joins or settlement."""

from datetime import time
from uuid import uuid4

import pytest

from app.crud.clinic import clinic_today
from app.models.clinic import Doctor, Schedule
from app.models.diagnostic_study import DiagnosticAssignment
from app.models.nurse_workplace import NurseWorkplaceAssignment
from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
from app.models.patient import Patient
from app.models.queue_profile import QueueProfile
from app.models.service import Service
from app.models.user import User
from app.models.visit import Visit, VisitService
from tests.conftest import mint_access_token

pytestmark = pytest.mark.integration
SPECIALTIES = (
    "cardiology",
    "neurology",
    "endocrinology",
    "pediatrics",
    "ent",
    "gynecology",
)
ROOMS = ("xray", "ultrasound", "laboratory", "physiotherapy", "procedures")


def _staff(db, name, role):
    actor = User(
        username="synthetic_" + name,
        full_name="SYNTHETIC-" + name,
        email=name + "@example.invalid",
        role=role,
        hashed_password="not-used",
        is_active=True,
    )
    db.add(actor)
    db.flush()
    return actor


def test_clinic_launch_rehearsal(client, db_session, admin_user, registrar_user):
    db = db_session
    day = clinic_today(db)
    routes = []
    for tag in SPECIALTIES + ROOMS:
        db.add(
            QueueProfile(
                key=tag,
                title=tag,
                queue_tags=[tag],
                is_active=True,
                show_on_qr_page=False,
            )
        )
        people = []
        for n in range(
            2 if tag == "neurology" else 1 if tag in SPECIALTIES + ROOMS[:2] else 0
        ):
            user = _staff(db, tag + str(n), "Doctor")
            clinician = Doctor(user_id=user.id, specialty=tag, active=True)
            db.add(clinician)
            db.flush()
            db.add(
                Schedule(
                    doctor_id=clinician.id,
                    weekday=day.weekday(),
                    start_time=time(8),
                    end_time=time(18),
                    active=True,
                )
            )
            people.append(clinician.id)
        room = None
        if tag in ROOMS:
            room = QueueResource(code=tag, queue_tag=tag, display_name=tag, active=True)
            db.add(room)
            db.flush()
            if people:
                db.add(
                    DiagnosticAssignment(
                        doctor_id=people[0],
                        queue_resource_id=room.id,
                        updated_by=admin_user.id,
                    )
                )
            if tag in ("physiotherapy", "procedures"):
                nurse = _staff(db, tag, "Nurse")
                db.add(
                    NurseWorkplaceAssignment(
                        user_id=nurse.id, queue_resource_id=room.id, is_active=True
                    )
                )
        for i in range(6 if tag == "laboratory" else 2):
            service = Service(
                name="SYNTHETIC-" + tag + str(i),
                service_code=f"T{len(routes):02}",
                queue_tag=tag,
                department_key=tag,
                price=10000 + i,
                currency="UZS",
                active=True,
                requires_doctor=not room,
                is_consultation=not room,
            )
            db.add(service)
            db.flush()
            routes.append((tag, service.id, None if room else people[i % len(people)]))
    patients = [
        Patient(first_name="SYNTHETIC", last_name=f"Launch-{n}") for n in range(60)
    ]
    db.add_all(patients)
    db.commit()
    admin = {"Authorization": f"Bearer {mint_access_token(admin_user)}"}
    registrar = {"Authorization": f"Bearer {mint_access_token(registrar_user)}"}
    result = client.post(
        "/api/v1/admin/clinic-wizard/check",
        headers=admin,
        json={"selected": list(SPECIALTIES + ROOMS)},
    )
    assert result.status_code == 200, result.text
    report = result.json()
    profiles = {p["key"]: p for p in report["profiles"]}
    assert len(profiles) == 11
    assert profiles["neurology"]["doctors"] == 2
    assert report["service_count"] == report["bookable_count"] == 26, profiles
    assert all(p["registration_ready"] and not p["qr_ready"] for p in profiles.values())
    assert not report["ready"] and "lab_config" in profiles["laboratory"]["issues"]
    assert all(profiles[tag]["result_ready"] for tag in ("xray", "ultrasound"))
    assert db.query(OnlineQueueEntry).count() == 0

    for i, patient in enumerate(patients):
        visits = []
        for index in [i, i + 12] if i < 6 else [i]:
            tag, service_id, doctor_id = routes[index % len(routes)]
            visits.append(
                {
                    "doctor_id": doctor_id,
                    "department": tag,
                    "visit_date": day.isoformat(),
                    "services": [{"service_id": service_id, "quantity": 1}],
                }
            )
        quote = client.post(
            "/api/v1/registrar/cart/quote",
            headers=registrar,
            json={"items": [v["services"][0] for v in visits]},
        )
        assert quote.status_code == 200, (i, quote.text)
        response = client.post(
            "/api/v1/registrar/cart",
            headers={**registrar, "Idempotency-Key": str(uuid4())},
            json={
                "patient_id": patient.id,
                "visits": visits,
                "today_only": True,
                "quote_token": quote.json()["quote_token"],
            },
        )
        assert response.status_code == 200, (i, response.text)
        assert len(response.json()["queue_numbers"]) == len(visits)
    assert db.query(VisitService.service_id).distinct().count() == 26
    assert db.query(DailyQueue).count() == 12
    assert db.query(OnlineQueueEntry.patient_id).distinct().count() == 60
    records = (
        db.query(OnlineQueueEntry, DailyQueue, Visit)
        .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
        .join(Visit, OnlineQueueEntry.visit_id == Visit.id)
        .all()
    )
    assert len(records) == 66
    assert len({(entry.queue_id, entry.number) for entry, _, _ in records}) == 66
    for entry, queue, visit in records:
        assert entry.patient_id == visit.patient_id
        assert (queue.queue_resource_id is not None) == (queue.queue_tag in ROOMS)
        assert visit.doctor_id == queue.specialist_id

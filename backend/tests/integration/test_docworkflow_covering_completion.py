"""DOCWORKFLOW-BE-001: same-specialty covering doctor completion contract.

The owner calls. A same-specialty covering doctor may start and complete.
Completion must follow the same collaboration policy, still enforce the
saved-EMR policy, preserve the routing owner (Visit.doctor_id), and record
the actual performer plus the covering flag on the completed Visit or
Appointment row. Attribution proofs use raw SQL to bypass the ORM identity
map, matching the queue-entry attribution tests.
"""

from __future__ import annotations

import importlib.util
import secrets
from datetime import date
from pathlib import Path
from uuid import uuid4

from sqlalchemy import create_engine, inspect, text

from app.core.security import get_password_hash
from app.crud.clinic import clinic_today
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.emr_v2 import EMRRecord
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.user import User
from app.models.visit import Visit


def _make_doctor_user(
    db_session,
    *,
    label: str,
    specialty: str = "general",
    active: bool = True,
) -> tuple[User, Doctor, str]:
    suffix = uuid4().hex[:10]
    password = secrets.token_urlsafe(24)
    user = User(
        username=f"docworkflow_{label}_{suffix}",
        email=f"docworkflow-{label}-{suffix}@example.test",
        full_name=f"DocWorkflow {label}",
        hashed_password=get_password_hash(password),
        role="Doctor",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)

    doctor = Doctor(
        user_id=user.id,
        specialty=specialty,
        active=active,
        cabinet="501",
    )
    db_session.add(doctor)
    db_session.commit()
    db_session.refresh(doctor)
    return user, doctor, password


def _make_patient(db_session) -> Patient:
    suffix = uuid4().hex[:10]
    patient = Patient(
        first_name="Synthetic",
        last_name=f"DocWorkflow{suffix}",
        phone="+998900000000",
        birth_date=date(1991, 1, 1),
    )
    db_session.add(patient)
    db_session.commit()
    db_session.refresh(patient)
    return patient


def _headers(client, user: User, password: str) -> dict[str, str]:
    response = client.post(
        "/api/v1/authentication/login",
        json={"username": user.username, "password": password},
    )
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def _admin_headers(client, admin_user) -> dict[str, str]:
    from tests.conftest import mint_access_token

    return {"Authorization": f"Bearer {mint_access_token(admin_user)}"}


def _make_queue(db_session, doctor: Doctor, *, queue_tag: str) -> DailyQueue:
    queue = DailyQueue(
        day=clinic_today(db_session),
        specialist_id=doctor.id,
        queue_tag=queue_tag,
        active=True,
    )
    db_session.add(queue)
    db_session.commit()
    db_session.refresh(queue)
    return queue


def _make_entry(
    db_session,
    queue: DailyQueue,
    patient: Patient,
    *,
    status: str = "waiting",
    visit_id: int | None = None,
) -> OnlineQueueEntry:
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        number=1,
        patient_id=patient.id,
        patient_name=patient.short_name(),
        phone=patient.phone,
        source="registrar",
        status=status,
        visit_id=visit_id,
    )
    db_session.add(entry)
    db_session.commit()
    db_session.refresh(entry)
    return entry


def _visit_attribution(db_session, visit_id: int):
    return db_session.execute(
        text(
            "SELECT status, doctor_id, completed_by_user_id, completed_as_covering "
            "FROM visits WHERE id = :visit_id"
        ),
        {"visit_id": visit_id},
    ).one()


def _appointment_attribution(db_session, appointment_id: int):
    return db_session.execute(
        text(
            "SELECT status, completed_by_user_id, completed_as_covering "
            "FROM appointments WHERE id = :appointment_id"
        ),
        {"appointment_id": appointment_id},
    ).one()


def _entry_attribution(db_session, entry_id: int):
    return db_session.execute(
        text(
            "SELECT status, served_by_user_id "
            "FROM queue_entries WHERE id = :entry_id"
        ),
        {"entry_id": entry_id},
    ).one()


def test_owner_calls_before_covering_doctor_starts_and_completes(
    client, db_session
) -> None:
    owner_user, owner_doctor, owner_password = _make_doctor_user(
        db_session, label="cover_owner"
    )
    cover_user, _cover_doctor, cover_password = _make_doctor_user(
        db_session, label="cover_actor"
    )
    patient = _make_patient(db_session)
    queue = _make_queue(db_session, owner_doctor, queue_tag="general")
    entry = _make_entry(db_session, queue, patient)
    cover_headers = _headers(client, cover_user, cover_password)

    path = f"/api/v1/doctor/queue/{entry.id}/call"
    assert client.post(path, headers=cover_headers).status_code == 403
    db_session.refresh(entry)
    assert entry.status == "waiting" and entry.called_by_user_id is None
    call_response = client.post(
        path, headers=_headers(client, owner_user, owner_password)
    )
    assert call_response.status_code == 200, call_response.text
    db_session.refresh(entry)
    assert entry.called_by_user_id == owner_user.id

    start_response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/start-visit",
        headers=cover_headers,
    )
    assert start_response.status_code == 200, start_response.text
    visit_id = start_response.json()["visit_id"]

    complete_response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/complete",
        headers=cover_headers,
    )
    assert complete_response.status_code == 200, complete_response.text

    visit_row = _visit_attribution(db_session, visit_id)
    assert visit_row.status == "completed"
    assert visit_row.doctor_id == owner_doctor.id
    assert visit_row.completed_by_user_id == cover_user.id
    assert bool(visit_row.completed_as_covering) is True
    entry_row = _entry_attribution(db_session, entry.id)
    assert entry_row.status == "served"
    assert entry_row.served_by_user_id == cover_user.id


def test_owner_completion_records_performer_without_covering_flag(
    client, db_session
) -> None:
    owner_user, owner_doctor, owner_password = _make_doctor_user(
        db_session, label="owner_complete"
    )
    patient = _make_patient(db_session)
    queue = _make_queue(db_session, owner_doctor, queue_tag="general")
    entry = _make_entry(db_session, queue, patient)
    owner_headers = _headers(client, owner_user, owner_password)

    assert (
        client.post(
            f"/api/v1/doctor/queue/{entry.id}/call",
            headers=owner_headers,
        ).status_code
        == 200
    )
    start_response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/start-visit",
        headers=owner_headers,
    )
    assert start_response.status_code == 200, start_response.text
    visit_id = start_response.json()["visit_id"]

    complete_response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/complete",
        headers=owner_headers,
    )
    assert complete_response.status_code == 200, complete_response.text

    visit_row = _visit_attribution(db_session, visit_id)
    assert visit_row.status == "completed"
    assert visit_row.doctor_id == owner_doctor.id
    assert visit_row.completed_by_user_id == owner_user.id
    assert bool(visit_row.completed_as_covering) is False


def test_different_specialty_doctor_cannot_complete_queue_entry(
    client, db_session
) -> None:
    _owner_user, owner_doctor, _owner_password = _make_doctor_user(
        db_session, label="deny_owner"
    )
    foreign_user, _foreign_doctor, foreign_password = _make_doctor_user(
        db_session, label="deny_foreign", specialty="cardiology"
    )
    patient = _make_patient(db_session)
    queue = _make_queue(db_session, owner_doctor, queue_tag="general")
    visit = Visit(
        patient_id=patient.id,
        doctor_id=owner_doctor.id,
        visit_date=clinic_today(db_session),
        status="in_progress",
    )
    db_session.add(visit)
    db_session.flush()
    entry = _make_entry(
        db_session, queue, patient, status="in_progress", visit_id=visit.id
    )
    foreign_headers = _headers(client, foreign_user, foreign_password)

    response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/complete",
        headers=foreign_headers,
    )

    assert response.status_code == 403
    visit_row = _visit_attribution(db_session, visit.id)
    assert visit_row.status == "in_progress"
    assert visit_row.completed_by_user_id is None
    assert bool(visit_row.completed_as_covering) is False
    entry_row = _entry_attribution(db_session, entry.id)
    assert entry_row.status == "in_progress"
    assert entry_row.served_by_user_id is None


def test_inactive_same_specialty_doctor_cannot_complete_queue_entry(
    client, db_session
) -> None:
    _owner_user, owner_doctor, _owner_password = _make_doctor_user(
        db_session, label="inactive_owner"
    )
    inactive_user, _inactive_doctor, inactive_password = _make_doctor_user(
        db_session, label="inactive_actor", active=False
    )
    patient = _make_patient(db_session)
    queue = _make_queue(db_session, owner_doctor, queue_tag="general")
    visit = Visit(
        patient_id=patient.id,
        doctor_id=owner_doctor.id,
        visit_date=clinic_today(db_session),
        status="in_progress",
    )
    db_session.add(visit)
    db_session.flush()
    entry = _make_entry(
        db_session, queue, patient, status="in_progress", visit_id=visit.id
    )
    inactive_headers = _headers(client, inactive_user, inactive_password)

    response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/complete",
        headers=inactive_headers,
    )

    assert response.status_code == 403
    visit_row = _visit_attribution(db_session, visit.id)
    assert visit_row.status == "in_progress"
    assert visit_row.completed_by_user_id is None
    assert bool(visit_row.completed_as_covering) is False


def test_admin_completion_is_recorded_without_covering_flag(
    client, db_session, admin_user
) -> None:
    _owner_user, owner_doctor, _owner_password = _make_doctor_user(
        db_session, label="admin_owner"
    )
    patient = _make_patient(db_session)
    queue = _make_queue(db_session, owner_doctor, queue_tag="general")
    visit = Visit(
        patient_id=patient.id,
        doctor_id=owner_doctor.id,
        visit_date=clinic_today(db_session),
        status="in_progress",
    )
    db_session.add(visit)
    db_session.flush()
    entry = _make_entry(
        db_session, queue, patient, status="in_progress", visit_id=visit.id
    )

    response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/complete",
        headers=_admin_headers(client, admin_user),
    )

    assert response.status_code == 200, response.text
    visit_row = _visit_attribution(db_session, visit.id)
    assert visit_row.status == "completed"
    assert visit_row.completed_by_user_id == admin_user.id
    assert bool(visit_row.completed_as_covering) is False
    entry_row = _entry_attribution(db_session, entry.id)
    assert entry_row.status == "served"
    assert entry_row.served_by_user_id == admin_user.id


def test_covering_completion_still_requires_saved_emr(client, db_session) -> None:
    _owner_user, owner_doctor, _owner_password = _make_doctor_user(
        db_session, label="derma_owner", specialty="dermatology"
    )
    cover_user, _cover_doctor, cover_password = _make_doctor_user(
        db_session, label="derma_cover", specialty="Dermatology "
    )
    patient = _make_patient(db_session)
    queue = _make_queue(db_session, owner_doctor, queue_tag="dermatology")
    visit = Visit(
        patient_id=patient.id,
        doctor_id=owner_doctor.id,
        visit_date=clinic_today(db_session),
        status="in_progress",
    )
    db_session.add(visit)
    db_session.flush()
    entry = _make_entry(
        db_session, queue, patient, status="in_progress", visit_id=visit.id
    )
    cover_headers = _headers(client, cover_user, cover_password)

    missing_response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/complete",
        headers=cover_headers,
    )
    assert missing_response.status_code == 409
    visit_row = _visit_attribution(db_session, visit.id)
    assert visit_row.status == "in_progress"
    assert visit_row.completed_by_user_id is None

    db_session.add(
        EMRRecord(
            patient_id=patient.id,
            visit_id=visit.id,
            created_by=cover_user.id,
            status="in_progress",
            data={},
        )
    )
    db_session.commit()

    complete_response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/complete",
        headers=cover_headers,
    )
    assert complete_response.status_code == 200, complete_response.text
    visit_row = _visit_attribution(db_session, visit.id)
    assert visit_row.status == "completed"
    assert visit_row.doctor_id == owner_doctor.id
    assert visit_row.completed_by_user_id == cover_user.id
    assert bool(visit_row.completed_as_covering) is True


def test_legacy_visit_fallback_allows_covering_and_records_attribution(
    client, db_session
) -> None:
    owner_user, owner_doctor, owner_password = _make_doctor_user(
        db_session, label="legacy_visit_owner"
    )
    cover_user, _cover_doctor, cover_password = _make_doctor_user(
        db_session, label="legacy_visit_cover"
    )
    foreign_user, _foreign_doctor, foreign_password = _make_doctor_user(
        db_session, label="legacy_visit_foreign", specialty="cardiology"
    )
    patient = _make_patient(db_session)
    visit = Visit(
        id=991101,
        patient_id=patient.id,
        doctor_id=owner_doctor.id,
        visit_date=clinic_today(db_session),
        status="open",
    )
    db_session.add(visit)
    db_session.commit()

    foreign_response = client.post(
        f"/api/v1/doctor/queue/{visit.id}/complete",
        headers=_headers(client, foreign_user, foreign_password),
    )
    assert foreign_response.status_code == 403
    assert _visit_attribution(db_session, visit.id).status == "open"

    cover_response = client.post(
        f"/api/v1/doctor/queue/{visit.id}/complete",
        headers=_headers(client, cover_user, cover_password),
    )
    assert cover_response.status_code == 200, cover_response.text
    visit_row = _visit_attribution(db_session, visit.id)
    assert visit_row.status == "completed"
    assert visit_row.doctor_id == owner_doctor.id
    assert visit_row.completed_by_user_id == cover_user.id
    assert bool(visit_row.completed_as_covering) is True

    retry_response = client.post(
        f"/api/v1/doctor/queue/{visit.id}/complete",
        headers=_headers(client, owner_user, owner_password),
    )
    assert retry_response.status_code == 200, retry_response.text
    retried_row = _visit_attribution(db_session, visit.id)
    assert retried_row.status == "completed"
    assert retried_row.completed_by_user_id == cover_user.id
    assert bool(retried_row.completed_as_covering) is True


def test_legacy_appointment_fallback_allows_covering_and_records_attribution(
    client, db_session
) -> None:
    owner_user, owner_doctor, owner_password = _make_doctor_user(
        db_session, label="legacy_appt_owner"
    )
    cover_user, _cover_doctor, cover_password = _make_doctor_user(
        db_session, label="legacy_appt_cover"
    )
    foreign_user, _foreign_doctor, foreign_password = _make_doctor_user(
        db_session, label="legacy_appt_foreign", specialty="cardiology"
    )
    patient = _make_patient(db_session)
    appointment = Appointment(
        id=991202,
        patient_id=patient.id,
        doctor_id=owner_doctor.id,
        appointment_date=clinic_today(db_session),
        appointment_time="14:30",
        status="paid",
        visit_type="paid",
        payment_type="cash",
        services=["consultation"],
    )
    db_session.add(appointment)
    db_session.commit()

    foreign_response = client.post(
        f"/api/v1/doctor/queue/{appointment.id}/complete",
        headers=_headers(client, foreign_user, foreign_password),
    )
    assert foreign_response.status_code == 403
    assert _appointment_attribution(db_session, appointment.id).status == "paid"

    cover_response = client.post(
        f"/api/v1/doctor/queue/{appointment.id}/complete",
        headers=_headers(client, cover_user, cover_password),
    )
    assert cover_response.status_code == 200, cover_response.text
    appointment_row = _appointment_attribution(db_session, appointment.id)
    assert appointment_row.status == "completed"
    assert appointment_row.completed_by_user_id == cover_user.id
    assert bool(appointment_row.completed_as_covering) is True

    retry_response = client.post(
        f"/api/v1/doctor/queue/{appointment.id}/complete",
        headers=_headers(client, owner_user, owner_password),
    )
    assert retry_response.status_code == 200, retry_response.text
    retried_row = _appointment_attribution(db_session, appointment.id)
    assert retried_row.status == "completed"
    assert retried_row.completed_by_user_id == cover_user.id
    assert bool(retried_row.completed_as_covering) is True


def test_completion_attribution_columns_are_in_schema(db_session) -> None:
    inspector = inspect(db_session.get_bind())
    for table in ("visits", "appointments"):
        columns = {col["name"]: col for col in inspector.get_columns(table)}
        assert "completed_by_user_id" in columns
        assert "completed_as_covering" in columns
        assert columns["completed_by_user_id"]["nullable"] is True
        assert columns["completed_as_covering"]["nullable"] is False


def test_completion_actor_migration_roundtrip_sqlite() -> None:
    path = (
        Path(__file__).resolve().parents[2]
        / "alembic"
        / "versions"
        / "0173_visit_completion_actor.py"
    )
    spec = importlib.util.spec_from_file_location("m0173_completion_actor", path)
    assert spec is not None and spec.loader is not None
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE users (id INTEGER PRIMARY KEY)")
        connection.exec_driver_sql(
            "CREATE TABLE visits (id INTEGER PRIMARY KEY, status VARCHAR(32))"
        )
        connection.exec_driver_sql(
            "CREATE TABLE appointments (id INTEGER PRIMARY KEY, status VARCHAR(16))"
        )
        connection.exec_driver_sql("INSERT INTO users (id) VALUES (7)")
        connection.exec_driver_sql(
            "INSERT INTO visits (id, status) VALUES (1, 'completed')"
        )
        connection.exec_driver_sql(
            "INSERT INTO appointments (id, status) VALUES (1, 'completed')"
        )
        connection.exec_driver_sql(
            "CREATE TRIGGER trg_visits_guard AFTER UPDATE ON visits "
            "BEGIN SELECT 1; END"
        )
        migration.op = Operations(MigrationContext.configure(connection))
        migration.upgrade()
        for table in ("visits", "appointments"):
            columns = {
                row[1]
                for row in connection.exec_driver_sql(
                    f"PRAGMA table_info({table})"
                ).fetchall()
            }
            assert {
                "completed_by_user_id",
                "completed_as_covering",
            } <= columns
            fk_targets = {
                row[2]
                for row in connection.exec_driver_sql(
                    f"PRAGMA foreign_key_list({table})"
                ).fetchall()
            }
            assert "users" in fk_targets
            row = connection.exec_driver_sql(
                f"SELECT completed_by_user_id, completed_as_covering "
                f"FROM {table} WHERE id = 1"
            ).one()
            assert row == (None, 0)
        trigger_names = {
            row[0]
            for row in connection.exec_driver_sql(
                "SELECT name FROM sqlite_master WHERE type = 'trigger'"
            ).fetchall()
        }
        assert "trg_visits_guard" in trigger_names
        migration.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        for table in ("visits", "appointments"):
            columns = {
                row[1]
                for row in connection.exec_driver_sql(
                    f"PRAGMA table_info({table})"
                ).fetchall()
            }
            assert "completed_by_user_id" not in columns
            assert "completed_as_covering" not in columns
        trigger_names = {
            row[0]
            for row in connection.exec_driver_sql(
                "SELECT name FROM sqlite_master WHERE type = 'trigger'"
            ).fetchall()
        }
        assert "trg_visits_guard" in trigger_names
        assert (
            connection.exec_driver_sql("SELECT COUNT(*) FROM visits").scalar_one() == 1
        )

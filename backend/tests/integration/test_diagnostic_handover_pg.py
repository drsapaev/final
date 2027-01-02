"""Shared imaging station on a fresh disposable PostgreSQL schema."""

from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from time import monotonic, sleep
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.service import Service
from app.models.service_execution import ServiceExecution
from app.models.user import User
from app.models.visit import Visit, VisitService
from app.schemas.diagnostic_study import Assignment
from app.services.diagnostic_study import DiagnosticStation, assign
from app.services.medical_specialty_seed import seed_medical_specialties
from app.services.nurse_serving_api_service import (
    NurseServingApiDomainError,
    NurseServingApiService,
)
from app.services.nurse_workplace_api_service import NurseWorkplaceApiService
from tests.integration.test_nurse_serving_endpoints import (
    _assignment,
    _entry,
    _patient,
    _queue,
    _resource,
    _user,
)
from tests.integration.test_nurse_serving_pg_concurrency import (
    _barrier_run,
    n23_pg_engine,  # noqa: F401
)


def _room(engine, tag):
    prefix = "SYNTHETIC-" + tag
    with Session(engine, autoflush=False) as db:
        seed_medical_specialties(db.connection())
        admin = _user(db, prefix + "-admin", "Admin")
        medic = _user(db, prefix + "-physician", "Doctor")
        nurse = _user(db, prefix + "-nurse", "Nurse")
        doctor = Doctor(user_id=medic.id, specialty="cardiology", active=True)
        service = Service(
            name=prefix, queue_tag=tag, active=True, requires_doctor=False
        )
        db.add_all([doctor, service])
        room = _resource(db, prefix)
        room.queue_tag = tag
        shift = _assignment(db, nurse, room)
        assign(
            db,
            admin,
            Assignment(doctor_id=doctor.id, queue_resource_id=room.id, active=True),
        )
        queue = _queue(db, room)
        patient = _patient(db, prefix)
        entry = _entry(db, queue, 1, patient)
        visit = Visit(
            patient_id=patient.id, visit_date=queue.day, status="open", department=tag
        )
        db.add(visit)
        db.flush()
        entry.visit_id = visit.id
        line = VisitService(
            visit_id=visit.id, service_id=service.id, name=prefix, qty=1, price=100
        )
        db.add(line)
        db.commit()
        return SimpleNamespace(
            room=room.id,
            queue=queue.id,
            entry=entry.id,
            line=line.id,
            medic=medic.id,
            nurse=nurse.id,
            shift=shift.id,
            admin=admin.id,
            doctor=doctor.id,
        )


def _revoke_nurse(db, world):
    NurseWorkplaceApiService(db).deactivate_assignment(
        world.shift, acting_admin_id=world.admin
    )


def test_one_ticket_claimed_once_across_two_professions(n23_pg_engine):
    engine = n23_pg_engine
    w = _room(engine, "ultrasound")

    def call(cls, actor):
        with Session(engine) as db:
            return cls(db).call_next(actor, w.room)

    outcomes = _barrier_run(
        lambda: call(DiagnosticStation, w.medic),
        lambda: call(NurseServingApiService, w.nurse),
    )
    (won,) = [v for kind, v in outcomes.values() if kind == "ok"]
    (lost,) = [v for kind, v in outcomes.values() if kind == "err"]
    assert isinstance(lost, NurseServingApiDomainError) and lost.status_code == 404
    assert won["entry"]["id"] == w.entry and not won["idempotent"]
    doctor_won = outcomes["a"][0] == "ok"
    actor = w.medic if doctor_won else w.nurse
    assert call(DiagnosticStation if doctor_won else NurseServingApiService, actor)[
        "idempotent"
    ]
    with Session(engine) as db:
        row = db.get(OnlineQueueEntry, w.entry)
        assert row.status == "called" and row.called_by_user_id == actor


@pytest.mark.parametrize("doctor_first", [False, True])
def test_shift_handover_keeps_starter_and_actual_performer(n23_pg_engine, doctor_first):
    engine = n23_pg_engine
    w = _room(engine, "xray" if doctor_first else "uzi")
    starter, relief = (w.medic, w.nurse) if doctor_first else (w.nurse, w.medic)
    first, second = (
        (DiagnosticStation, NurseServingApiService)
        if doctor_first
        else (NurseServingApiService, DiagnosticStation)
    )
    with Session(engine) as db:
        station = first(db)
        station.call_next(starter, w.room)
        station.start_entry(starter, w.room, w.entry)
        result = station.create_execution(
            starter, w.room, queue_entry_id=w.entry, visit_service_id=w.line
        )
        eid = result["id"]
    with Session(engine) as db:
        [active] = second(db).get_station_state(relief, w.room)["active"]
        assert not active["actionable_by_current_user"]
    with Session(engine) as db:
        if doctor_first:
            assign(
                db,
                db.get(User, w.admin),
                Assignment(doctor_id=w.doctor, queue_resource_id=w.room, active=False),
            )
        else:
            _revoke_nurse(db, w)
    with Session(engine) as db:
        with pytest.raises((NurseServingApiDomainError, HTTPException)) as exc:
            first(db).call_next(starter, w.room)
        assert exc.value.status_code == 403
    with Session(engine) as db:
        station = second(db)
        [active] = station.get_station_state(relief, w.room)["active"]
        assert active["actionable_by_current_user"] and not active["is_my_claim"]
        assert active["services"][0]["in_progress_execution_id"] == eid
        station.complete_execution(relief, eid)
    with Session(engine) as db:
        row = db.get(OnlineQueueEntry, w.entry)
        attempt = db.query(ServiceExecution).filter_by(visit_service_id=w.line).one()
        assert row.status == "served" and row.called_by_user_id == starter
        assert row.served_by_user_id == attempt.performed_by_user_id == relief
        assert attempt.status == "completed" and attempt.started_by_user_id == starter


def test_doctor_can_mark_absent_only_after_nurse_loses_assignment(n23_pg_engine):
    w = _room(n23_pg_engine, "usg")
    with Session(n23_pg_engine) as db:
        NurseServingApiService(db).call_next(w.nurse, w.room)
    with Session(n23_pg_engine) as db, pytest.raises(HTTPException) as exc:
        DiagnosticStation(db).mark_called_absent(
            db.get(User, w.medic), w.room, w.entry, {}
        )
    assert exc.value.status_code == 409
    with Session(n23_pg_engine) as db:
        _revoke_nurse(db, w)
    with Session(n23_pg_engine) as db:
        DiagnosticStation(db).mark_called_absent(
            db.get(User, w.medic), w.room, w.entry, {}
        )
        assert db.get(OnlineQueueEntry, w.entry).status == "no_show"


def test_assignment_cannot_be_revoked_between_check_and_claim(n23_pg_engine):
    engine = n23_pg_engine
    w = _room(engine, "x_ray")
    worker_pid = Queue()

    def claim():
        with Session(engine) as db:
            worker_pid.put(db.scalar(text("SELECT pg_backend_pid()")))
            return NurseServingApiService(db).call_next(w.nurse, w.room)

    # Pin the queue until the worker has checked its assignment and reached
    # the queue lock. Revocation must serialize behind that in-flight claim.
    with ThreadPoolExecutor(max_workers=1) as pool, Session(engine) as blocker:
        blocker.get(DailyQueue, w.queue, with_for_update=True)
        claimed = pool.submit(claim)
        pid = worker_pid.get(timeout=5)
        deadline = monotonic() + 8
        while not blocker.scalar(
            text("SELECT pg_backend_pid()=ANY(pg_blocking_pids(:pid))"), {"pid": pid}
        ):
            assert monotonic() < deadline, "claim did not reach the queue lock"
            sleep(0.02)
        with Session(engine) as admin, pytest.raises(DBAPIError) as locked:
            admin.execute(text("SET LOCAL lock_timeout = '200ms'"))
            _revoke_nurse(admin, w)
        original = locked.value.orig
        assert (
            getattr(original, "sqlstate", None) or getattr(original, "pgcode", None)
        ) == "55P03"
        blocker.rollback()
        assert claimed.result(timeout=8)["entry"]["id"] == w.entry
    with Session(engine) as db:
        _revoke_nurse(db, w)
        [active] = DiagnosticStation(db).get_station_state(w.medic, w.room)["active"]
        assert active["actionable_by_current_user"]

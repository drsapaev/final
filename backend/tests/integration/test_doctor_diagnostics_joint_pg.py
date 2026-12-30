"""Real row-lock proof for the paired visit and diagnostic queue commands.

Opt in with KOSMED_JOINT_PG_URL pointing to a newly provisioned, disposable
loopback database named clinic_test_joint_<hex> already migrated to 0178.
Never falls back to DATABASE_URL or a configured clinic server. The caller
owns provisioning and deletion; this module touches only synthetic rows.
Uses actual HTTP routes, with synthetic authenticated identity substituted
at the test dependency boundary. Ordinary authentication is tested separately.
"""

import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, time
from threading import Event
from time import monotonic, sleep
from uuid import uuid4

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, get_db
from app.api.v1.endpoints.doctor_integration import _queue_ops
from app.api.v1.endpoints.qr_queue import _entries
from app.crud.clinic import clinic_today
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.user import User
from app.models.visit import Visit
from tests._pg_admin_guard import is_local_admin_dsn

pytestmark = pytest.mark.integration


@pytest.fixture(scope="module")
def joint_engine():
    dsn = os.getenv("KOSMED_JOINT_PG_URL", "").strip()
    if not dsn:
        pytest.skip("requires a separately provisioned joint PostgreSQL test database")
    url = make_url(dsn)
    assert url.get_backend_name() == "postgresql" and is_local_admin_dsn(dsn)
    assert url.host in {"127.0.0.1", "localhost", "::1"}
    assert not url.query and url.port not in {None, 5432, 25432}
    assert re.fullmatch(r"clinic_test_joint_[0-9a-f]{12}", url.database or "")
    engine = create_engine(
        url,
        pool_pre_ping=True,
        connect_args={
            "options": "-cstatement_timeout=18000 -clock_timeout=15000",
        },
    )
    try:
        with engine.connect() as conn:
            assert (
                conn.execute(text("SELECT current_database()")).scalar_one()
                == url.database
            )
            assert conn.execute(
                text("SELECT version_num FROM alembic_version")
            ).scalars().all() == ["0178_visit_start_patient"]
            for table in ("patients", "visits", "appointments"):
                assert (
                    conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one()
                    == 0
                )
        yield engine
    finally:
        engine.dispose()


class Race:
    def __init__(self):
        self.first_locked = Event()
        self.second_attempted = Event()
        self.release_first = Event()
        self.pids = {}

    @staticmethod
    def _is_entry_lock(context):
        statement = getattr(getattr(context, "compiled", None), "statement", None)
        lock = getattr(statement, "_for_update_arg", None)
        return lock is not None and any(
            getattr(table, "name", None) == OnlineQueueEntry.__tablename__
            for table in lock.of or ()
        )

    def before(self, conn, _cursor, _statement, _params, context, _many):
        if conn.info.get("joint_phase") == "second" and self._is_entry_lock(context):
            self.second_attempted.set()

    def after(self, conn, _cursor, _statement, _params, context, _many):
        if (
            conn.info.get("joint_phase") == "first"
            and self._is_entry_lock(context)
            and not self.first_locked.is_set()
        ):
            self.first_locked.set()
            assert self.release_first.wait(
                15
            ), "test coordinator failed to release the lock"

    @staticmethod
    def clear_phase(_dbapi, record):
        record.info.pop("joint_phase", None)

    def prove_blocked(self, engine):
        assert self.second_attempted.wait(
            5
        ), "second request did not attempt the queue lock"
        assert self.pids["first"] != self.pids["second"]
        deadline = monotonic() + 5
        with engine.connect() as observer:
            while monotonic() < deadline:
                blockers = observer.execute(
                    text("SELECT pg_blocking_pids(:pid)"), {"pid": self.pids["second"]}
                ).scalar_one()
                if self.pids["first"] in blockers:
                    return
                sleep(0.025)
        pytest.fail(
            "PostgreSQL did not observe the second request waiting on the first"
        )


def seed(engine, has_pair):
    suffix = uuid4().hex[:8]
    with Session(engine) as db:
        user = User(
            username=f"joint_{suffix}",
            email=f"joint_{suffix}@example.com",
            full_name="SYNTHETIC Doctor",
            hashed_password="!disabled:test",
            role="Doctor",
            is_active=True,
            is_superuser=False,
        )
        patient = Patient(
            last_name="SYNTHETIC",
            first_name=suffix,
            phone=f"+99800{int(suffix, 16) % 10000000:07d}",
            is_deleted=False,
        )
        db.add_all([user, patient])
        db.flush()
        doctor = Doctor(user_id=user.id, active=True, specialty="general")
        db.add(doctor)
        db.flush()
        day = clinic_today(db)
        queue = DailyQueue(
            day=day, specialist_id=doctor.id, queue_tag="general", active=True
        )
        visit = Visit(
            patient_id=patient.id,
            doctor_id=doctor.id,
            visit_date=day,
            visit_time="09:15",
            department="general",
            status="open",
            notes="SYNTHETIC",
        )
        db.add_all([queue, visit])
        db.flush()
        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=1,
            status="called",
            source="desk",
            patient_id=patient.id,
            visit_id=visit.id,
            patient_name="SYNTHETIC",
        )

        def booking(slot):
            return Appointment(
                patient_id=patient.id,
                doctor_id=doctor.id,
                appointment_date=day,
                appointment_time=slot,
                status="paid",
                visit_type="paid",
                payment_type="cash",
                services=["consultation"],
            )

        adjacent = booking("13:00")
        original = booking("09:15") if has_pair else None
        db.add_all([entry, adjacent])
        if original is not None:
            db.add(original)
        db.flush()
        ids = (
            user.id,
            patient.id,
            visit.id,
            entry.id,
            adjacent.id,
            original.id if original is not None else None,
            day,
        )
        db.commit()
        return ids


@pytest.mark.parametrize("has_pair", [True, False], ids=["paired", "checked-no-pair"])
@pytest.mark.parametrize(
    "actions",
    [
        ("pause", "complete"),
        ("complete", "pause"),
        ("resume", "complete"),
        ("complete", "resume"),
        ("resume", "resume"),
    ],
)
def test_joint_postgresql_row_lock(joint_engine, monkeypatch, has_pair, actions):
    engine = joint_engine
    user_id, patient_id, visit_id, entry_id, adjacent_id, pair_id, day = seed(
        engine, has_pair
    )
    race = Race()
    monkeypatch.setattr(
        _queue_ops, "_clinic_now", lambda _db: datetime.combine(day, time(13))
    )
    application = FastAPI()
    application.include_router(_queue_ops.router, prefix="/api/v1")
    application.include_router(_entries.router, prefix="/api/v1/queue")

    def session_dependency(request: Request):
        phase = request.headers.get("X-Synthetic-Race-Phase", "serial")
        with Session(engine, autoflush=False) as db:
            conn = db.connection()
            race.pids[phase] = conn.execute(
                text("SELECT pg_backend_pid()")
            ).scalar_one()
            conn.info["joint_phase"] = phase
            try:
                yield db
            finally:
                db.rollback()
                # Pool checkin clears phase even if the handler committed.

    def user_dependency(db: Session = Depends(get_db)):
        return db.get(User, user_id)

    application.dependency_overrides[get_db] = session_dependency
    application.dependency_overrides[get_current_user] = user_dependency
    base = f"/api/v1/doctor/queue/{entry_id}"
    urls = {
        "pause": f"/api/v1/queue/entry/{entry_id}/diagnostics",
        "resume": f"{base}/start-visit",
        "complete": f"{base}/complete",
    }

    def post(action, phase="serial"):
        with TestClient(application) as client:
            return client.post(urls[action], headers={"X-Synthetic-Race-Phase": phase})

    event.listen(engine, "checkin", race.clear_phase)
    event.listen(engine, "before_cursor_execute", race.before)
    event.listen(engine, "after_cursor_execute", race.after)
    try:
        started = post("resume")
        assert started.status_code == 200, started.text
        assert started.json()["visit_id"] == visit_id
        with Session(engine) as db:
            visit = db.get(Visit, visit_id)
            assert (
                visit.started_appointment_checked is True
                and visit.started_appointment_id == pair_id
            )
            stamped_note = visit.notes
        if "resume" in actions:
            paused = post("pause")
            assert paused.status_code == 200, paused.text
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(post, actions[0], "first")
            try:
                assert race.first_locked.wait(
                    10
                ), "first request never took the queue row lock"
                second = pool.submit(post, actions[1], "second")
                race.prove_blocked(engine)
            finally:
                race.release_first.set()
            a = first.result(timeout=20)
            b = second.result(timeout=20)
        assert a.status_code == 200, a.text
        if actions[1] == "complete":
            assert b.status_code == 200, b.text
        else:
            assert b.status_code in {400, 409}, b.text
        if actions == ("resume", "resume"):
            with Session(engine) as db:
                assert db.get(OnlineQueueEntry, entry_id).status == "in_progress"
            finished = post("complete")
            assert finished.status_code == 200, finished.text
        with Session(engine) as db:
            entry, visit = db.get(OnlineQueueEntry, entry_id), db.get(Visit, visit_id)
            assert entry.status == "served" and entry.visit_id == visit_id
            assert visit.status == "completed" and visit.patient_id == patient_id
            assert (
                visit.started_appointment_checked is True
                and visit.started_appointment_id == pair_id
            )
            assert visit.visit_time == "13:00" and visit.notes == stamped_note
            assert db.query(Visit).filter_by(patient_id=patient_id).count() == 1
            assert db.get(Appointment, adjacent_id).status == "paid"
            if pair_id is not None:
                assert db.get(Appointment, pair_id).status == "completed"
    finally:
        race.release_first.set()
        event.remove(engine, "checkin", race.clear_phase)
        event.remove(engine, "before_cursor_execute", race.before)
        event.remove(engine, "after_cursor_execute", race.after)

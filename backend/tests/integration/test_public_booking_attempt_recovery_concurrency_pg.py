"""PostgreSQL concurrency regression for public booking attempt recovery."""

from __future__ import annotations

import json
import os
import re
import secrets
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from redis import Redis
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.appointment import Appointment
from app.models.clinic import ClinicSettings
from app.models.patient import Patient
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.public_booking_attempt_recovery import PublicBookingAttemptRecovery
from app.models.public_booking_request import PublicBookingRequest
from app.schemas.public_booking_attempt_recovery import (
    PublicBookingAttemptOperation,
    PublicBookingAttemptRecoveryCreate,
)
from app.services.public_booking_attempt_recovery_service import (
    PublicBookingAttemptRecoveryError,
    PublicBookingAttemptRecoveryService,
)
from tests.integration.test_public_booking_request_concurrency_pg import (  # noqa: F401
    _seed_mixed_booking_posts,
    booking_app_pg_engines,
)

pytestmark = pytest.mark.integration


def _grant_recovery_access(owner, runtime):
    quote = owner.dialect.identifier_preparer.quote_identifier
    schema = quote(owner.dialect.default_schema_name)
    role = quote(runtime.url.username)
    table = f"{schema}.public_booking_attempt_recoveries"
    with owner.begin() as db:
        # The reused fixture builds tables from ORM metadata in an isolated
        # schema. Mirror RLS from revision 0169 and grant only recovery DML.
        db.exec_driver_sql(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        db.exec_driver_sql(f"GRANT SELECT, INSERT, DELETE ON {table} TO {role}")
        db.exec_driver_sql(
            f"CREATE POLICY synthetic_recovery_runtime ON {table} "
            f"TO {role} USING (true) WITH CHECK (true)"
        )


@pytest.mark.parametrize(
    ("same_key", "same_body", "expected_conflict"),
    [
        (True, True, None),
        (True, False, "booking_attempt_recovery_conflict"),
        (False, True, "booking_attempt_recovery_pending"),
    ],
)
def test_public_booking_recovery_serializes_without_patient_update(
    booking_app_pg_engines, same_key, same_body, expected_conflict
):
    """Two trusted-runtime transactions share one recovery attempt, not patient UPDATE."""
    owner, runtime = booking_app_pg_engines
    _grant_recovery_access(owner, runtime)
    with Session(owner, expire_on_commit=False) as db:
        patient = Patient(first_name="Synthetic", last_name="Recovery lock")
        db.add(patient)
        db.commit()
        patient_id = patient.id

    def payload(key: str, hour: str) -> PublicBookingAttemptRecoveryCreate:
        return PublicBookingAttemptRecoveryCreate(
            operation=PublicBookingAttemptOperation.CREATE_REQUEST,
            idempotency_key=key,
            request_body=json.dumps(
                {
                    "service_slug": "synthetic-booking-service",
                    "doctor_slug": "synthetic-booking-doctor",
                    "appointment_date": "2099-01-15",
                    "appointment_time": hour,
                    "expected_settings_version": 1,
                }
            ),
        )

    first = payload("synthetic-recovery-key-a", "09:00")
    second = payload(
        first.idempotency_key if same_key else "synthetic-recovery-key-b",
        "09:00" if same_body else "09:20",
    )
    start = threading.Barrier(2)

    def recover(candidate: PublicBookingAttemptRecoveryCreate):
        with Session(runtime) as db:
            assert (
                db.scalar(
                    text(
                        "SELECT has_any_column_privilege(CURRENT_USER, "
                        "'patients', 'UPDATE')"
                    )
                )
                is False
            )
            start.wait(timeout=10)
            try:
                row = PublicBookingAttemptRecoveryService(db).create_for_patient(
                    patient_id=patient_id, payload=candidate
                )
                return row.id, None
            except PublicBookingAttemptRecoveryError as exc:
                assert exc.status_code == 409
                return None, exc.code

    with ThreadPoolExecutor(max_workers=2) as executor:
        workers = [executor.submit(recover, item) for item in (first, second)]
        results = [worker.result(timeout=15) for worker in workers]

    with Session(owner) as db:
        rows = (
            db.query(PublicBookingAttemptRecovery)
            .filter_by(patient_id=patient_id)
            .all()
        )
        assert len(rows) == 1
        retained = rows[0]
        allowed_bodies = {first.request_body.encode(), second.request_body.encode()}
        assert retained.request_body in allowed_bodies
        if expected_conflict is None:
            assert results == [(retained.id, None), (retained.id, None)]
        else:
            assert (retained.id, None) in results
            assert (None, expected_conflict) in results
        expired_id = retained.id
        retained.created_at -= timedelta(minutes=20)
        retained.expires_at -= timedelta(minutes=20)
        db.commit()

    with Session(runtime) as db:
        new = PublicBookingAttemptRecoveryService(db).create_for_patient(
            patient_id=patient_id, payload=payload("synthetic-recovery-fresh", "09:40")
        )
        assert new.id != expired_id
        replacement_id = new.id
    with Session(owner) as db:
        rows = (
            db.query(PublicBookingAttemptRecovery)
            .filter_by(patient_id=patient_id)
            .all()
        )
        assert [row.id for row in rows] == [replacement_id]


@pytest.fixture
def replay_redis():
    """Use a separate Redis DB in Unified CI or a dedicated local test server."""
    port = os.getenv("BOOKING_TEST_REDIS_PORT")
    if (
        os.getenv("GITHUB_ACTIONS") == "true"
        and os.getenv("ARQ_REDIS_URL") == "redis://localhost:6379/0"
    ):
        port = "6379"
    elif not port:
        pytest.skip("Provide BOOKING_TEST_REDIS_PORT on a disposable loopback Redis")
    elif not port.isdecimal() or not 1024 < int(port) <= 65535 or int(port) == 6379:
        pytest.fail("Expected a dedicated non-default test Redis port")

    key = "synthetic-booking-" + uuid4().hex
    url = f"redis://127.0.0.1:{int(port)}/14"
    with Redis.from_url(url, socket_timeout=5) as server:
        assert server.ping()
        try:
            yield server, url, key
        finally:
            # Never flush a shared service or remove another test's keys.
            owned = list(server.scan_iter(match=f"idem:*:{key}:*"))
            if owned:
                server.delete(*owned)


def _run_replay_worker(env, attempt, phase):
    backend = Path(__file__).resolve().parents[2]
    if (backend / ".env").exists() or (backend.parent / ".env").exists():
        pytest.fail("Run booking replay in a clean checkout without dotenv files")
    result = subprocess.run(
        [sys.executable, "-B", "-m", "tests.integration._booking_replay_worker", phase],
        cwd=backend,
        env=env,
        input=json.dumps(attempt).encode(),
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=150,
        check=False,
    )
    # Only a status marker or the response fingerprint may leave the worker.
    marker = result.stdout.strip()
    if result.returncode or not re.fullmatch(rb"[0-9a-f]{64}", marker):
        stage = f"worker exit {result.returncode}"
        if re.fullmatch(rb"[a-z_]+: [0-9]{3}|[A-Za-z]+ at worker line [0-9]+", marker):
            stage = marker.decode()
        pytest.fail(f"Booking {phase} failed at {stage}", pytrace=False)
    return marker


@pytest.mark.redis
@pytest.mark.parametrize(
    "direct", [False, True], ids=["registrar_request", "confirmed_appointment"]
)
def test_saved_booking_replays_in_fresh_api_process(
    replay_redis, booking_app_pg_engines, monkeypatch, direct
):
    """An interrupted client must recover the first write across API workers."""
    owner, runtime = booking_app_pg_engines
    server, redis_url, key = replay_redis
    _grant_recovery_access(owner, runtime)
    secret = secrets.token_hex(32)
    monkeypatch.setattr(settings, "SECRET_KEY", secret)
    _, posts = _seed_mixed_booking_posts(
        owner, duration_minutes=20, separate_patients=False
    )
    booking = posts["public"]
    if not direct:
        with Session(owner) as db:
            config = (
                db.query(ClinicSettings).filter_by(key="public_booking_settings").one()
            )
            config.value = {**config.value, "mode": "registrar_request"}
            db.commit()

    # The parent is a pytest process with a setup login. Pass neither TESTING
    # nor the setup URL to the staging app, even during import and startup.
    url = runtime.url.update_query_dict(
        {"options": f"-csearch_path={settings.TRUSTED_DB_SCHEMA} -clock_timeout=5000"}
    )
    env = {
        name: os.environ[name]
        for name in ("SYSTEMROOT", "WINDIR", "PATH", "TMP", "TEMP")
        if name in os.environ
    }
    env.update(
        ENV="staging",
        DATABASE_URL=url.render_as_string(hide_password=False),
        SECRET_KEY=secret,
        AUTH_SECRET=secret,
        TRUSTED_DB_SCHEMA=settings.TRUSTED_DB_SCHEMA,
        TRUSTED_DB_SCHEMA_OWNER=settings.TRUSTED_DB_SCHEMA_OWNER,
        TRUSTED_DB_RUNTIME_ROLE=settings.TRUSTED_DB_RUNTIME_ROLE,
        TRUSTED_AUTH_TABLE_OWNER=settings.TRUSTED_AUTH_TABLE_OWNER,
        TRUSTED_AUTH_USERS_OWNER=settings.TRUSTED_AUTH_USERS_OWNER,
        IDEMPOTENCY_REDIS_URL=redis_url,
        ARQ_REDIS_URL="",
        WS_REDIS_URL="",
        AUTO_BACKUP_ENABLED="false",
        ENABLE_FALLBACK_AUTH="false",
        DB_STATEMENT_TIMEOUT_MS="0",
        PYTHONUTF8="1",
    )
    attempt = {
        "token": booking.token,
        "operation": "confirmed_appointment" if direct else "create_request",
        "request_body": json.dumps(booking.payload, separators=(",", ":")),
        "idempotency_key": key,
    }
    first = _run_replay_worker(env, attempt, "send")
    assert any(server.scan_iter(match=f"idem:*:{key}:resp"))
    with Session(owner) as db:
        assert (
            db.query(PublicBookingAttemptRecovery)
            .filter_by(patient_id=booking.patient_id)
            .count()
            == 1
        )

    assert _run_replay_worker(env, attempt, "replay") == first
    with Session(owner) as db:
        assert db.query(PublicBookingAttemptRecovery).count() == 0
        assert db.query(Appointment).filter_by(
            patient_id=booking.patient_id
        ).count() == int(direct)
        assert db.query(PublicBookingRequest).filter_by(
            patient_id=booking.patient_id
        ).count() == int(not direct)
        audit = (
            db.query(PatientAccessAuditLog)
            .filter_by(subject_patient_id=booking.patient_id)
            .all()
        )
        assert sum((row.extra_data or {}).get("replayed") is True for row in audit) == 1

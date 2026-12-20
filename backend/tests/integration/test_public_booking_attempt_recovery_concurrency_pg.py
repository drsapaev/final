"""PostgreSQL concurrency regression for public booking attempt recovery."""

from __future__ import annotations

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.models.patient import Patient
from app.models.public_booking_attempt_recovery import PublicBookingAttemptRecovery
from app.schemas.public_booking_attempt_recovery import (
    PublicBookingAttemptOperation,
    PublicBookingAttemptRecoveryCreate,
)
from app.services.public_booking_attempt_recovery_service import (
    PublicBookingAttemptRecoveryError,
    PublicBookingAttemptRecoveryService,
)
from tests.integration.test_public_booking_request_concurrency_pg import (  # noqa: F401
    booking_app_pg_engines,
)

pytestmark = pytest.mark.integration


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
    quote = owner.dialect.identifier_preparer.quote_identifier
    schema = quote(owner.dialect.default_schema_name)
    role = quote(runtime.url.username)
    table = f"{schema}.public_booking_attempt_recoveries"
    with Session(owner, expire_on_commit=False) as db:
        patient = Patient(first_name="Synthetic", last_name="Recovery lock")
        db.add(patient)
        db.commit()
        patient_id = patient.id
    with owner.begin() as db:
        # The reused fixture builds tables from ORM metadata in an isolated
        # schema. Mirror RLS from revision 0169 and grant only recovery DML.
        db.exec_driver_sql(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        db.exec_driver_sql(f"GRANT SELECT, INSERT, DELETE ON {table} TO {role}")
        db.exec_driver_sql(
            f"CREATE POLICY synthetic_recovery_runtime ON {table} "
            f"TO {role} USING (true) WITH CHECK (true)"
        )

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

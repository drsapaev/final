"""Short-lived, patient-bound booking attempt recovery invariants."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from app.schemas.public_booking_attempt_recovery import (
    PublicBookingAttemptOperation,
    PublicBookingAttemptRecoveryCreate,
)
from app.services.public_booking_attempt_recovery_service import (
    PublicBookingAttemptRecoveryError,
    PublicBookingAttemptRecoveryService,
)

BOOKING_BODY = (
    '{"service_slug":"cardiology","doctor_slug":"doctor-one",'
    '"appointment_date":"2030-04-05","appointment_time":"09:00",'
    '"expected_settings_version":3}'
)


def _payload(key: str = "booking-attempt-key") -> PublicBookingAttemptRecoveryCreate:
    return PublicBookingAttemptRecoveryCreate(
        operation=PublicBookingAttemptOperation.CREATE_REQUEST,
        idempotency_key=key,
        request_body=BOOKING_BODY,
    )


def test_exact_attempt_is_patient_scoped_and_idempotently_recreated(
    db_session, test_patient
):
    service = PublicBookingAttemptRecoveryService(db_session)

    first = service.create_for_patient(patient_id=test_patient.id, payload=_payload())
    repeated = service.create_for_patient(
        patient_id=test_patient.id, payload=_payload()
    )

    assert repeated.id == first.id
    assert repeated.request_body == BOOKING_BODY.encode("utf-8")
    assert repeated.request_body_sha256
    assert repeated.expires_at - repeated.created_at == timedelta(minutes=15)

    with pytest.raises(PublicBookingAttemptRecoveryError) as exc_info:
        service.create_for_patient(
            patient_id=test_patient.id, payload=_payload("different-key")
        )
    assert exc_info.value.status_code == 409
    assert exc_info.value.code == "booking_attempt_recovery_pending"


def test_expired_attempt_is_deleted_before_a_new_attempt_is_created(
    db_session, test_patient
):
    service = PublicBookingAttemptRecoveryService(db_session)
    expired = service.create_for_patient(patient_id=test_patient.id, payload=_payload())
    expired_id = expired.id
    now = datetime.now(UTC)
    expired.created_at = now - timedelta(minutes=16)
    expired.expires_at = now - timedelta(seconds=1)
    db_session.commit()

    assert service.get_current_for_patient(patient_id=test_patient.id) is None
    replacement = service.create_for_patient(
        patient_id=test_patient.id, payload=_payload("replacement-key")
    )
    assert replacement.id != expired_id


def test_request_body_schema_binds_operation_and_exact_json():
    payload = _payload()
    assert payload.request_body == BOOKING_BODY
    with pytest.raises(ValueError, match="request_id"):
        PublicBookingAttemptRecoveryCreate(
            operation=PublicBookingAttemptOperation.RESUBMIT_REQUEST,
            idempotency_key="resubmit-key",
            request_body=BOOKING_BODY,
        )


def test_recovery_body_schema_accepts_confirmed_and_resubmit_operations():
    confirmed = PublicBookingAttemptRecoveryCreate(
        operation=PublicBookingAttemptOperation.CONFIRMED_APPOINTMENT,
        idempotency_key="confirmed-key",
        request_body=BOOKING_BODY,
    )
    resubmit_body = (
        '{"expected_version":2,"appointment_date":"2030-04-05",'
        '"appointment_time":"09:20","expected_settings_version":3}'
    )
    request_id = uuid4()
    resubmit = PublicBookingAttemptRecoveryCreate(
        operation=PublicBookingAttemptOperation.RESUBMIT_REQUEST,
        request_id=request_id,
        idempotency_key="resubmit-key",
        request_body=resubmit_body,
    )

    assert confirmed.request_body == BOOKING_BODY
    assert resubmit.request_body == resubmit_body
    assert resubmit.request_id == request_id


def test_recovery_migration_is_the_single_short_revision_after_0168():
    backend_dir = Path(__file__).resolve().parents[2]
    config = Config(str(backend_dir / "alembic.ini"))
    script = ScriptDirectory.from_config(config)

    revision = script.get_revision("0169_booking_attempt_recovery")
    assert revision is not None
    assert revision.down_revision == "0168_telegram_mini_app_sessions"
    assert len(revision.revision) <= 32
    assert len(script.get_heads()) == 1


@pytest.mark.asyncio
async def test_recovery_retention_is_registered_as_worker_function_and_cron(
    monkeypatch,
):
    from app.db import session
    from app.services import public_booking_attempt_recovery_service as recovery_module
    from app.tasks import worker

    session_factory = MagicMock()
    db = session_factory.return_value.__enter__.return_value
    service = MagicMock()
    service.return_value.delete_expired.return_value = 4
    monkeypatch.setattr(session, "SessionLocal", session_factory)
    monkeypatch.setattr(recovery_module, "PublicBookingAttemptRecoveryService", service)

    assert (await worker.run_public_booking_attempt_recovery_retention({})) == 4
    service.assert_called_once_with(db)
    service.return_value.delete_expired.assert_called_once_with()
    assert (
        worker.run_public_booking_attempt_recovery_retention
        in worker.WorkerSettings.functions
    )
    jobs = [
        job
        for job in worker.WorkerSettings.cron_jobs
        if job.coroutine is worker.run_public_booking_attempt_recovery_retention
    ]
    assert len(jobs) == 1
    assert jobs[0].minute == set(range(60))

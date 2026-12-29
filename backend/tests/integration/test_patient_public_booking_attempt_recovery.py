"""Patient ownership and audit boundary for exact booking recovery."""

from __future__ import annotations

from datetime import date
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.models.patient import Patient
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.user import User
from app.services import public_booking_attempt_recovery_service as recovery_service
from app.services.patient_subject_lock import PatientSubjectLockError
from tests.conftest import mint_access_token

RECOVERY_PATH = "/api/v1/patients/public-booking/attempt-recovery"
BODY = (
    '{"service_slug":"cardiology","doctor_slug":"doctor-one",'
    '"appointment_date":"2030-04-05","appointment_time":"09:00",'
    '"expected_settings_version":3}'
)


def _patient_user(db_session: Session, patient: Patient, suffix: str) -> User:
    user = User(
        username=f"booking-recovery-{suffix}",
        hashed_password="not-used-in-this-test",
        role="Patient",
        is_active=True,
        full_name="Synthetic patient",
    )
    db_session.add(user)
    db_session.flush()
    patient.user_id = user.id
    db_session.commit()
    db_session.refresh(user)
    return user


def test_recovery_is_patient_owned_exact_and_access_audited(
    client: TestClient, db_session: Session, test_patient: Patient
):
    suffix = uuid4().hex[:12]
    owner = _patient_user(db_session, test_patient, f"owner-{suffix}")
    other_patient = Patient(
        first_name="Synthetic",
        last_name="Other",
        phone=f"+99890{uuid4().int % 10**7:07d}",
        birth_date=date(1991, 2, 3),
        address="Synthetic test address",
    )
    db_session.add(other_patient)
    db_session.flush()
    other = _patient_user(db_session, other_patient, f"other-{suffix}")
    owner_headers = {"Authorization": f"Bearer {mint_access_token(owner)}"}
    other_headers = {"Authorization": f"Bearer {mint_access_token(other)}"}
    payload = {
        "operation": "create_request",
        "request_id": None,
        "idempotency_key": f"same-attempt-{suffix}",
        "request_body": BODY,
    }

    created = client.post(RECOVERY_PATH, headers=owner_headers, json=payload)
    assert created.status_code == 201
    assert created.headers["cache-control"] == "no-store"
    recovery = created.json()
    assert recovery["request_body"] == BODY
    assert recovery["idempotency_key"] == payload["idempotency_key"]

    repeated = client.post(RECOVERY_PATH, headers=owner_headers, json=payload)
    assert repeated.status_code == 201
    assert repeated.json()["id"] == recovery["id"]

    conflicting = client.post(
        RECOVERY_PATH,
        headers=owner_headers,
        json={**payload, "idempotency_key": f"other-key-{suffix}"},
    )
    assert conflicting.status_code == 409
    assert conflicting.json()["detail"]["code"] == "booking_attempt_recovery_pending"

    other_current = client.get(RECOVERY_PATH, headers=other_headers)
    assert other_current.status_code == 200
    assert other_current.json() is None
    other_delete = client.delete(
        f"{RECOVERY_PATH}/{recovery['id']}", headers=other_headers
    )
    assert other_delete.status_code == 204
    still_owned = client.get(RECOVERY_PATH, headers=owner_headers)
    assert still_owned.json()["id"] == recovery["id"]

    resolved = client.delete(f"{RECOVERY_PATH}/{recovery['id']}", headers=owner_headers)
    assert resolved.status_code == 204
    assert client.get(RECOVERY_PATH, headers=owner_headers).json() is None

    audit_rows = (
        db_session.query(PatientAccessAuditLog)
        .filter(
            PatientAccessAuditLog.subject_patient_id == test_patient.id,
            PatientAccessAuditLog.resource_type == "public_booking_attempt_recovery",
            PatientAccessAuditLog.outcome == "success",
        )
        .all()
    )
    assert {row.action for row in audit_rows} >= {"create", "recover", "resolve"}


@pytest.mark.parametrize("status_code", [409, 503])
def test_recovery_lock_failure_is_safe_and_audited(
    client: TestClient,
    db_session: Session,
    test_patient: Patient,
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
):
    owner = _patient_user(db_session, test_patient, f"lock-{uuid4().hex[:12]}")
    headers = {"Authorization": f"Bearer {mint_access_token(owner)}"}

    def unavailable(db, patient_id, *, for_booking):
        assert for_booking is True
        assert patient_id == test_patient.id
        db.rollback()
        raise PatientSubjectLockError(
            status_code=status_code, detail="SYNTHETIC-INTERNAL-LOCK-DETAIL"
        )

    monkeypatch.setattr(recovery_service, "lock_patient_subject", unavailable)
    result = client.post(
        RECOVERY_PATH,
        headers=headers,
        json={
            "operation": "create_request",
            "idempotency_key": f"synthetic-recovery-{uuid4().hex}",
            "request_body": BODY,
        },
    )
    assert result.status_code == status_code
    assert result.headers["cache-control"] == "no-store"
    assert result.json() == {"detail": {"code": "public_booking_unavailable"}}
    assert client.get(RECOVERY_PATH, headers=headers).json() is None
    denial = (
        db_session.query(PatientAccessAuditLog)
        .filter_by(
            subject_patient_id=test_patient.id,
            resource_type="public_booking_attempt_recovery",
            action="create",
            outcome="denied",
        )
        .one()
    )
    assert denial.extra_data["reason"] == "public_booking_unavailable"
    assert "SYNTHETIC-INTERNAL-LOCK-DETAIL" not in str(denial.extra_data)


def test_recovery_lock_failures_are_documented(client: TestClient):
    schema = client.get("/openapi.json").json()
    responses = schema["paths"][RECOVERY_PATH]["post"]["responses"]
    for status in ("409", "503"):
        error = responses[status]["content"]["application/json"]["schema"]
        assert (
            error["$ref"] == "#/components/schemas/PublicBookingAttemptRecoveryErrorOut"
        )
    detail = schema["components"]["schemas"]["PublicBookingAttemptRecoveryErrorDetail"]
    assert "public_booking_unavailable" in detail["properties"]["code"]["enum"]

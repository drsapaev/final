"""Patient ownership and audit boundary for exact booking recovery."""

from __future__ import annotations

from datetime import date
from uuid import uuid4

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.models.patient import Patient
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.user import User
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

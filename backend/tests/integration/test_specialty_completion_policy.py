"""Synthetic evidence for catalog edits and all clinical completion paths."""

from datetime import UTC, datetime

import pytest
from fastapi import HTTPException

from app.crud.clinic import clinic_today
from app.models.appointment import Appointment
from app.models.audit import AuditLog
from app.models.clinic import ClinicSettings, Doctor
from app.models.emr_v2 import EMRRecord
from app.models.medical_specialty import MedicalSpecialty
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.visit import Visit
from app.services.emr_completion_policy import (
    EMR_SIGNATURE_DETAIL,
    read_policy,
    require_saved_emr_for_visit,
)
from app.services.visit_lifecycle_service import VisitLifecycleService
from tests.conftest import mint_access_token

CATALOG = "/api/v1/admin/doctors-catalog"
CODE = "synthetic_neurology"


def _create(client, headers, **fields):
    response = client.post(
        CATALOG,
        headers=headers,
        json={"code": CODE, "title_ru": "SYNTHETIC-Neurology", **fields},
    )
    assert response.status_code == 201, response.text
    return response.json()


def _update(client, headers, **fields):
    return client.put(f"{CATALOG}/{CODE}", json=fields, headers=headers)


def _visit(db, patient, doctor):
    visit = Visit(
        patient_id=patient.id,
        doctor_id=doctor.id,
        status="in_progress",
        visit_date=clinic_today(db),
        department=CODE,
    )
    db.add(visit)
    db.commit()
    return visit


def test_admin_rule_is_versioned_audited_and_not_a_generic_setting(
    client, db_session, auth_headers, registrar_user
):
    registrar = {"Authorization": f"Bearer {mint_access_token(registrar_user)}"}
    assert client.get(CATALOG, headers=registrar).status_code == 403
    assert (
        _update(
            client, registrar, completion_policy="optional", policy_version=0
        ).status_code
        == 403
    )
    created = _create(client, auth_headers, sort_order=71)
    assert created["completion_policy"] == "saved" and created["policy_version"] == 1
    assert created["active"] is True and created["sort_order"] == 71
    assert (
        _update(client, auth_headers, completion_policy="optional").status_code == 422
    )
    assert (
        _update(
            client, auth_headers, completion_policy="bad", policy_version=1
        ).status_code
        == 422
    )
    updated = _update(
        client, auth_headers, active=False, completion_policy="signed", policy_version=1
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["policy_version"] == 2
    assert updated.json()["completion_policy"] == "signed"
    assert updated.json()["active"] is False
    stale = _update(
        client,
        auth_headers,
        active=True,
        completion_policy="optional",
        policy_version=1,
    )
    assert stale.status_code == 409
    catalog = client.get(CATALOG, headers=auth_headers).json()
    assert next(row for row in catalog if row["code"] == CODE) == updated.json()
    logs = (
        db_session.query(AuditLog)
        .filter_by(action="emr_completion_policy_updated")
        .all()
    )
    assert len(logs) == 2
    assert logs[-1].payload == {
        "code": CODE,
        "version": 2,
        "before": "saved",
        "after": "signed",
    }
    setting = (
        db_session.query(ClinicSettings).filter_by(category="emr_completion").one()
    )
    path = "/api/v1/admin/clinic/settings"
    assert (
        client.get(
            path, headers=auth_headers, params={"category": "emr_completion"}
        ).json()
        == []
    )
    assert client.get(f"{path}/{setting.key}", headers=auth_headers).status_code == 404
    assert (
        client.put(
            f"{path}/{setting.key}", headers=auth_headers, json={"value": {}}
        ).status_code
        == 409
    )
    assert (
        client.put(
            path, headers=auth_headers, json={"settings": {setting.key: "optional"}}
        ).status_code
        == 409
    )
    assert read_policy(db_session, CODE).at() == "signed"


def test_existing_visits_keep_original_rule_even_after_deactivation(
    client, db_session, auth_headers, test_patient, test_doctor
):
    db_session.add(MedicalSpecialty(code=CODE, title_ru="SYNTHETIC-Neurology"))
    test_doctor.specialty = CODE
    db_session.commit()
    legacy = _visit(db_session, test_patient, test_doctor)
    assert (
        _update(
            client, auth_headers, completion_policy="signed", policy_version=0
        ).status_code
        == 200
    )
    current = _visit(db_session, test_patient, test_doctor)
    assert (
        _update(
            client,
            auth_headers,
            completion_policy="optional",
            policy_version=1,
            active=False,
        ).status_code
        == 200
    )
    require_saved_emr_for_visit(db_session, legacy)
    with pytest.raises(HTTPException, match="подпишите"):
        require_saved_emr_for_visit(db_session, current)
    require_saved_emr_for_visit(
        db_session, _visit(db_session, test_patient, test_doctor)
    )
    assert read_policy(db_session, "Кардиолог").at() == "saved"
    assert read_policy(db_session, "derma").at() == "saved"
    assert read_policy(db_session, "dentist").at() == "optional"


def test_signed_policy_is_identical_for_queue_appointment_and_visit(
    client, db_session, auth_headers, test_patient, test_doctor_user, admin_user
):
    _create(client, auth_headers, completion_policy="signed")
    doctor = Doctor(user_id=test_doctor_user.id, specialty=CODE, active=True)
    db_session.add(doctor)
    db_session.commit()
    headers = {"Authorization": f"Bearer {mint_access_token(test_doctor_user)}"}
    visit = _visit(db_session, test_patient, doctor)
    queue = DailyQueue(
        day=visit.visit_date, specialist_id=doctor.id, queue_tag=CODE, active=True
    )
    db_session.add(queue)
    db_session.flush()
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        visit_id=visit.id,
        number=1,
        patient_id=test_patient.id,
        source="registrar",
        status="in_progress",
        patient_name="SYNTHETIC-Policy",
    )
    record = EMRRecord(
        patient_id=test_patient.id,
        visit_id=visit.id,
        created_by=test_doctor_user.id,
        data={},
        status="in_progress",
    )
    appointment = Appointment(
        id=600001,
        patient_id=test_patient.id,
        doctor_id=doctor.id,
        appointment_date=visit.visit_date,
        appointment_time="11:00",
        source_visit_id=visit.id,
        status="in_visit",
    )
    db_session.add_all([entry, record, appointment])
    db_session.commit()
    visit_id, entry_id = visit.id, entry.id
    worklist = f"/api/v1/doctor/{CODE}/queue/today"
    row = client.get(worklist, headers=headers).json()["entries"][0]
    assert row["completion_policy"] == "signed" and not row["emr_requirement_met"]
    assert not row["can_complete"] and "complete" not in row["available_actions"]
    for target_id in (entry_id, appointment.id):
        response = client.post(
            f"/api/v1/doctor/queue/{target_id}/complete", headers=headers
        )
        assert response.status_code == 409, response.text
        assert response.json()["detail"] == EMR_SIGNATURE_DETAIL
    appointment_path = f"/api/v1/appointments/{appointment.id}"
    status = client.get(f"{appointment_path}/status", headers=headers)
    assert status.status_code == 200, status.text
    assert not status.json()["can_complete"]
    refused = client.post(f"{appointment_path}/complete", headers=headers)
    assert (
        refused.status_code == 400 and refused.json()["detail"] == EMR_SIGNATURE_DETAIL
    )
    direct = client.post(
        f"/api/v1/visits/visits/{visit_id}/status",
        params={"status_new": "completed"},
        headers=auth_headers,
    )
    assert direct.status_code == 409, direct.text
    with pytest.raises(HTTPException, match="подпишите"):
        VisitLifecycleService(db_session).complete_visit(visit_id, admin_user)
    db_session.rollback()
    assert visit.status == "in_progress" and entry.status == "in_progress"
    assert appointment.status == "in_visit"
    assert visit.repeat_proof_generation is None
    record.status = "signed"
    db_session.commit()
    # A status label without an actual signer and timestamp is insufficient.
    assert not client.get(worklist, headers=headers).json()["entries"][0][
        "can_complete"
    ]
    record.signed_at = datetime.now(UTC)
    record.signed_by = test_doctor_user.id
    record.status = "amended"
    db_session.commit()
    row = client.get(worklist, headers=headers).json()["entries"][0]
    assert row["emr_requirement_met"] and row["can_complete"]
    assert "complete" in row["available_actions"]
    status = client.get(f"{appointment_path}/status", headers=headers)
    assert status.status_code == 200 and status.json()["can_complete"]
    result = client.post(f"/api/v1/doctor/queue/{entry_id}/complete", headers=headers)
    assert result.status_code == 200, result.text
    db_session.expire_all()
    assert visit.status == "completed" and entry.status == "served"


def test_corrupt_policy_stops_clinical_completion(client, db_session, auth_headers):
    _create(client, auth_headers)
    setting = (
        db_session.query(ClinicSettings).filter_by(category="emr_completion").one()
    )
    setting.value = {"code": CODE, "changes": []}
    db_session.commit()
    with pytest.raises(HTTPException) as exc:
        read_policy(db_session, CODE)
    assert exc.value.status_code == 503

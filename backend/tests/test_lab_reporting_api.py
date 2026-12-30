from __future__ import annotations

from datetime import UTC, date, datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import quote
from uuid import uuid4

import pytest

from app.core.security import get_password_hash
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.emr import EMR
from app.models.lab import (
    LabOrder,
    LabReportInstance,
    LabReportTemplate,
    LabReportTemplateVersion,
    LabReportValue,
    LabResult,
)
from app.models.lab_release import LabReportCreationReceipt, LabReportWorkflowEvent
from app.models.patient import Patient
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.service import Service
from app.models.user import User
from app.models.visit import Visit, VisitService


def _suffix() -> str:
    return uuid4().hex[:10]


def test_laboratory_validation_errors_do_not_echo_synthetic_result_details() -> None:
    from app.core.exception_handlers import _sanitize_validation_errors

    marker = "SYNTHETIC-RESULT-DO-NOT-ECHO"
    sanitized = _sanitize_validation_errors(
        [
            {
                "loc": ("body", marker),
                "msg": f"Unexpected field {marker}",
                "type": "extra_forbidden",
                "input": marker,
                "ctx": {"error": marker},
            }
        ],
        sensitive_lab=True,
    )

    assert marker not in repr(sanitized)
    assert sanitized[0]["loc"] == ("body",)
    assert sanitized[0]["msg"] == "Invalid laboratory request"
    assert "input" not in sanitized[0]
    assert "ctx" not in sanitized[0]


def _mint_access_token(user) -> str:
    """Mint the stateless access token directly (same as conftest fixtures):
    no plaintext fixture password is needed to authorize endpoint requests."""
    from app.services.authentication_service import authentication_service

    return authentication_service.create_access_token(
        {
            "sub": str(user.id),
            "username": user.username,
            "role": user.role,
            "is_active": user.is_active,
            "is_superuser": user.is_superuser,
        }
    )


def _create_doctor_user(
    db_session, *, label: str, role: str = "Doctor"
) -> tuple[User, Doctor]:
    suffix = _suffix()
    user = User(
        username=f"lab_report_{label}_{suffix}",
        email=f"lab-report-{label}-{suffix}@test.local",
        full_name=f"Lab Report {label}",
        hashed_password=get_password_hash("doctor123"),
        role=role,
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)

    doctor = Doctor(
        user_id=user.id,
        specialty="therapy",
        active=True,
    )
    db_session.add(doctor)
    db_session.commit()
    db_session.refresh(doctor)
    return user, doctor


def _create_lab_user(db_session, *, label: str) -> User:
    suffix = _suffix()
    user = User(
        username=f"lab_report_labstaff_{suffix}",
        email=f"lab-report-labstaff-{suffix}@test.local",
        full_name=f"Lab Report LabStaff {suffix}",
        # The hash value is irrelevant: API tests authorize via minted tokens,
        # so no plaintext fixture password is introduced here.
        hashed_password=get_password_hash(f"labstaff-{suffix}"),
        role="Lab",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


def _create_patient(db_session) -> Patient:
    suffix = _suffix()
    patient = Patient(
        first_name="Lab",
        last_name=f"Report{suffix}",
        phone=f"+99890{suffix[:7]}",
        birth_date=date(1990, 1, 1),
    )
    db_session.add(patient)
    db_session.commit()
    db_session.refresh(patient)
    return patient


def _doctor_headers(client, user: User) -> dict[str, str]:
    response = client.post(
        "/api/v1/authentication/login",
        json={"username": user.username, "password": "doctor123"},
    )
    assert response.status_code == 200
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def _create_visit(db_session, *, patient_id: int, doctor_id: int) -> Visit:
    visit = Visit(
        patient_id=patient_id,
        doctor_id=doctor_id,
        visit_date=date.today(),
        status="open",
        source="desk",
    )
    db_session.add(visit)
    db_session.commit()
    db_session.refresh(visit)
    return visit


def _create_lab_report_instance(
    client,
    *,
    auth_headers: dict[str, str],
    patient_id: int,
    visit_id: int,
) -> dict:
    templates_response = client.get("/api/v1/lab/templates", headers=auth_headers)
    assert templates_response.status_code == 200
    cbc_template = next(
        template
        for template in templates_response.json()
        if template["code"] == "cbc_oak"
    )
    response = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        json={
            "patient_id": patient_id,
            "visit_id": visit_id,
            "template_id": cbc_template["id"],
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def _create_legacy_lab_result(
    db_session,
    *,
    patient_id: int,
    visit_id: int,
    test_code: str,
    value: str,
) -> LabResult:
    order = LabOrder(
        patient_id=patient_id,
        visit_id=visit_id,
        status="done",
    )
    db_session.add(order)
    db_session.commit()
    db_session.refresh(order)

    result = LabResult(
        order_id=order.id,
        test_code=test_code,
        test_name=test_code.title(),
        value=value,
        unit="g/L",
        ref_range="120-160",
        abnormal=False,
    )
    db_session.add(result)
    db_session.commit()
    db_session.refresh(result)
    return result


def _create_appointment(
    db_session,
    *,
    patient_id: int,
    doctor_id: int,
) -> Appointment:
    appointment = Appointment(
        patient_id=patient_id,
        doctor_id=doctor_id,
        appointment_date=date.today(),
        appointment_time="09:00",
        status="scheduled",
    )
    db_session.add(appointment)
    db_session.commit()
    db_session.refresh(appointment)
    return appointment


def _create_emr(
    db_session,
    *,
    appointment_id: int,
) -> EMR:
    emr = EMR(
        appointment_id=appointment_id,
        lab_results={},
    )
    db_session.add(emr)
    db_session.commit()
    db_session.refresh(emr)
    return emr


@pytest.mark.integration
def test_lab_template_version_actions_are_backend_owned(client, auth_headers):
    templates_response = client.get("/api/v1/lab/templates", headers=auth_headers)
    assert templates_response.status_code == 200
    cbc_template = next(
        template
        for template in templates_response.json()
        if template["code"] == "cbc_oak"
    )

    detail_response = client.get(
        f"/api/v1/lab/templates/{cbc_template['id']}", headers=auth_headers
    )
    assert detail_response.status_code == 200
    template_detail = detail_response.json()
    source_version_id = (
        template_detail["draft_version_id"]
        or template_detail["published_version_id"]
        or template_detail["latest_version_id"]
    )
    source = next(
        version
        for version in template_detail["versions"]
        if version["id"] == source_version_id
    )

    if source["status"] == "DRAFT":
        assert set(source["available_actions"]) == {"update", "publish"}
        assert source["can_update"] is True
        assert source["can_publish"] is True
        assert source["can_create_draft"] is False

        publish_response = client.post(
            f"/api/v1/lab/template-versions/{source['id']}/publish",
            headers=auth_headers,
        )
        assert publish_response.status_code == 200
        published = publish_response.json()
    else:
        published = source

    assert published["status"] == "PUBLISHED"
    assert published["available_actions"] == ["create_draft"]
    assert published["can_update"] is False
    assert published["can_publish"] is False
    assert published["can_create_draft"] is True

    new_draft_response = client.post(
        f"/api/v1/lab/templates/{cbc_template['id']}/versions",
        headers=auth_headers,
        json={"source_version_id": published["id"]},
    )
    assert new_draft_response.status_code == 200
    new_draft = new_draft_response.json()
    assert new_draft["status"] == "DRAFT"
    assert set(new_draft["available_actions"]) == {"update", "publish"}
    assert new_draft["can_update"] is True
    assert new_draft["can_publish"] is True
    assert new_draft["can_create_draft"] is False


@pytest.mark.integration
def test_lab_reporting_api_flow(
    client, auth_headers, db_session, test_patient, test_visit
):
    test_patient.sex = "M"
    test_patient.birth_date = date(1990, 1, 1)
    db_session.commit()

    templates_response = client.get("/api/v1/lab/templates", headers=auth_headers)
    assert templates_response.status_code == 200
    templates = templates_response.json()
    cbc_template = next(
        template for template in templates if template["code"] == "cbc_oak"
    )
    assert any(template["code"] == "urinalysis_oam" for template in templates)
    ige_template = next(
        template for template in templates if template["code"] == "ige_total"
    )
    assert any(template["code"] == "vitamin_d_panel" for template in templates)
    assert any(template["code"] == "hba1c_panel" for template in templates)
    assert any(template["code"] == "testosterone_panel" for template in templates)

    instance_response = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        json={
            "patient_id": test_patient.id,
            "visit_id": test_visit.id,
            "template_id": cbc_template["id"],
        },
    )
    assert instance_response.status_code == 200
    instance = instance_response.json()
    assert instance["status"] == "DRAFT"
    # PR8: "preview" добавлен к неутверждённым действиям (серверный
    # A4-preview сохранённых значений до утверждения).
    assert set(instance["available_actions"]) == {
        "edit",
        "save_draft",
        "mark_ready",
        "preview",
    }
    assert instance["can_edit"] is True
    assert instance["can_save_draft"] is True
    assert instance["can_mark_ready"] is True
    assert instance["can_finalize"] is False
    assert "clinical_configuration_required" in instance["release_holds"]
    assert instance["can_revise"] is False
    assert instance["can_print"] is False
    assert instance["can_preview"] is True
    assert instance["signer_snapshot"]["lab_technician_name"] == "Test Admin"
    assert instance["signer_snapshot"]["approver_name"] == "Test Admin"

    bulk_response = client.post(
        f"/api/v1/lab/report-instances/{instance['id']}/bulk-values",
        headers=auth_headers,
        json=[
            {"field_key": "wbc", "value_text": "6.1"},
            {"field_key": "hgb", "value_text": "100"},
        ],
    )
    assert bulk_response.status_code == 200
    payload = bulk_response.json()
    assert payload["instance"]["status"] == "IN_PROGRESS"
    assert set(payload["updated_field_keys"]) == {"wbc", "hgb"}
    hgb_field = next(
        field
        for section in payload["instance"]["sections"]
        for field in section["fields"]
        if field["field_key"] == "hgb"
    )
    assert hgb_field["resolved_flag"] is None
    assert hgb_field["reference_mode"] == "static_text"
    assert hgb_field["resolved_flag_source"] is None
    assert hgb_field["resolved_flag_severity"] is None
    assert hgb_field["resolved_flag_meta"] is None
    assert payload["instance"]["critical_findings"] == []

    history_response = client.get(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        params={"patient_id": test_patient.id},
    )
    assert history_response.status_code == 200
    history = history_response.json()
    summary = next(item for item in history if item["id"] == instance["id"])
    assert summary["visit_id"] == test_visit.id
    assert summary["flagged_findings_count"] == 0
    assert summary["critical_findings_count"] == 0
    assert summary["max_flag_severity"] is None
    assert summary["can_edit"] is True
    assert summary["can_finalize"] is False
    assert summary["can_revise"] is False
    assert summary["can_print"] is False

    visit_history_response = client.get(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        params=[("visit_ids", str(test_visit.id))],
    )
    assert visit_history_response.status_code == 200
    visit_history = visit_history_response.json()
    assert any(item["id"] == instance["id"] for item in visit_history)
    assert all(item["visit_id"] == test_visit.id for item in visit_history)

    analytes_response = client.get("/api/v1/lab/catalog/analytes", headers=auth_headers)
    assert analytes_response.status_code == 200
    analytes = analytes_response.json()
    assert any(item["code"] == "hgb" for item in analytes)

    ranges_response = client.get(
        "/api/v1/lab/catalog/reference-ranges",
        headers=auth_headers,
        params={"analyte_code": "hgb"},
    )
    assert ranges_response.status_code == 200
    ranges = ranges_response.json()
    assert any(item["sex"] == "M" and item["low"] == "130.0000" for item in ranges)

    ige_instance_response = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        json={
            "patient_id": test_patient.id,
            "template_id": ige_template["id"],
            "study_date": "2026-11-24",
        },
    )
    assert ige_instance_response.status_code == 200
    ige_instance = ige_instance_response.json()

    ige_bulk_response = client.post(
        f"/api/v1/lab/report-instances/{ige_instance['id']}/bulk-values",
        headers=auth_headers,
        json=[{"field_key": "total_ige", "value_text": "150"}],
    )
    assert ige_bulk_response.status_code == 200
    ige_payload = ige_bulk_response.json()
    ige_field = next(
        field
        for section in ige_payload["instance"]["sections"]
        for field in section["fields"]
        if field["field_key"] == "total_ige"
    )
    assert ige_field["reference_mode"] == "catalog"
    assert ige_field["reference_text"] == "< 130 МЕ/мл"
    assert ige_field["resolved_flag"] == "high"
    assert ige_field["resolved_flag_source"] == "catalog_reference"
    assert ige_field["result_kind"] == "numeric"
    assert ige_field["evaluation_status"] == "evaluated"
    assert ige_field["interpretation"] == "high"

    # The clinic has not approved a clinical configuration, so the report
    # remains editable but cannot be submitted or released.

    finalize_response = client.post(
        f"/api/v1/lab/report-instances/{instance['id']}/finalize",
        headers=auth_headers,
    )
    assert finalize_response.status_code == 409
    assert (
        "Approved clinic clinical configuration" in finalize_response.json()["detail"]
    )
    blocked_detail = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}", headers=auth_headers
    )
    assert blocked_detail.status_code == 200
    assert blocked_detail.json()["status"] == "IN_PROGRESS"
    assert blocked_detail.json()["can_finalize"] is False

    print_blocked = client.post(
        f"/api/v1/lab/report-instances/{instance['id']}/mark-printed",
        headers=auth_headers,
    )
    assert print_blocked.status_code == 409
    assert print_blocked.json()["detail"] == "Only finalized reports can be printed"
    still_draft = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}", headers=auth_headers
    )
    assert still_draft.json()["status"] == "IN_PROGRESS"


@pytest.fixture
def legacy_release_draft(client, auth_headers, test_patient, test_visit, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "LAB_MANAGED_RELEASE_ENABLED", False)
    report = _create_lab_report_instance(
        client,
        auth_headers=auth_headers,
        patient_id=test_patient.id,
        visit_id=test_visit.id,
    )
    assert report["managed_release"] is False
    route = f"/api/v1/lab/report-instances/{report['id']}"
    saved = client.post(
        f"{route}/bulk-values",
        headers=auth_headers,
        params={"expected_updated_at": report["updated_at"]},
        json=[
            {"field_key": "wbc", "value_text": "5.2"},
            {"field_key": "hgb", "value_text": "140"},
        ],
    )
    assert saved.status_code == 200, saved.text
    return route, report["updated_at"], saved.json()["instance"]


@pytest.fixture
def legacy_release_side_effects(monkeypatch):
    from app.services.lab_notification_service import LabNotificationService
    from app.services.lab_reporting_service import LabReportingService

    notification = Mock()
    projection = Mock(wraps=LabReportingService._sync_legacy_lab_results)

    def sync_projection(service, report, fields):
        return projection(service, report, fields)

    monkeypatch.setattr(
        LabReportingService,
        "_emit_lab_results_ready_notification",
        notification,
    )
    monkeypatch.setattr(
        LabReportingService, "_sync_legacy_lab_results", sync_projection
    )
    monkeypatch.setattr(LabNotificationService, "check_critical_values", AsyncMock())
    return notification, projection


@pytest.mark.integration
def test_versioned_finalize_blocks_unconfigured_clinic_draft(
    client,
    auth_headers,
    admin_user,
    db_session,
    legacy_release_draft,
    legacy_release_side_effects,
):
    route, stale_version, draft = legacy_release_draft
    notification, projection = legacy_release_side_effects
    finalize_url = f"{route}/finalize"
    command = {"expected_updated_at": draft["updated_at"]}
    malformed = {"expected_updated_at": "SYNTHETIC-INVALID-TIMESTAMP"}
    stale = {"expected_updated_at": stale_version}

    def finalize_request(body=None, headers=auth_headers):
        return client.post(finalize_url, headers=headers, json=body)

    malformed_draft = finalize_request(malformed)
    assert malformed_draft.status_code == 400, malformed_draft.text
    assert malformed_draft.json()["detail"] == (
        "Некорректная версия бланка. "
        "Обновите страницу, чтобы получить актуальные данные."
    )
    stale_draft = finalize_request(stale)
    assert stale_draft.status_code == 409, stale_draft.text
    assert stale_draft.json()["detail"] == (
        "Бланк был изменён другим пользователем. "
        "Обновите страницу, чтобы получить актуальные данные."
    )
    notification.assert_not_called()
    projection.assert_not_called()

    blocked = finalize_request(command)
    assert blocked.status_code == 409, blocked.text
    assert "Approved clinic clinical configuration" in blocked.json()["detail"]
    assert finalize_request().status_code == 409
    notification.assert_not_called()
    projection.assert_not_called()
    assert (
        db_session.query(LabReportWorkflowEvent)
        .filter_by(
            instance_id=draft["id"],
            kind="finalized",
        )
        .count()
        == 0
    )
    stored = db_session.get(LabReportInstance, draft["id"])
    db_session.refresh(stored)
    assert stored.status == "IN_PROGRESS"


@pytest.mark.integration
def test_unversioned_finalize_blocks_unconfigured_clinic_draft(
    client,
    auth_headers,
    db_session,
    legacy_release_draft,
    legacy_release_side_effects,
):
    route, _, draft = legacy_release_draft
    notification, projection = legacy_release_side_effects
    finalize_url = f"{route}/finalize"

    first = client.post(finalize_url, headers=auth_headers)
    assert first.status_code == 409, first.text
    assert "Approved clinic clinical configuration" in first.json()["detail"]
    versioned = client.post(
        finalize_url,
        headers=auth_headers,
        json={"expected_updated_at": draft["updated_at"]},
    )
    assert versioned.status_code == 409, versioned.text
    notification.assert_not_called()
    projection.assert_not_called()
    assert (
        db_session.query(LabReportWorkflowEvent)
        .filter_by(
            instance_id=draft["id"],
            kind="finalized",
        )
        .count()
        == 0
    )


# PR 3351 (review round 9, P1): report CREATE идемпотентен по операции.
# Frontend отправляет устойчивый Idempotency-Key (createInstanceIdempotency.ts):
# ключ генерируется на первом клике, переживает неопределённый исход
# (sessionStorage — reload-safe) и переиспользуется повтором. Навигационные
# блокировки round 7/8 не спасают от транспортного разрыва ПОСЛЕ серверного
# commit (502 reverse proxy, crash вкладки/процесса, подтверждённый
# beforeunload, retry после reload) — без ключа каждый ретрай коммитил
# НОВЫЙ LabReportInstance. Ниже — серверная половина exactly-once-контракта
# (IdempotencyMiddleware + endpoint через полный стек приложения).
def _lab_create_instance_payload(
    client, auth_headers, test_patient, test_visit
) -> dict:
    templates_response = client.get("/api/v1/lab/templates", headers=auth_headers)
    assert templates_response.status_code == 200
    cbc_template = next(
        template
        for template in templates_response.json()
        if template["code"] == "cbc_oak"
    )
    return {
        "patient_id": test_patient.id,
        "visit_id": test_visit.id,
        "template_id": cbc_template["id"],
    }


@pytest.mark.integration
@pytest.mark.parametrize("role", ("Admin", "Lab"))
def test_lab_report_create_same_idempotency_key_replays_committed_instance(
    client,
    auth_headers,
    db_session,
    admin_user,
    test_patient,
    test_visit,
    role,
) -> None:
    """Повторный POST с тем же Idempotency-Key возвращает закоммиченный
    instance_id и не создаёт второй бланк (lost-response retry)."""
    admin_user.is_superuser = False
    admin_user.role = role
    db_session.commit()
    payload = _lab_create_instance_payload(
        client, auth_headers, test_patient, test_visit
    )
    headers = auth_headers | {"Idempotency-Key": f"synthetic-lab-create-replay-{role}"}

    first = client.post("/api/v1/lab/report-instances", headers=headers, json=payload)
    assert first.status_code == 200, first.text
    first_instance_id = first.json()["id"]

    # «Потерянный ответ»: backend УЖЕ закоммитил бланк, клиент ответ не
    # получил (502 proxy / crash) и повторяет ту же отправку с тем же ключом.
    second = client.post("/api/v1/lab/report-instances", headers=headers, json=payload)
    assert second.status_code == 200, second.text
    assert (
        second.json()["id"] == first_instance_id
    ), "повтор с тем же ключом должен вернуть исходный instance_id"

    count = (
        db_session.query(LabReportInstance)
        .filter(LabReportInstance.patient_id == test_patient.id)
        .count()
    )
    assert count == 1, "две отправки с одним ключом создали второй бланк"
    audit = (
        db_session.query(PatientAccessAuditLog)
        .filter_by(
            subject_patient_id=test_patient.id,
            actor_staff_user_id=admin_user.id,
            resource_type="lab_report",
            resource_id=str(first_instance_id),
            action="view",
        )
        .one()
    )
    assert audit.outcome == "success"


@pytest.mark.integration
@pytest.mark.parametrize(
    "change", ("report_updated", "patient_deleted", "visit_moved", "role_changed")
)
def test_lab_report_create_replay_refuses_stale_results(
    client,
    auth_headers,
    db_session,
    admin_user,
    test_patient,
    test_visit,
    change,
) -> None:
    admin_user.is_superuser = False
    db_session.commit()
    payload = _lab_create_instance_payload(
        client, auth_headers, test_patient, test_visit
    )
    headers = auth_headers | {"Idempotency-Key": f"synthetic-lab-create-{change}"}
    first = client.post("/api/v1/lab/report-instances", headers=headers, json=payload)
    assert first.status_code == 200, first.text
    original_id = first.json()["id"]

    if change == "report_updated":
        db_session.get(LabReportInstance, original_id).signer_snapshot = {
            "label": "SYNTHETIC-UPDATED"
        }
    elif change == "patient_deleted":
        test_patient.is_deleted = True
    elif change == "visit_moved":
        other = _create_patient(db_session)
        test_visit.patient_id = other.id
    else:
        admin_user.role = "Registrar"
    db_session.commit()

    rejected = client.post(
        "/api/v1/lab/report-instances", headers=headers, json=payload
    )
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["code"] == "idempotency_reconciliation_required"
    assert "patient_snapshot" not in rejected.json()
    assert db_session.query(LabReportInstance.id).all() == [(original_id,)]


@pytest.mark.integration
@pytest.mark.parametrize(
    "appointment_only", [False, True], ids=["existing-visit", "appointment-only"]
)
def test_lab_report_creation_recovers_after_commit_before_middleware_outcome(
    client,
    auth_headers,
    admin_user,
    db_session,
    test_patient,
    test_visit,
    monkeypatch,
    appointment_only,
):
    from app.api.v1.endpoints import lab_reporting
    from app.middleware import idempotency_middleware
    from app.schemas.lab_reporting import LabReportInstanceCreate
    from app.services.lab_reporting_service import LabReportingService

    monkeypatch.setattr(idempotency_middleware, "get_distributed_claim", lambda: None)
    notify = Mock()
    monkeypatch.setattr(LabReportingService, "_emit_lab_new_study_notification", notify)
    payload = _lab_create_instance_payload(
        client, auth_headers, test_patient, test_visit
    )
    appointment_date = None
    if appointment_only:
        appointment = _create_appointment(
            db_session, patient_id=test_patient.id, doctor_id=test_visit.doctor_id
        )
        appointment_date = test_visit.visit_date + timedelta(days=1)
        appointment.appointment_date = appointment_date
        db_session.commit()
        payload.pop("visit_id")
        payload["appointment_id"] = appointment.id
        assert (
            not db_session.query(Visit)
            .filter_by(patient_id=test_patient.id, visit_date=appointment_date)
            .count()
        )
    key = str(uuid4())
    create_path = "/api/v1/lab/report-instances"
    lookup_path = f"{create_path}/creation-result"
    headers = auth_headers | {"Idempotency-Key": key}
    lookup = {"idempotency_key": key, "request": payload}

    # The endpoint commits before materializing its response. Crash at that
    # boundary while the existing middleware has intent but no cached outcome.
    with monkeypatch.context() as failure:
        failure.setattr(
            lab_reporting,
            "_instance_out",
            Mock(
                side_effect=RuntimeError("synthetic creation response lost"),
            ),
        )
        with pytest.raises(RuntimeError, match="synthetic creation response lost"):
            client.post(create_path, headers=headers, json=payload)

    retry = client.post(create_path, headers=headers, json=payload)
    assert retry.status_code == 409, retry.text
    assert retry.json()["code"] == "idempotency_uncertain_outcome"

    receipt = (
        db_session.query(LabReportCreationReceipt)
        .filter_by(actor_user_id=admin_user.id)
        .one()
    )
    assert len(receipt.key_digest) == len(receipt.request_digest) == 64
    assert receipt.key_digest != key
    report_id = receipt.instance_id
    recovered = client.post(lookup_path, headers=auth_headers, json=lookup)
    assert recovered.status_code == 200, recovered.text
    assert recovered.headers["Cache-Control"] == "no-store"
    assert recovered.json()["id"] == report_id
    assert recovered.json()["patient_id"] == test_patient.id

    mismatched = client.post(
        lookup_path,
        headers=auth_headers,
        json={
            **lookup,
            "request": {
                **payload,
                "branding_overrides": {"clinic_name": "SYNTHETIC changed"},
            },
        },
    )
    assert mismatched.status_code == 409, mismatched.text

    other_staff = _create_lab_user(db_session, label="other_create_recovery")
    other_headers = {"Authorization": f"Bearer {_mint_access_token(other_staff)}"}
    assert (
        client.post(lookup_path, headers=other_headers, json=lookup).status_code == 404
    )
    assert (
        client.post(
            lookup_path,
            headers=auth_headers,
            json={
                **lookup,
                "idempotency_key": str(uuid4()),
            },
        ).status_code
        == 404
    )

    # If execution runs again after middleware cache/intent expiry, the
    # canonical service still resolves the same durable creation.
    replay = LabReportingService(db_session).create_instance(
        LabReportInstanceCreate.model_validate(payload).model_dump(exclude_unset=True),
        actor_user_id=admin_user.id,
        idempotency_key=key,
    )
    assert replay.id == report_id
    assert (
        db_session.query(LabReportInstance)
        .filter_by(patient_id=test_patient.id)
        .count()
        == 1
    )
    assert db_session.query(LabOrder).filter_by(patient_id=test_patient.id).count() == 1
    if appointment_date is not None:
        provisioned = (
            db_session.query(Visit)
            .filter_by(patient_id=test_patient.id, visit_date=appointment_date)
            .one()
        )
        assert recovered.json()["visit_id"] == provisioned.id
    notify.assert_called_once()


@pytest.mark.integration
def test_lab_report_create_new_idempotency_key_creates_new_blank(
    client, auth_headers, db_session, test_patient, test_visit
) -> None:
    """Новый Idempotency-Key — новая операция: создаётся новый, легитимно
    отдельный бланк (несколько бланков одного пациента и шаблона легитимны)."""
    payload = _lab_create_instance_payload(
        client, auth_headers, test_patient, test_visit
    )

    first = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers | {"Idempotency-Key": "pr3351-r9-create-key-2"},
        json=payload,
    )
    assert first.status_code == 200, first.text

    second = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers | {"Idempotency-Key": "pr3351-r9-create-key-3"},
        json=payload,
    )
    assert second.status_code == 200, second.text
    assert (
        second.json()["id"] != first.json()["id"]
    ), "новый ключ обязан создавать отдельный бланк"

    count = (
        db_session.query(LabReportInstance)
        .filter(LabReportInstance.patient_id == test_patient.id)
        .count()
    )
    assert count == 2


@pytest.mark.integration
def test_lab_report_create_idempotency_key_survives_token_refresh_same_user(
    client, auth_headers, db_session, admin_user, test_patient, test_visit
) -> None:
    """A retry after refresh replays the response for the same user ID."""
    from app.services.authentication_service import authentication_service

    payload = _lab_create_instance_payload(
        client, auth_headers, test_patient, test_visit
    )
    key = "pr3351-r9-create-key-4"

    login_shaped_token = authentication_service.create_access_token(
        {"sub": str(admin_user.id), "auth_epoch": admin_user.auth_epoch}
    )
    first = client.post(
        "/api/v1/lab/report-instances",
        headers={
            "Authorization": f"Bearer {login_shaped_token}",
            "Idempotency-Key": key,
        },
        json=payload,
    )
    assert first.status_code == 200, first.text
    first_instance_id = first.json()["id"]

    # «Потерянный ответ», ретрай после refresh-ротации: та же учётная запись,
    # другая форма токена — тот же ключ и payload.
    second = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers | {"Idempotency-Key": key},
        json=payload,
    )
    assert second.status_code == 200, second.text
    assert (
        second.json()["id"] == first_instance_id
    ), "дрейф namespace после refresh создал бы второй бланк"

    count = (
        db_session.query(LabReportInstance)
        .filter(LabReportInstance.patient_id == test_patient.id)
        .count()
    )
    assert count == 1


@pytest.mark.integration
def test_doctor_lab_report_reads_are_limited_to_own_visits(
    client,
    auth_headers,
    db_session,
) -> None:
    own_user, own_doctor = _create_doctor_user(db_session, label="own")
    _other_user, other_doctor = _create_doctor_user(db_session, label="other")
    own_patient = _create_patient(db_session)
    other_patient = _create_patient(db_session)
    own_visit = _create_visit(
        db_session,
        patient_id=own_patient.id,
        doctor_id=own_doctor.id,
    )
    other_visit = _create_visit(
        db_session,
        patient_id=other_patient.id,
        doctor_id=other_doctor.id,
    )
    own_instance = _create_lab_report_instance(
        client,
        auth_headers=auth_headers,
        patient_id=own_patient.id,
        visit_id=own_visit.id,
    )
    other_instance = _create_lab_report_instance(
        client,
        auth_headers=auth_headers,
        patient_id=other_patient.id,
        visit_id=other_visit.id,
    )
    doctor_headers = _doctor_headers(client, own_user)

    own_detail = client.get(
        f"/api/v1/lab/report-instances/{own_instance['id']}",
        headers=doctor_headers,
    )
    assert own_detail.status_code == 200, own_detail.text

    other_detail = client.get(
        f"/api/v1/lab/report-instances/{other_instance['id']}",
        headers=doctor_headers,
    )
    assert other_detail.status_code == 403

    list_response = client.get(
        "/api/v1/lab/report-instances",
        headers=doctor_headers,
    )
    assert list_response.status_code == 200, list_response.text
    listed_ids = {item["id"] for item in list_response.json()}
    assert own_instance["id"] in listed_ids
    assert other_instance["id"] not in listed_ids

    # Header search identifies a lab order, not an individual report instance.
    path = "/api/v1/lab/report-instances"
    order_id = own_instance["order_id"]
    assert order_id is not None
    selected = client.get(
        path,
        params={"order_id": order_id, "patient_id": own_patient.id},
        headers=doctor_headers,
    )
    assert selected.status_code == 200
    assert [(item["id"], item["order_id"]) for item in selected.json()] == [
        (own_instance["id"], order_id)
    ]
    for headers, params in (
        (doctor_headers, {"order_id": other_instance["order_id"]}),
        (auth_headers, {"order_id": order_id, "patient_id": other_patient.id}),
    ):
        excluded = client.get(path, params=params, headers=headers)
        assert excluded.status_code == 200
        assert excluded.json() == []
    assert client.get(path, params={"order_id": 0}, headers=auth_headers).status_code == 422

    schema = client.get("/openapi.json").json()
    params = schema["paths"][path]["get"]["parameters"]
    assert any(p["name"] == "order_id" and not p["required"] for p in params)
    summary = schema["components"]["schemas"]["LabReportInstanceSummaryOut"]
    assert "order_id" in summary["properties"]

    other_visit_list = client.get(
        "/api/v1/lab/report-instances",
        params=[("visit_ids", str(other_visit.id))],
        headers=doctor_headers,
    )
    assert other_visit_list.status_code == 403

    other_pdf = client.get(
        f"/api/v1/lab/report-instances/{other_instance['id']}/pdf",
        headers=doctor_headers,
    )
    assert other_pdf.status_code == 403


@pytest.mark.integration
@pytest.mark.parametrize(
    "role", ["cardio", "derma", "dentist", "Cardiologist", "Dermatologist", "dentistry"]
)
def test_doctor_family_uses_owned_workspace_lab_transports(
    client,
    auth_headers,
    db_session,
    monkeypatch,
    role,
) -> None:
    from app.core.config import settings

    monkeypatch.setattr(settings, "LAB_MANAGED_RELEASE_ENABLED", False)
    user, doctor = _create_doctor_user(db_session, label="workspace", role=role)
    own_patient = _create_patient(db_session)
    own_visit = _create_visit(
        db_session, patient_id=own_patient.id, doctor_id=doctor.id
    )
    _other_user, other_doctor = _create_doctor_user(db_session, label="colleague")
    other_patient = _create_patient(db_session)
    other_visit = _create_visit(
        db_session, patient_id=other_patient.id, doctor_id=other_doctor.id
    )
    other_report = _create_lab_report_instance(
        client,
        auth_headers=auth_headers,
        patient_id=other_patient.id,
        visit_id=other_visit.id,
    )
    headers = {"Authorization": f"Bearer {_mint_access_token(user)}"}

    templates = client.get("/api/v1/lab/templates", headers=headers)
    assert templates.status_code == 200, templates.text
    template = next(item for item in templates.json() if item["code"] == "cbc_oak")
    order = client.post(
        "/api/v1/lab/orders",
        headers=headers,
        json={
            "template_id": template["id"],
            "patient_id": own_patient.id,
            "visit_id": own_visit.id,
        },
    )
    assert order.status_code == 200, order.text
    ordered = order.json()
    report_id = ordered["instance_id"]
    assert (ordered["patient_id"], ordered["visit_id"], ordered["status"]) == (
        own_patient.id,
        own_visit.id,
        "DRAFT",
    )

    report = db_session.get(LabReportInstance, report_id)
    db_session.add(
        LabReportInstance(
            order_id=report.order_id,
            patient_id=own_patient.id,
            visit_id=own_visit.id,
            template_id=report.template_id,
            template_version_id=report.template_version_id,
            status="DRAFT",
            managed_release=True,
        )
    )
    db_session.commit()

    listed = client.get("/api/v1/lab/report-instances", headers=headers)
    assert listed.status_code == 200, listed.text
    assert {item["id"] for item in listed.json()} == {report_id}
    assert other_report["id"] != report_id

    report.status = "FINALIZED"
    report.finalized_at = datetime.now(UTC)
    db_session.commit()
    finalized = client.get(
        "/api/v1/lab/report-instances",
        headers=headers,
        params={
            "visit_ids": [own_visit.id],
            "patient_id": own_patient.id,
            "status": "FINALIZED",
        },
    )
    assert finalized.status_code == 200, finalized.text
    assert [item["id"] for item in finalized.json()] == [report_id]

    pdf_bytes = b"%PDF-1.4\n% SYNTHETIC workspace report\n%%EOF\n"
    monkeypatch.setattr(
        "app.api.v1.endpoints.lab_reporting.lab_report_pdf_service.render_report",
        lambda _report: pdf_bytes,
    )
    pdf = client.get(f"/api/v1/lab/report-instances/{report_id}/pdf", headers=headers)
    assert pdf.status_code == 200, pdf.text
    assert pdf.headers["content-type"] == "application/pdf"
    assert pdf.content == pdf_bytes


@pytest.mark.integration
def test_clinician_order_uses_existing_allocation_after_clinic_setup(
    client,
    db_session,
    admin_auth_headers,
    monkeypatch,
) -> None:
    from app.core.config import settings
    from app.models.lab import LabOrderTest
    from app.services.lab_reporting import LabReportingService
    from tests.unit.test_lab_managed_release import _approved_clinical_configuration

    monkeypatch.setattr(settings, "LAB_MANAGED_RELEASE_ENABLED", False)
    notify = Mock()
    monkeypatch.setattr(LabReportingService, "_emit_lab_new_study_notification", notify)
    user, doctor = _create_doctor_user(db_session, label="managed_order")
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    primary = _create_lab_user(db_session, label="primary_managed_order")
    substitute = _create_lab_user(db_session, label="sub_managed_order")
    _approved_clinical_configuration(db_session, primary, substitute)

    service = Service(code="L01", name="SYNTHETIC CBC", queue_tag="laboratory")
    db_session.add(service)
    db_session.flush()
    row = VisitService(
        visit_id=visit.id, service_id=service.id, code="L01", name="SYNTHETIC CBC"
    )
    db_session.commit()

    headers = {"Authorization": f"Bearer {_mint_access_token(user)}"}
    templates = client.get("/api/v1/lab/templates", headers=headers)
    assert templates.status_code == 200, templates.text
    template = next(item for item in templates.json() if item["code"] == "cbc_oak")
    payload = {
        "template_id": template["id"],
        "patient_id": patient.id,
        "visit_id": visit.id,
    }
    missing = client.post("/api/v1/lab/orders", headers=headers, json=payload)
    assert missing.status_code == 409
    assert "добавьте" in missing.json()["detail"]
    assert db_session.query(VisitService).filter_by(visit_id=visit.id).count() == 0

    db_session.add_all(
        [
            row,
            VisitService(
                visit_id=visit.id,
                service_id=service.id,
                code="L01",
                name="SYNTHETIC second CBC",
            ),
        ]
    )
    db_session.commit()
    ambiguous = client.post("/api/v1/lab/orders", headers=headers, json=payload)
    assert ambiguous.status_code == 409
    assert db_session.query(LabOrder).filter_by(visit_id=visit.id).count() == 0
    other = (
        db_session.query(VisitService)
        .filter(VisitService.visit_id == visit.id, VisitService.id != row.id)
        .one()
    )
    db_session.delete(other)
    db_session.commit()

    wrong_patient = _create_patient(db_session)
    denied = client.post(
        "/api/v1/lab/orders",
        headers=headers,
        json={**payload, "patient_id": wrong_patient.id},
    )
    assert denied.status_code == 409

    response = client.post("/api/v1/lab/orders", headers=headers, json=payload)
    assert response.status_code == 200, response.text
    report_id = response.json()["instance_id"]
    allocation = db_session.query(LabOrderTest).filter_by(visit_service_id=row.id).one()
    assert allocation.report_instance_id == report_id
    assert db_session.get(LabReportInstance, report_id).managed_release is True

    replay = client.post("/api/v1/lab/orders", headers=headers, json=payload)
    assert replay.status_code == 200, replay.text
    assert replay.json()["instance_id"] == report_id
    assert db_session.query(VisitService).filter_by(visit_id=visit.id).count() == 1
    assert db_session.query(LabOrder).filter_by(visit_id=visit.id).count() == 1
    assert notify.call_count == 1

    worklist = client.post(
        "/api/v1/lab/worklist/search",
        headers=admin_auth_headers,
        json={"view": "actionable"},
    )
    assert worklist.status_code == 200, worklist.text
    entry = next(
        item for item in worklist.json()["entries"] if item["visit_id"] == visit.id
    )
    assert entry["report_instance_id"] == report_id


@pytest.mark.integration
@pytest.mark.parametrize("role", ["Doctor", "cardio"])
def test_clinician_lab_orders_require_an_assigned_visit_and_an_active_doctor(
    client,
    db_session,
    role,
) -> None:
    user, doctor = _create_doctor_user(db_session, label="order_scope", role=role)
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    headers = {"Authorization": f"Bearer {_mint_access_token(user)}"}
    templates = client.get("/api/v1/lab/templates", headers=headers)
    assert templates.status_code == 200, templates.text
    template = next(item for item in templates.json() if item["code"] == "cbc_oak")
    payload = {"template_id": template["id"], "patient_id": patient.id}
    no_visit = client.post("/api/v1/lab/orders", headers=headers, json=payload)
    assert no_visit.status_code == 422, no_visit.text

    visit.doctor_id = None
    db_session.commit()
    unassigned = client.post(
        "/api/v1/lab/orders", headers=headers, json={**payload, "visit_id": visit.id}
    )
    assert unassigned.status_code == 403, unassigned.text

    visit.doctor_id = doctor.id
    doctor.active = False
    db_session.commit()
    inactive = client.post(
        "/api/v1/lab/orders", headers=headers, json={**payload, "visit_id": visit.id}
    )
    assert inactive.status_code == 403, inactive.text
    assert db_session.query(LabOrder).filter_by(patient_id=patient.id).count() == 0

    user.is_active = False
    db_session.commit()
    assert client.get("/api/v1/lab/templates", headers=headers).status_code == 403


@pytest.mark.integration
def test_lab_role_without_doctor_profile_reads_created_instance_and_pdf(
    client,
    db_session,
    registrar_user,
) -> None:
    """PR1: Lab создаёт бланк через POST (разрешено Admin/Lab), поэтому роль Lab
    без Doctor-профиля должна читать этот instance и его PDF. Doctor ownership
    guard остаётся для Doctor (см. test_doctor_lab_report_reads_...), остальные
    роли отсекаются зависимостью endpoint.

    PDF guard доказывается запросом по DRAFT-бланку: guard стоит до проверки
    статуса, поэтому Lab получает 409 (а не 403), и рендерер не вызывается.
    Энд-ту-энд 200 блокирует отдельный pre-existing дефект рендера
    (NameError _load_weasyprint_components в lab_report_pdf/_core.py, падает
    для всех ролей) — вне first-touch файлов PR1.
    """
    _doctor_user, doctor = _create_doctor_user(db_session, label="labstaff_visit")
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    lab_user = _create_lab_user(db_session, label="read")
    lab_headers = {"Authorization": f"Bearer {_mint_access_token(lab_user)}"}

    instance = _create_lab_report_instance(
        client,
        auth_headers=lab_headers,
        patient_id=patient.id,
        visit_id=visit.id,
    )

    detail_response = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}",
        headers=lab_headers,
    )
    assert detail_response.status_code == 200, detail_response.text

    # Guard is checked before the finalized-status gate and before rendering,
    # so a DRAFT instance must yield 409 (status gate), never 403 (RBAC).
    draft_pdf_response = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}/pdf",
        headers=lab_headers,
    )
    assert draft_pdf_response.status_code == 409, draft_pdf_response.text

    registrar_headers = {
        "Authorization": f"Bearer {_mint_access_token(registrar_user)}"
    }
    registrar_read = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}",
        headers=registrar_headers,
    )
    assert registrar_read.status_code == 403


@pytest.mark.integration
def test_doctor_emr_lab_reads_are_limited_to_own_patients(
    client,
    db_session,
) -> None:
    own_user, own_doctor = _create_doctor_user(db_session, label="emr_own")
    _other_user, other_doctor = _create_doctor_user(db_session, label="emr_other")
    own_patient = _create_patient(db_session)
    other_patient = _create_patient(db_session)
    own_visit = _create_visit(
        db_session,
        patient_id=own_patient.id,
        doctor_id=own_doctor.id,
    )
    other_visit = _create_visit(
        db_session,
        patient_id=other_patient.id,
        doctor_id=other_doctor.id,
    )
    own_result = _create_legacy_lab_result(
        db_session,
        patient_id=own_patient.id,
        visit_id=own_visit.id,
        test_code="hemoglobin",
        value="80",
    )
    _create_legacy_lab_result(
        db_session,
        patient_id=other_patient.id,
        visit_id=other_visit.id,
        test_code="hemoglobin",
        value="80",
    )
    doctor_headers = _doctor_headers(client, own_user)

    own_results = client.get(
        f"/api/v1/emr/lab/patients/{own_patient.id}/lab-results",
        headers=doctor_headers,
    )
    assert own_results.status_code == 200, own_results.text
    own_payload = own_results.json()
    assert own_payload["patient_id"] == own_patient.id
    assert {item["id"] for item in own_payload["results"]} == {own_result.id}

    own_abnormal_results = client.get(
        f"/api/v1/emr/lab/patients/{own_patient.id}/abnormal-lab-results",
        headers=doctor_headers,
    )
    assert own_abnormal_results.is_success, own_abnormal_results.text
    [historical] = own_abnormal_results.json()["abnormal_results"]
    assert historical["id"] == own_result.id and historical["value"] == "80"
    assert "deviation" in historical and "severity" in historical
    assert "source_instance_id" not in historical

    other_results = client.get(
        f"/api/v1/emr/lab/patients/{other_patient.id}/lab-results",
        headers=doctor_headers,
    )
    assert other_results.status_code == 403

    other_abnormal_results = client.get(
        f"/api/v1/emr/lab/patients/{other_patient.id}/abnormal-lab-results",
        headers=doctor_headers,
    )
    assert other_abnormal_results.status_code == 403

    other_trends = client.get(
        "/api/v1/emr/lab/lab-results/trends",
        params={"patient_id": other_patient.id, "test_type": "hemoglobin"},
        headers=doctor_headers,
    )
    assert other_trends.status_code == 403

    other_summary = client.get(
        "/api/v1/emr/lab/emr/123/lab-summary",
        params={"patient_id": other_patient.id},
        headers=doctor_headers,
    )
    assert other_summary.status_code == 403


@pytest.mark.integration
@pytest.mark.parametrize(
    ("value", "evaluation_status", "interpretation", "is_abnormal"),
    [
        ("<1", "not_evaluated", None, None),
        ("135", "evaluated", "critical", True),
        ("135", "evaluated", "high", True),
    ],
)
def test_emr_lab_uses_current_frozen_assessment_and_release_date(
    client, db_session, value, evaluation_status, interpretation, is_abnormal
) -> None:
    user, doctor = _create_doctor_user(db_session, label="exact_emr_release")
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    legacy = _create_legacy_lab_result(
        db_session,
        patient_id=patient.id,
        visit_id=visit.id,
        test_code="hemoglobin",
        value="130",
    )
    now = datetime.now(UTC).replace(microsecond=0)
    original_at = now - timedelta(days=45)
    released_at = now - timedelta(hours=1)
    order = LabOrder(patient_id=patient.id, visit_id=visit.id)
    template = LabReportTemplate(
        code=f"synthetic-emr-{_suffix()}",
        name="SYNTHETIC EMR parity",
        family="synthetic",
    )
    version = LabReportTemplateVersion(
        template=template,
        version_no=1,
        layout_preset="default",
        status="PUBLISHED",
        published_at=original_at,
    )
    db_session.add_all([order, version])
    db_session.flush()
    release_context = {
        "order_id": order.id,
        "visit_id": visit.id,
        "patient_id": patient.id,
        "template_id": template.id,
        "template_version_id": version.id,
    }
    original = LabReportInstance(
        **release_context, status="FINALIZED", finalized_at=original_at
    )
    db_session.add(original)
    db_session.flush()
    correction = LabReportInstance(
        **release_context,
        status="PRINTED",
        supersedes_instance_id=original.id,
        finalized_at=released_at,
    )
    db_session.add(correction)
    db_session.flush()
    projected = LabResult(
        order_id=order.id,
        test_code="hemoglobin",
        test_name="SYNTHETIC linked hemoglobin",
        value=value,
        unit="previous unit",
        ref_range="previous range",
        abnormal=False,
        source_instance_id=correction.id,
        source_root_instance_id=original.id,
        created_at=original_at,
    )
    db_session.add_all(
        [
            projected,
            LabReportValue(
                instance_id=original.id,
                field_key="hemoglobin",
                evaluation_snapshot={"status": "evaluated", "interpretation": "normal"},
            ),
            LabReportValue(
                instance_id=correction.id,
                field_key="hemoglobin",
                resolved_reference_text="SYNTHETIC current range",
                evaluation_snapshot={
                    "status": evaluation_status,
                    "interpretation": interpretation,
                    "unit": "g/L",
                },
            ),
        ]
    )
    db_session.commit()

    headers = _doctor_headers(client, user)
    response = client.get(
        f"/api/v1/emr/lab/patients/{patient.id}/lab-results",
        params={"date_from": (now - timedelta(days=2)).isoformat()},
        headers=headers,
    )
    assert response.is_success, response.text
    payload = response.json()
    rows = {row["id"]: row for row in payload["results"]}
    historical = rows[legacy.id]
    assert historical["is_abnormal"] is False
    assert "evaluation_status" not in historical
    linked = rows[projected.id]
    assert linked["value"] == value
    assert linked["unit"] == "g/L"
    assert linked["ref_range"] == "SYNTHETIC current range"
    assert linked["source_instance_id"] == correction.id
    assert linked["source_root_instance_id"] == original.id
    assert linked["supersedes_instance_id"] == original.id
    assert (
        datetime.fromisoformat(linked["released_at"]).replace(tzinfo=UTC) == released_at
    )
    assert linked["evaluation_status"] == evaluation_status
    assert linked["interpretation"] == interpretation
    assert linked["abnormal"] is is_abnormal and linked["is_abnormal"] is is_abnormal
    assert payload["abnormal_count"] == int(is_abnormal is True)

    response = client.get(
        f"/api/v1/emr/lab/patients/{patient.id}/abnormal-lab-results", headers=headers
    )
    assert response.is_success, response.text
    abnormal = response.json()
    assert abnormal["total_abnormal"] == int(is_abnormal is True)
    if is_abnormal:
        [finding] = abnormal["abnormal_results"]
        for key in (
            "id",
            "value",
            "unit",
            "ref_range",
            "evaluation_status",
            "interpretation",
            "source_instance_id",
            "source_root_instance_id",
            "supersedes_instance_id",
            "released_at",
        ):
            assert finding[key] == linked[key]
        severity = "critical" if interpretation == "critical" else "unknown"
        assert finding["severity"] == severity
        assert finding["deviation"] == {
            "deviation_percent": None,
            "deviation_type": "unknown",
        }
        assert abnormal["severity_groups"] == {severity: [finding]}
    else:
        assert abnormal["abnormal_results"] == []
        assert abnormal["severity_groups"] == {}

    emr = _create_emr(
        db_session,
        appointment_id=_create_appointment(
            db_session, patient_id=patient.id, doctor_id=doctor.id
        ).id,
    )
    response = client.get(
        f"/api/v1/emr/lab/emr/{emr.id}/lab-summary",
        params={"patient_id": patient.id},
        headers=headers,
    )
    assert response.is_success, response.text
    summary = response.json()["summary"]["summary"]
    assert summary["total_tests"] == 2
    assert summary["abnormal_count"] == int(is_abnormal is True)
    assert summary["recommendations"] == []

    response = client.get(
        "/api/v1/emr/lab/lab-results/trends",
        params={"patient_id": patient.id, "test_type": "hemoglobin"},
        headers=headers,
    )
    assert response.is_success, response.text
    trend = response.json()
    assert [point["value"] for point in trend["trend_data"]] == [value, "130"]
    assert trend["trend_data"][0] == {
        "date": released_at.date().isoformat(),
        "value": value,
        "unit": "g/L",
        "is_abnormal": is_abnormal,
        "normal_range": "SYNTHETIC current range",
    }
    assert trend["total_measurements"] == 2
    assert trend["trend_stats"] == {}


@pytest.mark.integration
@pytest.mark.parametrize(
    ("changed_context", "timing"),
    [
        ({}, "study_date"),
        ({}, "specimen_collection"),
        ({"analyte_code": "other-analyte"}, "study_date"),
        ({"unit_code": "other-unit"}, "study_date"),
        ({"material_code": "other-material"}, "study_date"),
        ({"method_code": "other-method"}, "study_date"),
        ({"method_code": None}, "study_date"),
        ({"status": "missing"}, "study_date"),
        ({"age_at_date": None}, "study_date"),
        ({"age_at_date": "invalid-date"}, "study_date"),
        ({"reference_date_source": "unsupported"}, "study_date"),
        ({"reference_date_source": "specimen_collection"}, "study_date"),
        ({}, "same_release_time"),
        ({}, "same_observation_date"),
        ({}, "older_study_corrected"),
    ],
)
def test_emr_lab_trends_only_aggregate_matching_numeric_observations(
    client, db_session, changed_context, timing
) -> None:
    user, doctor = _create_doctor_user(db_session, label="trend_exact")
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    now = datetime.now(UTC)
    order = LabOrder(patient_id=patient.id, visit_id=visit.id)
    template = LabReportTemplate(
        code=f"synthetic-trend-{_suffix()}", name="SYNTHETIC trend", family="synthetic"
    )
    version = LabReportTemplateVersion(
        template=template,
        version_no=1,
        layout_preset="default",
        status="PUBLISHED",
        published_at=now - timedelta(days=5),
    )
    db_session.add_all([order, version])
    db_session.flush()

    test_code = "synthetic-series"
    observations = [
        ("0", Decimal("0"), "numeric", "evaluated", "normal"),
        ("<1", Decimal("1"), "qualified_numeric", "not_evaluated", None),
        ("positive", None, "coded_qualitative", "evaluated", "positive"),
        ("8", Decimal("8"), "numeric", "evaluated", "high"),
    ]
    release_context = {
        "order_id": order.id,
        "visit_id": visit.id,
        "patient_id": patient.id,
        "template_id": template.id,
        "template_version_id": version.id,
        "status": "FINALIZED",
    }
    for index, (raw, numeric, kind, state, interpretation) in enumerate(observations):
        observation_time = now - timedelta(days=len(observations) - index)
        released_at = (
            now - timedelta(days=1)
            if timing == "same_release_time"
            else observation_time
        )
        reference_date = (
            (now - timedelta(days=len(observations))).date()
            if timing == "same_observation_date"
            else observation_time.date()
        )
        original = LabReportInstance(**release_context, finalized_at=released_at)
        db_session.add(original)
        db_session.flush()
        report = original
        snapshot = {
            "status": state,
            "interpretation": interpretation,
            "visible": True,
            "analyte_code": "synthetic-analyte",
            "unit": "mg/L",
            "unit_code": "synthetic-unit",
            "material_code": "synthetic-material",
            "method_code": "synthetic-method",
            "age_at_date": reference_date.isoformat(),
            "reference_date_source": (
                "specimen_collection"
                if timing == "specimen_collection"
                else "study_date"
            ),
        }
        if index == len(observations) - 1:
            snapshot.update(changed_context)
        result_payload = {"kind": kind}
        if kind == "qualified_numeric":
            result_payload["comparator"] = "lt"
        report_value = {
            "field_key": test_code,
            "value_numeric": numeric,
            "value_text": raw if numeric is None else None,
            "resolved_reference_text": "SYNTHETIC frozen reference",
            "evaluation_snapshot": snapshot,
            "result_payload": result_payload,
        }
        if timing == "older_study_corrected" and index == 0:
            db_session.add(LabReportValue(instance_id=original.id, **report_value))
            report = LabReportInstance(
                **release_context,
                finalized_at=now - timedelta(hours=1),
                supersedes_instance_id=original.id,
            )
            db_session.add(report)
            db_session.flush()
        db_session.add_all(
            [
                LabReportValue(instance_id=report.id, **report_value),
                LabResult(
                    order_id=order.id,
                    test_code=test_code,
                    test_name="SYNTHETIC trend result",
                    value=raw,
                    unit="previous unit",
                    ref_range="previous range",
                    source_instance_id=report.id,
                    source_root_instance_id=original.id,
                    created_at=released_at,
                ),
            ]
        )
    db_session.commit()

    response = client.get(
        "/api/v1/emr/lab/lab-results/trends",
        params={"patient_id": patient.id, "test_type": test_code, "period_days": 7},
        headers=_doctor_headers(client, user),
    )
    assert response.is_success, response.text
    trend = response.json()
    assert trend["patient_id"] == patient.id and trend["test_type"] == test_code
    assert trend["period_days"] == 7 and trend["total_measurements"] == 4
    expected_values = ["0", "<1", "positive", "8"]
    expected_assessments = [
        False,
        None,
        None,
        None if changed_context.get("status") == "missing" else True,
    ]
    if timing == "older_study_corrected":
        assert (
            trend["trend_data"][-1]["date"]
            == (now - timedelta(hours=1)).date().isoformat()
        )
        expected_values = ["<1", "positive", "8", "0"]
        expected_assessments = [None, None, True, False]
    assert [point["value"] for point in trend["trend_data"]] == expected_values
    assert [
        point["is_abnormal"] for point in trend["trend_data"]
    ] == expected_assessments
    assert {point["unit"] for point in trend["trend_data"]} == {"mg/L"}
    assert {point["normal_range"] for point in trend["trend_data"]} == {
        "SYNTHETIC frozen reference"
    }
    assert trend["trend_stats"] == (
        {}
        if changed_context or timing not in ("study_date", "specimen_collection")
        else {
            "min_value": 0,
            "max_value": 8,
            "avg_value": 4,
            "trend_direction": "increasing",
            "abnormal_percentage": 50,
        }
    )


@pytest.mark.integration
def test_doctor_emr_lab_integrate_is_limited_to_owned_emr_and_patient_results(
    client,
    db_session,
) -> None:
    own_user, own_doctor = _create_doctor_user(db_session, label="integrate_own")
    _other_user, other_doctor = _create_doctor_user(
        db_session,
        label="integrate_other",
    )
    own_patient = _create_patient(db_session)
    other_patient = _create_patient(db_session)
    own_visit = _create_visit(
        db_session,
        patient_id=own_patient.id,
        doctor_id=own_doctor.id,
    )
    other_visit = _create_visit(
        db_session,
        patient_id=other_patient.id,
        doctor_id=other_doctor.id,
    )
    own_emr = _create_emr(
        db_session,
        appointment_id=_create_appointment(
            db_session,
            patient_id=own_patient.id,
            doctor_id=own_doctor.id,
        ).id,
    )
    other_emr = _create_emr(
        db_session,
        appointment_id=_create_appointment(
            db_session,
            patient_id=other_patient.id,
            doctor_id=other_doctor.id,
        ).id,
    )
    own_result = _create_legacy_lab_result(
        db_session,
        patient_id=own_patient.id,
        visit_id=own_visit.id,
        test_code="hemoglobin",
        value="130",
    )
    other_result = _create_legacy_lab_result(
        db_session,
        patient_id=other_patient.id,
        visit_id=other_visit.id,
        test_code="glucose",
        value="7",
    )
    doctor_headers = _doctor_headers(client, own_user)

    own_response = client.post(
        f"/api/v1/emr/lab/emr/{own_emr.id}/integrate-lab-results",
        json=[own_result.id],
        headers=doctor_headers,
    )
    assert own_response.status_code == 200, own_response.text
    db_session.refresh(own_emr)
    assert own_emr.lab_results["hemoglobin"][0]["id"] == own_result.id

    foreign_emr_response = client.post(
        f"/api/v1/emr/lab/emr/{other_emr.id}/integrate-lab-results",
        json=[own_result.id],
        headers=doctor_headers,
    )
    assert foreign_emr_response.status_code == 403
    db_session.refresh(other_emr)
    assert other_emr.lab_results == {}

    foreign_result_response = client.post(
        f"/api/v1/emr/lab/emr/{own_emr.id}/integrate-lab-results",
        json=[other_result.id],
        headers=doctor_headers,
    )
    assert foreign_result_response.status_code == 403
    db_session.refresh(own_emr)
    assert "glucose" not in own_emr.lab_results


@pytest.mark.integration
def test_admin_emr_lab_integrate_rejects_cross_patient_result(
    client,
    auth_headers,
    db_session,
    test_doctor,
) -> None:
    own_patient = _create_patient(db_session)
    other_patient = _create_patient(db_session)
    own_visit = _create_visit(
        db_session,
        patient_id=own_patient.id,
        doctor_id=test_doctor.id,
    )
    other_visit = _create_visit(
        db_session,
        patient_id=other_patient.id,
        doctor_id=test_doctor.id,
    )
    own_emr = _create_emr(
        db_session,
        appointment_id=_create_appointment(
            db_session,
            patient_id=own_patient.id,
            doctor_id=test_doctor.id,
        ).id,
    )
    other_result = _create_legacy_lab_result(
        db_session,
        patient_id=other_patient.id,
        visit_id=other_visit.id,
        test_code="glucose",
        value="7",
    )
    own_result = _create_legacy_lab_result(
        db_session,
        patient_id=own_patient.id,
        visit_id=own_visit.id,
        test_code="hemoglobin",
        value="130",
    )

    foreign_result_response = client.post(
        f"/api/v1/emr/lab/emr/{own_emr.id}/integrate-lab-results",
        json=[other_result.id],
        headers=auth_headers,
    )
    assert foreign_result_response.status_code == 404
    db_session.refresh(own_emr)
    assert own_emr.lab_results == {}

    own_result_response = client.post(
        f"/api/v1/emr/lab/emr/{own_emr.id}/integrate-lab-results",
        json=[own_result.id],
        headers=auth_headers,
    )
    assert own_result_response.status_code == 200, own_result_response.text
    db_session.refresh(own_emr)
    assert own_emr.lab_results["hemoglobin"][0]["id"] == own_result.id
    assert "glucose" not in own_emr.lab_results


@pytest.mark.integration
def test_emr_lab_notify_doctor_rejects_cross_patient_result(
    client,
    auth_headers,
    db_session,
    test_doctor,
) -> None:
    own_patient = _create_patient(db_session)
    other_patient = _create_patient(db_session)
    other_visit = _create_visit(
        db_session,
        patient_id=other_patient.id,
        doctor_id=test_doctor.id,
    )
    other_result = _create_legacy_lab_result(
        db_session,
        patient_id=other_patient.id,
        visit_id=other_visit.id,
        test_code="glucose",
        value="7",
    )

    response = client.post(
        f"/api/v1/emr/lab/lab-results/{other_result.id}/notify-doctor",
        params={"patient_id": own_patient.id, "doctor_id": test_doctor.id},
        headers=auth_headers,
    )

    assert response.status_code == 403


@pytest.mark.integration
def test_doctor_emr_lab_notify_doctor_is_limited_to_owned_patient(
    client,
    db_session,
) -> None:
    own_user, own_doctor = _create_doctor_user(db_session, label="notify_own")
    _other_user, other_doctor = _create_doctor_user(
        db_session,
        label="notify_other",
    )
    own_patient = _create_patient(db_session)
    other_patient = _create_patient(db_session)
    own_visit = _create_visit(
        db_session,
        patient_id=own_patient.id,
        doctor_id=own_doctor.id,
    )
    other_visit = _create_visit(
        db_session,
        patient_id=other_patient.id,
        doctor_id=other_doctor.id,
    )
    own_result = _create_legacy_lab_result(
        db_session,
        patient_id=own_patient.id,
        visit_id=own_visit.id,
        test_code="hemoglobin",
        value="130",
    )
    other_result = _create_legacy_lab_result(
        db_session,
        patient_id=other_patient.id,
        visit_id=other_visit.id,
        test_code="glucose",
        value="7",
    )
    doctor_headers = _doctor_headers(client, own_user)

    own_response = client.post(
        f"/api/v1/emr/lab/lab-results/{own_result.id}/notify-doctor",
        params={"patient_id": own_patient.id, "doctor_id": own_doctor.id},
        headers=doctor_headers,
    )
    assert own_response.status_code == 200, own_response.text
    assert own_response.json()["notification"]["result_id"] == own_result.id

    foreign_result_response = client.post(
        f"/api/v1/emr/lab/lab-results/{other_result.id}/notify-doctor",
        params={"patient_id": other_patient.id, "doctor_id": own_doctor.id},
        headers=doctor_headers,
    )
    assert foreign_result_response.status_code == 403

    wrong_doctor_response = client.post(
        f"/api/v1/emr/lab/lab-results/{own_result.id}/notify-doctor",
        params={"patient_id": own_patient.id, "doctor_id": other_doctor.id},
        headers=doctor_headers,
    )
    assert wrong_doctor_response.status_code == 403


@pytest.mark.integration
def test_lab_template_resolution_api_restricts_template_choices(
    client, auth_headers, db_session, test_patient, test_visit
):
    lab_service = Service(
        code="lab_oam",
        service_code="L25",
        name="Общий анализ мочи",
        active=True,
        requires_doctor=False,
        queue_tag="laboratory",
        is_consultation=False,
    )
    db_session.add(lab_service)
    db_session.flush()
    db_session.add(
        VisitService(
            visit_id=test_visit.id,
            service_id=lab_service.id,
            code="L25",
            name=lab_service.name,
            qty=1,
        )
    )
    db_session.commit()

    resolution_response = client.post(
        "/api/v1/lab/template-resolutions/resolve",
        headers=auth_headers,
        json={"patient_id": test_patient.id, "visit_id": test_visit.id},
    )
    assert resolution_response.status_code == 200
    resolution = resolution_response.json()
    assert resolution["resolution_mode"] == "mapped"
    assert resolution["service_codes"] == ["L25"]
    assert resolution["matched_service_codes"] == ["L25"]
    assert resolution["unmapped_service_codes"] == []
    assert [item["code"] for item in resolution["allowed_templates"]] == [
        "urinalysis_oam"
    ]
    assert resolution["default_template"]["code"] == "urinalysis_oam"

    templates_response = client.get("/api/v1/lab/templates", headers=auth_headers)
    assert templates_response.status_code == 200
    templates = templates_response.json()
    cbc_template = next(
        template for template in templates if template["code"] == "cbc_oak"
    )
    oam_template = next(
        template for template in templates if template["code"] == "urinalysis_oam"
    )

    rejected_response = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        json={
            "patient_id": test_patient.id,
            "visit_id": test_visit.id,
            "template_id": cbc_template["id"],
        },
    )
    assert rejected_response.status_code == 409
    assert "not allowed" in rejected_response.json()["detail"]

    allowed_response = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        json={
            "patient_id": test_patient.id,
            "visit_id": test_visit.id,
            "template_id": oam_template["id"],
        },
    )
    assert allowed_response.status_code == 200
    assert allowed_response.json()["template"]["code"] == "urinalysis_oam"


@pytest.mark.integration
def test_lab_template_resolution_api_maps_real_catalog_code_l01_to_cbc(
    client, auth_headers, test_patient
):
    resolution_response = client.post(
        "/api/v1/lab/template-resolutions/resolve",
        headers=auth_headers,
        json={"patient_id": test_patient.id, "service_codes": ["L01"]},
    )
    assert resolution_response.status_code == 200
    resolution = resolution_response.json()
    assert resolution["resolution_mode"] == "mapped"
    assert resolution["service_codes"] == ["L01"]
    assert resolution["matched_service_codes"] == ["L01"]
    assert resolution["unmapped_service_codes"] == []
    assert [item["code"] for item in resolution["allowed_templates"]] == ["cbc_oak"]
    assert resolution["default_template"]["code"] == "cbc_oak"


@pytest.mark.integration
def test_lab_template_resolution_api_maps_live_glucose_code_l11_to_glucose_panel(
    client, auth_headers, test_patient
):
    resolution_response = client.post(
        "/api/v1/lab/template-resolutions/resolve",
        headers=auth_headers,
        json={"patient_id": test_patient.id, "service_codes": ["L11"]},
    )
    assert resolution_response.status_code == 200
    resolution = resolution_response.json()
    assert resolution["resolution_mode"] == "mapped"
    assert resolution["service_codes"] == ["L11"]
    assert resolution["matched_service_codes"] == ["L11"]
    assert resolution["unmapped_service_codes"] == []
    assert [item["code"] for item in resolution["allowed_templates"]] == [
        "glucose_panel"
    ]
    assert resolution["default_template"]["code"] == "glucose_panel"


@pytest.mark.integration
def test_lab_template_resolution_api_maps_vitamin_d_hba1c_and_testosterone(
    client, auth_headers, test_patient
):
    expectations = {
        "L23": "vitamin_d_panel",
        "L24": "hba1c_panel",
        "L54": "testosterone_panel",
    }

    for service_code, template_code in expectations.items():
        resolution_response = client.post(
            "/api/v1/lab/template-resolutions/resolve",
            headers=auth_headers,
            json={"patient_id": test_patient.id, "service_codes": [service_code]},
        )
        assert resolution_response.status_code == 200
        resolution = resolution_response.json()
        assert resolution["resolution_mode"] == "mapped"
        assert resolution["service_codes"] == [service_code]
        assert resolution["matched_service_codes"] == [service_code]
        assert resolution["unmapped_service_codes"] == []
        assert [item["code"] for item in resolution["allowed_templates"]] == [
            template_code
        ]
        assert resolution["default_template"]["code"] == template_code


@pytest.mark.integration
def test_lab_report_instance_api_resolves_visit_from_appointment_context(
    client, auth_headers, db_session, test_patient, test_doctor
):
    appointment = Appointment(
        patient_id=test_patient.id,
        doctor_id=test_doctor.id,
        appointment_date=date.today(),
        appointment_time="11:30",
        status="scheduled",
        services=["L24"],
    )
    db_session.add(appointment)
    db_session.commit()
    db_session.refresh(appointment)

    templates_response = client.get("/api/v1/lab/templates", headers=auth_headers)
    assert templates_response.status_code == 200
    templates = templates_response.json()
    hba1c_template = next(
        template for template in templates if template["code"] == "hba1c_panel"
    )

    instance_response = client.post(
        "/api/v1/lab/report-instances",
        headers=auth_headers,
        json={
            "patient_id": test_patient.id,
            "appointment_id": appointment.id,
            "template_id": hba1c_template["id"],
            "service_codes": ["L24"],
        },
    )
    assert instance_response.status_code == 200
    instance = instance_response.json()
    assert instance["visit_id"] is not None
    assert instance["template"]["code"] == "hba1c_panel"


@pytest.mark.integration
def test_legacy_lab_contract_is_not_published(client, auth_headers):
    openapi_response = client.get("/openapi.json")
    assert openapi_response.status_code == 200
    paths = openapi_response.json()["paths"]

    legacy_paths = {
        "/api/v1/lab",
        "/api/v1/lab/{req_id}",
        "/api/v1/lab/requests",
        "/api/v1/lab/requests/{req_id}",
        "/api/v1/lab/tests",
        "/api/v1/lab/results",
        "/api/v1/lab/reports",
        "/api/v1/lab/reference-ranges",
        "/api/v1/lab/equipment",
    }
    assert legacy_paths.isdisjoint(paths.keys())

    for route in (
        "/api/v1/lab",
        "/api/v1/lab/requests",
        "/api/v1/lab/tests",
        "/api/v1/lab/results",
        "/api/v1/lab/reports",
        "/api/v1/lab/reference-ranges",
        "/api/v1/lab/equipment",
    ):
        response = client.get(route, headers=auth_headers)
        assert response.status_code == 404


@pytest.mark.parametrize("role", ["Admin", "Lab"])
def test_create_lab_order_endpoint_resolves_published_version(
    client,
    auth_headers,
    db_session,
    test_patient,
    role,
):
    """Regression: POST /api/v1/lab/orders used to 500 on two ghost lookups.

    The endpoint read template.published_version_id (attribute does not exist
    on LabReportTemplate) and called service.get_template_version (method does
    not exist on LabReportingService). Published-version resolution must go
    through template.versions, and the version fetch through the repository.
    """
    headers = auth_headers
    if role == "Lab":
        lab_user = _create_lab_user(db_session, label="workspace_order")
        headers = {"Authorization": f"Bearer {_mint_access_token(lab_user)}"}
    templates_response = client.get("/api/v1/lab/templates", headers=headers)
    assert templates_response.status_code == 200
    cbc_template = next(
        template
        for template in templates_response.json()
        if template["code"] == "cbc_oak"
    )

    response = client.post(
        "/api/v1/lab/orders",
        headers=headers,
        json={
            "template_id": cbc_template["id"],
            "patient_id": test_patient.id,
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["instance_id"] > 0
    assert body["patient_id"] == test_patient.id
    assert body["visit_id"] is None
    assert body["template_name"]
    assert body["status"]


@pytest.mark.integration
def test_bulk_values_optimistic_locking_bumps_token_and_rejects_stale(
    client,
    auth_headers,
    db_session,
    test_patient,
    test_visit,
):
    """The server version is exact down to microseconds and advances on save."""
    instance = _create_lab_report_instance(
        client,
        auth_headers=auth_headers,
        patient_id=test_patient.id,
        visit_id=test_visit.id,
    )
    row = (
        db_session.query(LabReportInstance)
        .filter(LabReportInstance.id == instance["id"])
        .one()
    )
    baseline = datetime(2026, 9, 20, 8, 15, 30, 123456, tzinfo=UTC)
    row.updated_at = baseline
    db_session.commit()

    def _parse_token(token: str) -> datetime:
        parsed = datetime.fromisoformat(token.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=UTC)
        return parsed.astimezone(UTC)

    def _bulk_save(expected_token: str, value: str):
        return client.post(
            f"/api/v1/lab/report-instances/{instance['id']}/bulk-values"
            f"?expected_updated_at={quote(expected_token, safe='')}",
            headers=auth_headers,
            json=[{"field_key": "wbc", "value_text": value}],
        )

    # The same instant in a non-UTC offset, including all six microsecond
    # digits, must compare equal after timezone normalization.
    equivalent_offset_token = baseline.astimezone(
        timezone(timedelta(hours=5))
    ).isoformat()
    first = _bulk_save(equivalent_offset_token, "5.2")
    assert first.status_code == 200, first.text
    token_first = first.json()["instance"]["updated_at"]
    first_dt = _parse_token(token_first)
    assert first_dt > baseline

    # A token only 500 microseconds behind is still stale. The previous
    # one-second tolerance silently allowed exactly this lost-update window.
    stale_token = (first_dt - timedelta(microseconds=500)).isoformat()
    stale = _bulk_save(stale_token, "9.9")
    assert stale.status_code == 409, stale.text

    malformed = _bulk_save("not-a-version", "9.8")
    assert malformed.status_code == 400, malformed.text

    unchanged = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}",
        headers=auth_headers,
    )
    assert unchanged.status_code == 200, unchanged.text
    unchanged_wbc = next(
        field
        for section in unchanged.json()["sections"]
        for field in section["fields"]
        if field["field_key"] == "wbc"
    )
    assert unchanged_wbc["value_text"] == "5.2"

    # A fresh exact token remains accepted and must advance monotonically
    # even though the instance is already IN_PROGRESS.
    second = _bulk_save(token_first, "5.4")
    assert second.status_code == 200, second.text
    token_second = second.json()["instance"]["updated_at"]
    assert _parse_token(token_second) > first_dt

    fresh = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}",
        headers=auth_headers,
    )
    assert fresh.status_code == 200, fresh.text
    wbc_field = next(
        field
        for section in fresh.json()["sections"]
        for field in section["fields"]
        if field["field_key"] == "wbc"
    )
    assert (
        wbc_field["value_text"] == "5.4"
    ), "stale or malformed saves must not overwrite the accepted value"


@pytest.mark.integration
def test_draft_request_id_binds_each_operation_to_its_actor_payload_and_version(
    client,
    auth_headers,
    db_session,
    test_patient,
    test_visit,
    test_doctor_user,
):
    instance = _create_lab_report_instance(
        client,
        auth_headers=auth_headers,
        patient_id=test_patient.id,
        visit_id=test_visit.id,
    )
    route = f"/api/v1/lab/report-instances/{instance['id']}"
    request_id = str(uuid4())
    original_params = {
        "draft_request_id": request_id,
        "expected_updated_at": instance["updated_at"],
    }
    metadata = {"study_date": "2026-09-21"}

    def report_with_normalized_version(report):
        # SQLite drops timezone information on reload. PostgreSQL separately
        # proves the replay returns the exact persisted version.
        version = datetime.fromisoformat(report["updated_at"])
        if version.tzinfo is None:
            version = version.replace(tzinfo=UTC)
        return {**report, "updated_at": version.astimezone(UTC)}

    malformed = client.put(
        route,
        params={**original_params, "draft_request_id": "invalid"},
        headers=auth_headers,
        json=metadata,
    )
    assert malformed.status_code == 422, malformed.text
    unversioned = client.put(
        route,
        params={"draft_request_id": request_id},
        headers=auth_headers,
        json=metadata,
    )
    assert unversioned.status_code == 400, unversioned.text

    first = client.put(
        route, params=original_params, headers=auth_headers, json=metadata
    )
    assert first.status_code == 200, first.text
    replay = client.put(
        route, params=original_params, headers=auth_headers, json=metadata
    )
    assert replay.status_code == 200, replay.text
    assert report_with_normalized_version(
        replay.json()
    ) == report_with_normalized_version(first.json())

    lab_user = _create_lab_user(db_session, label="other_replay_actor")
    other_actor = {"Authorization": f"Bearer {_mint_access_token(lab_user)}"}
    cannot_replay = client.put(
        route, params=original_params, headers=other_actor, json=metadata
    )
    assert cannot_replay.status_code == 409, cannot_replay.text
    doctor = {"Authorization": f"Bearer {_mint_access_token(test_doctor_user)}"}
    forbidden = client.put(route, params=original_params, headers=doctor, json=metadata)
    assert forbidden.status_code == 403, forbidden.text

    current_params = {
        **original_params,
        "expected_updated_at": first.json()["updated_at"],
    }
    rebound = client.put(
        route,
        params=current_params,
        headers=auth_headers,
        json={"study_date": "2026-09-22"},
    )
    assert rebound.status_code == 409, rebound.text
    bulk = client.post(
        f"{route}/bulk-values",
        params=current_params,
        headers=auth_headers,
        json=[{"field_key": "wbc", "value_text": "5.2"}],
    )
    assert bulk.status_code == 200, bulk.text
    assert bulk.json()["updated_field_keys"] == ["wbc"]

    superseded = client.put(
        route, params=original_params, headers=auth_headers, json=metadata
    )
    assert superseded.status_code == 409, superseded.text
    latest = client.get(route, headers=auth_headers)
    assert latest.status_code == 200, latest.text
    assert report_with_normalized_version(
        latest.json()
    ) == report_with_normalized_version(bulk.json()["instance"])


@pytest.mark.integration
def test_instance_update_advances_token_monotonically(
    client,
    auth_headers,
    test_patient,
    test_visit,
):
    """Signer/branding edits use the same exact server-version contract."""
    instance = _create_lab_report_instance(
        client,
        auth_headers=auth_headers,
        patient_id=test_patient.id,
        visit_id=test_visit.id,
    )

    first = client.put(
        f"/api/v1/lab/report-instances/{instance['id']}"
        f"?expected_updated_at={quote(instance['updated_at'], safe='')}",
        headers=auth_headers,
        json={"signer_snapshot": {"lab_technician_name": "SYNTHETIC A"}},
    )
    assert first.status_code == 200, first.text
    first_body = first.json()
    assert first_body["signer_snapshot"]["lab_technician_name"] == "SYNTHETIC A"

    second = client.put(
        f"/api/v1/lab/report-instances/{instance['id']}"
        f"?expected_updated_at={quote(first_body['updated_at'], safe='')}",
        headers=auth_headers,
        json={"branding_snapshot": {"clinic_name": "SYNTHETIC Clinic"}},
    )
    assert second.status_code == 200, second.text

    def _as_utc(value: str) -> datetime:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return (parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)).astimezone(UTC)

    assert _as_utc(first_body["updated_at"]) > _as_utc(instance["updated_at"])
    assert _as_utc(second.json()["updated_at"]) > _as_utc(first_body["updated_at"])


@pytest.mark.integration
def test_lab_queue_today_preserves_distinct_sources_and_only_issued_tickets(
    client, auth_headers, monkeypatch
):
    from app.api.v1.endpoints import registrar_integration as ri

    entries = [
        {"id": 42, "record_kind": "online_queue", "patient_id": 1, "visit_id": 80,
         "number": 17, "queue_entry_id": 42, "payment_status": "partial"},
        {"id": 42, "record_kind": "visit", "patient_id": 2, "visit_id": 42,
         "number": None, "queue_entry_id": None, "payment_status": "pending"},
        {"id": 42, "record_kind": "appointment", "patient_id": 3,
         "appointment_id": 42, "payment_status": "reconciliation_required"},
    ]
    monkeypatch.setattr(ri, "get_today_queues_page", lambda **kwargs: {
        "queues": [{"specialty": "lab", "entries": entries}],
        "total_entries": len(entries),
    })
    response = client.get("/api/v1/lab/queue/today", headers=auth_headers)
    assert response.status_code == 200
    rows = response.json()["entries"]
    assert [
        (r["record_kind"], r["id"], r["patient_id"], r["visit_id"], r["appointment_id"],
         r["queue_entry_id"], r["queue_number"], r["payment_status"])
        for r in rows
    ] == [
        ("online_queue", 42, 1, 80, None, 42, 17, "partial"),
        ("visit", 42, 2, 42, None, None, None, "pending"),
        ("appointment", 42, 3, None, 42, None, None, "reconciliation_required"),
    ]


@pytest.mark.integration
def test_lab_queue_today_paginates_honestly(client, auth_headers, monkeypatch):
    """PR7: total — весь день (до слайса), entries — только запрошенный
    slice; порядок registrar не меняется. Фасад принимает limit/offset
    и обязан их применять (раньше параметры игнорировались, а total
    был длиной возвращённого slice)."""
    from app.api.v1.endpoints import registrar_integration as ri

    entries = [
        {"id": i, "patient_name": f"Синтетический пациент {i}", "status": "waiting"}
        for i in range(1, 121)
    ]
    fake_payload = {
        "queues": [{"specialty": "lab", "entries": entries}],
        "date": "2026-09-19",
        "timezone": "Asia/Tashkent",
    }
    delegated_windows = []

    def fake_get_today_queues_page(**kwargs):
        delegated_windows.append((kwargs["limit"], kwargs["offset"]))
        start = kwargs["offset"]
        stop = start + kwargs["limit"]
        return {
            **fake_payload,
            "queues": [
                {
                    **fake_payload["queues"][0],
                    "entries": entries[start:stop],
                }
            ],
            "total_entries": len(entries),
        }

    monkeypatch.setattr(ri, "get_today_queues_page", fake_get_today_queues_page)

    page2 = client.get(
        "/api/v1/lab/queue/today?limit=50&offset=50", headers=auth_headers
    )
    assert page2.status_code == 200, page2.text
    body = page2.json()
    assert body["total"] == 120, "total must be the whole day, not the slice"
    assert len(body["entries"]) == 50
    assert body["entries"][0]["id"] == 51
    assert body["entries"][-1]["id"] == 100

    page3 = client.get(
        "/api/v1/lab/queue/today?limit=50&offset=100", headers=auth_headers
    )
    assert page3.status_code == 200, page3.text
    body3 = page3.json()
    assert body3["total"] == 120
    assert len(body3["entries"]) == 20
    assert body3["entries"][0]["id"] == 101

    # Порядок внутри slice — канонический порядок registrar (без пересорт).
    page1 = client.get(
        "/api/v1/lab/queue/today?limit=50&offset=0", headers=auth_headers
    )
    body1 = page1.json()
    assert [e["id"] for e in body1["entries"]] == list(range(1, 51))
    assert delegated_windows == [(50, 50), (50, 100), (50, 0)]


def test_registrar_lab_queue_page_bounds_enrichment_after_global_dedup(monkeypatch):
    """The lab window is selected after canonical ordering/global dedup but
    before report, patient, service, metadata, and payment enrichment."""
    from app.api.v1.endpoints.registrar_integration import _today_queues as today_queues

    def _entry(entry_id: int, minute: int) -> dict:
        return {
            "type": "online_queue",
            "data": SimpleNamespace(id=entry_id, payment_processed_at=None),
            "created_at": datetime(2026, 9, 20, 8, minute),
            "queue_time": datetime(2026, 9, 20, 8, minute),
        }

    ecg_by_legacy_name_only = SimpleNamespace(
        queue_tag=None,
        name="Synthetic ECG compatibility label",
        code="ecg",
    )
    page_ecg_services_count, page_non_ecg_services_count = (
        today_queues._count_serializer_visible_visit_services([ecg_by_legacy_name_only])
    )
    assert (page_ecg_services_count, page_non_ecg_services_count) == (0, 1)
    current_cardiology_branch_is_serializable = (
        today_queues._serializer_will_emit_visit(
            filter_services=True,
            ecg_only=False,
            ecg_count=page_ecg_services_count,
            non_ecg_count=page_non_ecg_services_count,
        )
    )
    assert current_cardiology_branch_is_serializable is True
    # Legacy ECG-name detection can create an ECG wrapper even when the
    # exact queue_tag serializer has no ECG service to put in that slice.
    ecg_branch_is_serializable = today_queues._serializer_will_emit_visit(
        filter_services=True,
        ecg_only=True,
        ecg_count=page_ecg_services_count,
        non_ecg_count=page_non_ecg_services_count,
    )
    assert ecg_branch_is_serializable is False
    skipped_visit = {
        "type": "visit",
        "data": SimpleNamespace(id=99),
        "created_at": datetime(2026, 9, 20, 8, 0),
        "queue_time": datetime(2026, 9, 20, 8, 0),
        "_page_serializable": ecg_branch_is_serializable,
    }

    queues_by_specialty = {
        "lab": {
            "entries": [skipped_visit, _entry(3, 3), _entry(1, 1), _entry(2, 2)],
            "doctor": None,
            "doctor_id": None,
            "doctors": {},
        },
        "laboratory": {
            "entries": [_entry(2, 0), _entry(4, 4), _entry(5, 5)],
            "doctor": None,
            "doctor_id": None,
            "doctors": {},
        },
    }
    summarized_ids = []
    enriched_ids = []
    metadata_indexes = []

    def fake_collect_summaries(*, db, queues_by_specialty, department_filter):
        del db, department_filter
        summarized_ids.extend(
            entry["data"].id
            for queue in queues_by_specialty.values()
            for entry in queue["entries"]
        )
        return {}, True

    def fake_process_online_queue_entry(*, entry_data, **kwargs):
        del kwargs
        enriched_ids.append(entry_data.id)
        return {
            "record_id": entry_data.id,
            "patient_id": entry_data.id,
            "patient_name": f"P{entry_data.id}",
            "phone": "",
            "patient_birth_year": None,
            "address": None,
            "entry_status": "waiting",
            "source": "desk",
            "discount_mode": "none",
            "visit_time": None,
            "services": [],
            "service_codes": [],
            "service_details": [],
            "total_cost": 0,
        }

    monkeypatch.setattr(
        today_queues, "_collect_lab_report_summaries", fake_collect_summaries
    )
    monkeypatch.setattr(
        today_queues, "_process_online_queue_entry", fake_process_online_queue_entry
    )
    monkeypatch.setattr(
        today_queues,
        "_process_visit_entry",
        lambda **kwargs: pytest.fail("non-serializable visit reached enrichment"),
    )

    def fake_resolve_queue_entry_metadata(**kwargs):
        metadata_indexes.append(kwargs["idx"])
        return kwargs["entry_data"].id, None, None

    monkeypatch.setattr(
        today_queues,
        "_resolve_queue_entry_metadata",
        fake_resolve_queue_entry_metadata,
    )
    monkeypatch.setattr(
        today_queues, "_resolve_entry_department", lambda **kwargs: (None, None)
    )
    monkeypatch.setattr(
        today_queues, "_resolve_payment_truth", lambda *args, **kwargs: ("unpaid", None)
    )
    monkeypatch.setattr(
        today_queues, "_registrar_available_actions", lambda **kwargs: []
    )
    monkeypatch.setattr(
        today_queues,
        "_serialize_queue_entry",
        lambda **kwargs: {"id": kwargs["record_id"]},
    )
    monkeypatch.setattr(
        today_queues,
        "_build_queue_payload",
        lambda *, queue_data, specialty, queue_number, entries: {
            "specialty": specialty,
            "queue_number": queue_number,
            "entries": entries,
        },
    )

    result, total = today_queues._build_queue_result_page(
        db=SimpleNamespace(info={}),
        current_user=SimpleNamespace(role="Lab", roles=[]),
        queues_by_specialty=queues_by_specialty,
        department_filter={"lab", "laboratory"},
        today=date(2026, 9, 20),
        limit=2,
        offset=2,
    )

    assert total == 5
    assert summarized_ids == [3, 4]
    assert enriched_ids == [3, 4]
    assert metadata_indexes == [3, 1]
    # The stub rows have no queue, visit or appointment links.
    missing_metadata = {
        "opened_at": None,
        "queue_status": None,
        "visit_status": None,
        "appointment_status": None,
        "queue_cabinet": None,
    }
    assert result == [
        {
            "specialty": "lab",
            "queue_number": 1,
            "entries": [{"id": 3, **missing_metadata}],
        },
        {
            "specialty": "laboratory",
            "queue_number": 2,
            "entries": [{"id": 4, **missing_metadata}],
        },
    ]


# =============================================================================
# PR 8 (codex-lab-workflow-hardening-plan): server-rendered PDF preview.
#
# Два сценария (план, PR 8):
#   1. Template preview — синтетические placeholder values, никаких данных
#      реального пациента: GET /lab/template-versions/{version_id}/preview.
#   2. Draft report preview — текущие сохранённые значения конкретного
#      instance, доступ только Admin/Lab: GET /lab/report-instances/{id}/preview.
#
# Инварианты: Content-Disposition: inline; watermark «Черновик» для
# неутверждённого результата; preview не вызывает mark-printed, уведомление
# или финализацию; renderer тот же, что у финального PDF
# (lab_report_pdf_service.render_report).
# =============================================================================


def _patch_render_spy(captured: dict):
    """Подменяет render_report singleton'а лабораторного PDF-сервиса,
    чтобы запечатлеть контекст рендера (watermark/patient/placeholders)
    и вернуть синтетические PDF-байты без реального рендера."""
    from app.api.v1.endpoints import lab_reporting as lab_reporting_module

    service = lab_reporting_module.lab_report_pdf_service
    original = service.render_report

    def _spy(context):
        captured.clear()
        captured.update(context)
        return b"%PDF-synthetic-preview"

    service.render_report = _spy
    return service, original


@pytest.mark.integration
def test_draft_report_preview_renders_saved_values_inline_for_lab(
    client,
    db_session,
) -> None:
    """Draft preview: Lab открывает серверный A4-рендер сохранённых значений
    без утверждения. inline + no-store; никаких побочных эффектов."""
    _doctor_user, doctor = _create_doctor_user(db_session, label="preview_visit")
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    lab_user = _create_lab_user(db_session, label="preview")
    lab_headers = {"Authorization": f"Bearer {_mint_access_token(lab_user)}"}

    instance = _create_lab_report_instance(
        client,
        auth_headers=lab_headers,
        patient_id=patient.id,
        visit_id=visit.id,
    )
    invalid_numeric = client.post(
        f"/api/v1/lab/report-instances/{instance['id']}/bulk-values",
        headers=lab_headers,
        json=[{"field_key": "hgb", "value_text": "SYNTHETIC_INVALID_NUMBER"}],
    )
    assert invalid_numeric.status_code == 400
    bulk_response = client.post(
        f"/api/v1/lab/report-instances/{instance['id']}/bulk-values",
        headers=lab_headers,
        json=[{"field_key": "hgb", "value_text": "123.45"}],
    )
    assert bulk_response.status_code == 200, bulk_response.text
    # bulk-values переводит бланк DRAFT -> IN_PROGRESS (существующая
    # семантика); preview-контракт проверяет неизменность статуса.
    status_before_preview = bulk_response.json()["instance"]["status"]

    preview_response = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}/preview",
        headers=lab_headers,
    )
    assert preview_response.status_code == 200, preview_response.text
    assert preview_response.headers["content-type"] == "application/pdf"
    assert "inline" in preview_response.headers["content-disposition"]
    assert (
        f"lab-report-{instance['id']}-preview.pdf"
        in preview_response.headers["content-disposition"]
    )
    assert preview_response.headers.get("cache-control") == "private, no-store"
    assert preview_response.content.startswith(b"%PDF")

    # Preview не мутирует instance: статус, таймстемпы и actions не меняются.
    detail_response = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}",
        headers=lab_headers,
    )
    assert detail_response.status_code == 200
    detail = detail_response.json()
    assert detail["status"] == status_before_preview
    assert detail["printed_at"] is None
    assert detail["finalized_at"] is None
    assert "preview" in detail["available_actions"]
    assert detail["can_preview"] is True
    assert detail["can_print"] is False


@pytest.mark.integration
def test_draft_report_preview_passes_watermark_and_saved_values(
    client,
    db_session,
) -> None:
    """Контекст рендера preview: watermark «Черновик» для DRAFT; значения —
    сохранённые на сервере (bulk-values), а не клиентский unsaved draft."""
    _doctor_user, doctor = _create_doctor_user(db_session, label="wm_visit")
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    lab_user = _create_lab_user(db_session, label="wm")
    lab_headers = {"Authorization": f"Bearer {_mint_access_token(lab_user)}"}

    instance = _create_lab_report_instance(
        client,
        auth_headers=lab_headers,
        patient_id=patient.id,
        visit_id=visit.id,
    )
    bulk_response = client.post(
        f"/api/v1/lab/report-instances/{instance['id']}/bulk-values",
        headers=lab_headers,
        json=[{"field_key": "hgb", "value_text": "≥135,25"}],
    )
    assert bulk_response.status_code == 200, bulk_response.text

    captured: dict = {}
    service, original = _patch_render_spy(captured)
    try:
        preview_response = client.get(
            f"/api/v1/lab/report-instances/{instance['id']}/preview",
            headers=lab_headers,
        )
    finally:
        service.render_report = original
    assert preview_response.status_code == 200, preview_response.text
    assert captured.get("watermark_text") == "Черновик"
    rendered_values = [
        field
        for section in captured.get("sections") or []
        for field in section.get("fields") or []
        if field.get("field_key") == "hgb"
    ]
    assert rendered_values and rendered_values[0]["value_display"] == "≥135.25"
    assert rendered_values[0]["comparator"] == "gte"

    # The PDF contract needs an immutable synthetic source state. Clinical
    # release authorization is covered by the managed workflow tests.
    report = db_session.get(LabReportInstance, instance["id"])
    report.status = "FINALIZED"
    report.finalized_at = datetime.now(UTC)
    db_session.commit()
    captured.clear()
    service, original = _patch_render_spy(captured)
    try:
        finalized_preview = client.get(
            f"/api/v1/lab/report-instances/{instance['id']}/preview",
            headers=lab_headers,
        )
    finally:
        service.render_report = original
    assert finalized_preview.status_code == 200, finalized_preview.text
    assert not captured.get("watermark_text")


@pytest.mark.integration
def test_draft_report_preview_denied_for_doctor_and_registrar(
    client,
    db_session,
    registrar_user,
) -> None:
    """Доступ только Admin/Lab (план PR 8): владелец-врач и Registrar
    получают 403 даже на свой визит — preview неутверждённых результатов
    остаётся лабораторной поверхностью."""
    doctor_user, doctor = _create_doctor_user(db_session, label="pv_denied")
    patient = _create_patient(db_session)
    visit = _create_visit(db_session, patient_id=patient.id, doctor_id=doctor.id)
    lab_user = _create_lab_user(db_session, label="pvdenied")
    lab_headers = {"Authorization": f"Bearer {_mint_access_token(lab_user)}"}

    instance = _create_lab_report_instance(
        client,
        auth_headers=lab_headers,
        patient_id=patient.id,
        visit_id=visit.id,
    )

    doctor_headers = _doctor_headers(client, doctor_user)
    doctor_preview = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}/preview",
        headers=doctor_headers,
    )
    assert doctor_preview.status_code == 403

    registrar_headers = {
        "Authorization": f"Bearer {_mint_access_token(registrar_user)}"
    }
    registrar_preview = client.get(
        f"/api/v1/lab/report-instances/{instance['id']}/preview",
        headers=registrar_headers,
    )
    assert registrar_preview.status_code == 403


@pytest.mark.integration
def test_draft_report_preview_404_for_missing_instance(
    client,
    auth_headers,
) -> None:
    """404 для несуществующего instance (не 500): preview-маршрут
    валидирует существование до рендера."""
    response = client.get(
        "/api/v1/lab/report-instances/999999/preview",
        headers=auth_headers,
    )
    assert response.status_code == 404


@pytest.mark.integration
def test_template_version_preview_404_and_role_denied(
    client,
    auth_headers,
    registrar_user,
) -> None:
    """404 для несуществующей версии; Registrar не имеет доступа к preview
    шаблона (редакторская поверхность Admin/Lab)."""
    missing = client.get(
        "/api/v1/lab/template-versions/999999/preview",
        headers=auth_headers,
    )
    assert missing.status_code == 404

    registrar_headers = {
        "Authorization": f"Bearer {_mint_access_token(registrar_user)}"
    }
    denied = client.get(
        "/api/v1/lab/template-versions/1/preview",
        headers=registrar_headers,
    )
    assert denied.status_code == 403

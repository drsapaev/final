"""Synthetic contracts for the clinician workspace and its clinical writes."""

from datetime import UTC, datetime
from decimal import Decimal
from uuid import uuid4

import pytest

from app.models.appointment import Appointment
from app.models.emr import Prescription
from app.models.enums import AppointmentStatus
from app.models.lab import (
    LabOrder,
    LabReportInstance,
    LabReportTemplate,
    LabReportTemplateVersion,
    LabReportValue,
    LabResult,
    LabResultReview,
)
from app.models.patient import Patient
from app.models.patient_clinical import PatientClinicalRevision
from app.models.visit import Visit


def emr_path(visit_id):
    return f"/api/v1/v2/emr/{visit_id}"


def save_prescribable_workspace(client, headers, visit_id):
    saved = client.post(
        emr_path(visit_id),
        headers=headers,
        json={
            "is_draft": False,
            "data": {
                "specialty": "cardiology",
                "medications": {
                    "list": [
                        {
                            "name": "SYNTHETIC item",
                            "dosage": "SYNTHETIC dosage",
                            "frequency": "SYNTHETIC frequency",
                            "duration": "SYNTHETIC duration",
                            "quantity": 2,
                        }
                    ]
                },
            },
        },
    )
    assert saved.status_code == 200, saved.text
    return saved.json()


def test_longitudinal_versions_are_scoped_and_do_not_change_the_visit_emr(
    client,
    db_session,
    auth_headers,
    test_visit,
):
    root = emr_path(test_visit.id)
    workspace = f"{root}/workspace"
    alternative = Patient(first_name="SYNTHETIC-Workspace", last_name="Other")
    db_session.add(alternative)
    db_session.flush()
    initial = client.get(workspace, headers=auth_headers).json()
    assert initial["allergy_state"] == "not_checked"
    assert initial["visit"]["id"] == test_visit.id
    entry = f"{workspace}/entries/{uuid4()}"
    body = {
        "patient_id": test_visit.patient_id,
        "expected_version": 0,
        "source": "patient_report",
        "confirmed": True,
        "clinical_details": {
            "kind": "allergy_check",
            "status": "none_reported",
            "event_on": "2026-11",
        },
    }
    wrong = client.put(
        entry, headers=auth_headers, json={**body, "patient_id": alternative.id}
    )
    assert wrong.status_code == 409
    first = client.put(entry, headers=auth_headers, json=body)
    assert first.status_code == 200, first.text
    assert first.json()["version"] == 1
    assert first.json()["clinical_details"]["event_on"] == "2026-11"
    assert first.json()["confirmed_at"]
    assert (
        client.get(workspace, headers=auth_headers).json()["allergy_state"]
        == "none_reported"
    )

    changed = {
        **body,
        "expected_version": 1,
        "clinical_details": {"kind": "allergy_check", "status": "unknown"},
    }
    assert client.put(entry, headers=auth_headers, json=changed).status_code == 200
    assert client.put(entry, headers=auth_headers, json=changed).status_code == 409
    revisions = client.get(f"{entry}/history", headers=auth_headers).json()
    assert [
        (row["version"], row["clinical_details"]["status"]) for row in revisions
    ] == [
        (2, "unknown"),
        (1, "none_reported"),
    ]
    assert client.get(root, headers=auth_headers).status_code == 404


@pytest.mark.parametrize(
    "change, expected_status, expected_code",
    [
        ("status", 409, "VISIT_CANCELED"),
        ("doctor_id", 403, None),
        ("patient_id", 409, "PATIENT_CONTEXT_CHANGED"),
    ],
)
def test_longitudinal_write_refreshes_visit_context_under_lock(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
    change,
    expected_status,
    expected_code,
):
    alternative = Patient(first_name="SYNTHETIC-LockedContext", last_name="Other")
    db_session.add(alternative)
    db_session.flush()
    changed_value = {
        "status": "canceled",
        "doctor_id": None,
        "patient_id": alternative.id,
    }[change]
    db_session.refresh(test_visit)
    visit_id, patient_id = test_visit.id, test_visit.patient_id
    db_session.execute(
        Visit.__table__.update()
        .where(Visit.id == visit_id)
        .values({change: changed_value})
    )
    assert getattr(test_visit, change) != changed_value

    entry_id = uuid4()
    response = client.put(
        f"{emr_path(visit_id)}/workspace/entries/{entry_id}",
        headers=cardio_auth_headers,
        json={
            "patient_id": patient_id,
            "expected_version": 0,
            "source": "patient_report",
            "confirmed": True,
            "clinical_details": {"kind": "allergy_check", "status": "none_reported"},
        },
    )
    assert response.status_code == expected_status, response.text
    if expected_code:
        assert response.json()["detail"]["code"] == expected_code
    assert (
        db_session.query(PatientClinicalRevision).filter_by(entry_id=entry_id).count()
        == 0
    )


def test_measurement_definitions_survive_save_sign_and_history(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
):
    prior = Visit(
        patient_id=test_visit.patient_id,
        doctor_id=test_visit.doctor_id,
        visit_date=test_visit.visit_date,
    )
    db_session.add(prior)
    db_session.flush()
    vitals = {"temperature": "36,7", "respiratory_rate": "17"}
    echo = {
        "leftVentricle": {"edd": "47", "ef": "55"},
        "measurement_metadata": {"definition_version": 1},
        "adult_tte": {
            "version": 2,
            "measurements": {
                "lvef": {"value": 57.5, "unit": "%"},
                "lavi": {"value": 29, "unit": "mL/m²"},
            },
            "ef_method": "biplane_simpson_2d",
            "source_visit_id": prior.id,
        },
    }
    data = {
        "specialty": "cardiology",
        "vitals": vitals,
        "specialty_data": {"echo": echo},
    }
    prior_path = emr_path(prior.id)
    saved = client.post(prior_path, headers=cardio_auth_headers, json={"data": data})
    assert saved.status_code == 200, saved.text
    saved_document = saved.json()
    signed = client.post(
        f"{prior_path}/sign",
        headers=cardio_auth_headers,
        json={
            "data": saved_document["data"],
            "row_version": saved_document["row_version"],
        },
    )
    assert signed.status_code == 200, signed.text
    version = signed.json()["version"]

    workspace_path = f"{emr_path(test_visit.id)}/workspace"
    workspace = client.get(workspace_path, headers=cardio_auth_headers)
    assert workspace.status_code == 200, workspace.text
    history = next(
        item for item in workspace.json()["history"] if item["visit_id"] == prior.id
    )
    assert history["echo"] == echo
    assert {key: history["vitals"][key] for key in vitals} == vitals

    historical_document = client.get(
        f"{workspace_path}/history/{prior.id}/{version}",
        headers=cardio_auth_headers,
    )
    assert historical_document.status_code == 200, historical_document.text
    assert historical_document.json()["echo"] == echo
    assert historical_document.json()["data"]["specialty_data"]["echo"] == echo


def test_transfer_uses_the_signed_source_and_rx_uses_the_exact_saved_revision(
    client,
    db_session,
    auth_headers,
    test_visit,
):
    prior = Visit(
        patient_id=test_visit.patient_id,
        doctor_id=test_visit.doctor_id,
        visit_date=test_visit.visit_date,
    )
    db_session.add(prior)
    db_session.flush()
    prior_root = emr_path(prior.id)
    original = {"specialty": "cardiology", "recommendations": "SYNTHETIC-Previous plan"}
    saved_prior = client.post(
        prior_root, headers=auth_headers, json={"data": original, "is_draft": False}
    ).json()
    signed_response = client.post(
        f"{prior_root}/sign",
        headers=auth_headers,
        json={"data": original, "row_version": saved_prior["row_version"]},
    )
    assert signed_response.status_code == 200, signed_response.text
    signed = signed_response.json()

    root = emr_path(test_visit.id)
    document = {
        "specialty": "cardiology",
        "follow_up": {
            "mode": "follow_up",
            "transferred_fields": [
                {
                    "source_visit_id": prior.id,
                    "source_version": signed["version"],
                    "source_visit_date": "1999-01-01",
                    "field": "recommendations",
                    "confirmed_current": False,
                    "text": "SYNTHETIC-Ignored client text",
                }
            ],
        },
        "medications": {
            "list": [
                {
                    "name": "SYNTHETIC-Item",
                    "dose": "SYNTHETIC dose",
                    "frequency": "SYNTHETIC schedule",
                    "duration": "SYNTHETIC duration",
                    "quantity": "2",
                }
            ]
        },
    }

    response = client.post(
        root, headers=auth_headers, json={"data": document, "is_draft": False}
    )
    assert response.status_code == 200, response.text
    saved = response.json()
    transfer = saved["data"]["follow_up"]["transferred_fields"][0]
    assert transfer["source_patient_id"] == test_visit.patient_id
    assert transfer["source_visit_date"] == prior.visit_date.isoformat()
    assert transfer["text"] == original["recommendations"]
    assert transfer["transferred_at"]
    assert "recommendations" not in saved["data"]
    assert db_session.query(Prescription).filter_by(visit_id=test_visit.id).count() == 0

    rx = f"{root}/workspace/prescription"
    request = {
        "patient_id": test_visit.patient_id,
        "expected_row_version": saved["row_version"],
    }
    issued = client.post(rx, headers=auth_headers, json=request)
    assert issued.status_code == 200, issued.text
    assert issued.json()["is_draft"] is False
    assert issued.json()["emr_version"] == saved["version"]
    assert client.post(rx, headers=auth_headers, json=request).json() == issued.json()
    assert db_session.query(Prescription).filter_by(visit_id=test_visit.id).count() == 1
    assert (
        client.post(
            rx, headers=auth_headers, json={**request, "expected_row_version": 9999}
        ).status_code
        == 409
    )
    assert (
        client.get(prior_root, headers=auth_headers).json()["row_version"]
        == signed["row_version"]
    )
    amended_response = client.post(
        f"{prior_root}/amend",
        headers=auth_headers,
        json={
            "data": {**original, "recommendations": "SYNTHETIC updated previous plan"},
            "reason": "SYNTHETIC correction to the previous plan",
            "row_version": signed["row_version"],
        },
    )
    assert amended_response.status_code == 200, amended_response.text
    amended = amended_response.json()
    history = f"{root}/workspace/history/{prior.id}"
    original_version = client.get(
        f"{history}/{signed['version']}", headers=auth_headers
    )
    assert original_version.status_code == 200, original_version.text
    assert original_version.json()["status"] == "signed"
    assert original_version.json()["recommendations"] == original["recommendations"]
    amended_version = client.get(
        f"{history}/{amended['version']}", headers=auth_headers
    )
    assert amended_version.status_code == 200, amended_version.text
    assert amended_version.json()["status"] == "amended"
    assert (
        amended_version.json()["recommendations"] == "SYNTHETIC updated previous plan"
    )


def test_lab_review_belongs_to_the_exact_report_version_and_order(
    client,
    db_session,
    auth_headers,
    test_visit,
):
    order = LabOrder(
        patient_id=test_visit.patient_id, visit_id=test_visit.id, status="ordered"
    )
    template = LabReportTemplate(
        code="SYNTHETIC-EMR", name="SYNTHETIC Lab", family="test"
    )
    db_session.add_all([order, template])
    db_session.flush()
    version = LabReportTemplateVersion(
        template_id=template.id,
        version_no=1,
        status="PUBLISHED",
        layout_preset="standard",
    )
    db_session.add(version)
    db_session.flush()
    common = {
        "order_id": order.id,
        "patient_id": test_visit.patient_id,
        "visit_id": test_visit.id,
        "template_id": template.id,
        "template_version_id": version.id,
    }
    first = LabReportInstance(
        **common, status="PRINTED", finalized_at=datetime.now(UTC)
    )
    db_session.add(first)
    db_session.flush()
    labs = f"{emr_path(test_visit.id)}/workspace/labs"
    mark = f"{labs}/{first.id}/review"
    before = client.get(labs, headers=auth_headers).json()
    assert before["orders"][0]["status"] == "ordered"
    assert before["orders"][0]["reports"][0]["reviews"] == []
    review_request = {
        "patient_id": test_visit.patient_id,
        "next_action": "SYNTHETIC follow-up",
    }
    reviewed = client.post(mark, headers=auth_headers, json=review_request)
    assert reviewed.status_code == 200, reviewed.text
    assert (
        client.post(mark, headers=auth_headers, json=review_request).json()
        == reviewed.json()
    )

    revision = LabReportInstance(
        **common,
        status="FINALIZED",
        finalized_at=datetime.now(UTC),
        supersedes_instance_id=first.id,
    )
    db_session.add(revision)
    db_session.flush()
    grouped = client.get(labs, headers=auth_headers).json()["orders"]
    assert len(grouped) == 1
    correction, previous = grouped[0]["reports"]
    assert correction["id"] == revision.id and correction["is_current_final"]
    assert correction["reviews"] == []
    assert previous["id"] == first.id and not previous["is_current_final"]
    assert previous["reviews"] == [reviewed.json()]


def test_workspace_lab_review_rechecks_visit_owner_under_lock(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
):
    template = LabReportTemplate(
        code="SYNTHETIC-LOCK", name="SYNTHETIC Lab", family="test"
    )
    db_session.add(template)
    db_session.flush()
    version = LabReportTemplateVersion(
        template_id=template.id,
        version_no=1,
        status="PUBLISHED",
        layout_preset="standard",
    )
    db_session.add(version)
    db_session.flush()
    report = LabReportInstance(
        patient_id=test_visit.patient_id,
        visit_id=test_visit.id,
        template_id=template.id,
        template_version_id=version.id,
        status="FINALIZED",
        finalized_at=datetime.now(UTC),
    )
    db_session.add(report)
    db_session.flush()
    visit_id, patient_id, instance_id = test_visit.id, test_visit.patient_id, report.id
    db_session.refresh(test_visit)
    db_session.execute(
        Visit.__table__.update().where(Visit.id == visit_id).values(doctor_id=None)
    )
    assert test_visit.doctor_id is not None

    response = client.post(
        f"{emr_path(visit_id)}/workspace/labs/{instance_id}/review",
        headers=cardio_auth_headers,
        json={"patient_id": patient_id},
    )
    assert response.status_code == 403, response.text
    assert (
        db_session.query(LabResultReview).filter_by(instance_id=instance_id).count()
        == 0
    )


def test_workspace_rx_reuses_exact_appointment_only_prescription(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
):
    matching, different_time = [
        Appointment(
            patient_id=test_visit.patient_id,
            doctor_id=test_visit.doctor_id,
            appointment_date=test_visit.visit_date,
            appointment_time=appointment_time,
            status=AppointmentStatus.IN_VISIT,
        )
        for appointment_time in ("10:00:00", "11:00")
    ]
    db_session.add_all([matching, different_time])
    db_session.flush()
    legacy = Prescription(appointment_id=matching.id, is_draft=False)
    unrelated = Prescription(
        appointment_id=different_time.id,
        is_draft=False,
        instructions="SYNTHETIC instructions for another visit",
    )
    db_session.add_all([legacy, unrelated])
    db_session.commit()
    saved = save_prescribable_workspace(client, cardio_auth_headers, test_visit.id)
    route = f"{emr_path(test_visit.id)}/workspace/prescription"
    body = {
        "patient_id": test_visit.patient_id,
        "expected_row_version": saved["row_version"],
    }
    lookup = client.get(
        route, headers=cardio_auth_headers, params={"patient_id": test_visit.patient_id}
    )
    assert lookup.status_code == 200, lookup.text
    assert lookup.json() == {
        "id": legacy.id,
        "visit_id": test_visit.id,
        "emr_version": None,
        "is_draft": False,
        "instructions": None,
        "doctor_notes": None,
        "review_token": None,
    }
    assert legacy.visit_id is None

    issued = client.post(route, headers=cardio_auth_headers, json=body)
    assert issued.status_code == 200, issued.text
    assert issued.json()["id"] == legacy.id
    assert issued.json()["emr_version"] == saved["version"]
    assert legacy.visit_id == test_visit.id
    assert legacy.appointment_id == matching.id
    assert unrelated.visit_id is None
    assert (
        client.post(route, headers=cardio_auth_headers, json=body).json()
        == issued.json()
    )
    assert db_session.query(Prescription).filter_by(visit_id=test_visit.id).count() == 1


@pytest.mark.parametrize(
    "appointment_only", [False, True], ids=["canonical", "appointment-only"]
)
def test_workspace_rx_requires_review_before_issuing_existing_supplemental_text(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
    appointment_only,
):
    saved = save_prescribable_workspace(client, cardio_auth_headers, test_visit.id)
    original = {
        "instructions": "  SYNTHETIC инструкция\n",
        "doctor_notes": "SYNTHETIC notes",
    }
    existing = Prescription(**original, medications=[], is_draft=True)
    if appointment_only:
        appointment = Appointment(
            patient_id=test_visit.patient_id,
            doctor_id=test_visit.doctor_id,
            appointment_date=test_visit.visit_date,
            appointment_time=test_visit.visit_time,
            status=AppointmentStatus.IN_VISIT,
        )
        db_session.add(appointment)
        db_session.flush()
        existing.appointment_id = appointment.id
    else:
        existing.visit_id = test_visit.id
    db_session.add(existing)
    db_session.commit()
    route = f"{emr_path(test_visit.id)}/workspace/prescription"
    body = {
        "patient_id": test_visit.patient_id,
        "expected_row_version": saved["row_version"],
    }

    lookup = client.get(
        route, headers=cardio_auth_headers, params={"patient_id": test_visit.patient_id}
    )
    assert lookup.status_code == 200, lookup.text
    observed = lookup.json()
    assert observed["id"] == existing.id
    assert observed["review_token"]
    assert {key: observed[key] for key in original} == original

    without_review = client.post(route, headers=cardio_auth_headers, json=body)
    assert without_review.status_code == 409, without_review.text
    assert (
        without_review.json()["detail"]["code"] == "PRESCRIPTION_TEXT_REVIEW_REQUIRED"
    )
    db_session.refresh(existing)
    assert (existing.instructions, existing.doctor_notes) == tuple(original.values())
    assert (
        existing.medications,
        existing.is_draft,
        existing.emr_record_id,
        existing.emr_revision_id,
    ) == (
        [],
        True,
        None,
        None,
    )
    assert existing.visit_id == (None if appointment_only else test_visit.id)

    reviewed = {**original, "expected_token": observed["review_token"]}
    issued = client.post(
        route, headers=cardio_auth_headers, json={**body, "reviewed_text": reviewed}
    )
    assert issued.status_code == 200, issued.text
    assert issued.json()["id"] == existing.id
    assert issued.json()["emr_version"] == saved["version"]
    assert {key: issued.json()[key] for key in original} == original
    db_session.refresh(existing)
    assert existing.visit_id == test_visit.id
    assert existing.is_draft is False
    assert existing.medications[0]["name"] == "SYNTHETIC item"
    attributed_revision = existing.emr_revision_id
    assert attributed_revision is not None

    changed_review = {
        **reviewed,
        "expected_token": issued.json()["review_token"],
        "doctor_notes": None,
    }
    changed = client.post(
        route,
        headers=cardio_auth_headers,
        json={**body, "reviewed_text": changed_review},
    )
    assert changed.status_code == 200, changed.text
    db_session.refresh(existing)
    assert existing.instructions == original["instructions"]
    assert existing.doctor_notes is None
    assert existing.emr_revision_id == attributed_revision
    assert changed.json()["review_token"] != issued.json()["review_token"]


@pytest.mark.parametrize(
    "latest_instructions", ["SYNTHETIC changed instructions", None]
)
def test_workspace_rx_rejects_stale_review_after_concurrent_text_change(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
    latest_instructions,
):
    saved = save_prescribable_workspace(client, cardio_auth_headers, test_visit.id)
    existing = Prescription(
        visit_id=test_visit.id, is_draft=True, instructions="SYNTHETIC old"
    )
    db_session.add(existing)
    db_session.commit()
    route = f"{emr_path(test_visit.id)}/workspace/prescription"
    params = {"patient_id": test_visit.patient_id}
    lookup = client.get(route, headers=cardio_auth_headers, params=params)
    assert lookup.status_code == 200, lookup.text
    previous = lookup.json()
    db_session.execute(
        Prescription.__table__.update()
        .where(Prescription.id == existing.id)
        .values(
            instructions=latest_instructions,
        )
    )
    db_session.commit()

    response = client.post(
        route,
        headers=cardio_auth_headers,
        json={
            **params,
            "expected_row_version": saved["row_version"],
            "reviewed_text": {
                "expected_token": previous["review_token"],
                "instructions": previous["instructions"],
                "doctor_notes": previous["doctor_notes"],
            },
        },
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "PRESCRIPTION_TEXT_REVIEW_REQUIRED"
    db_session.refresh(existing)
    assert existing.instructions == latest_instructions
    assert (
        existing.doctor_notes,
        existing.medications,
        existing.is_draft,
        existing.emr_revision_id,
    ) == (
        None,
        None,
        True,
        None,
    )
    latest = client.get(route, headers=cardio_auth_headers, params=params)
    assert latest.status_code == 200, latest.text
    assert latest.json()["instructions"] == latest_instructions
    assert latest.json()["review_token"] != previous["review_token"]


def test_workspace_rx_refuses_ambiguous_legacy_visit_mapping(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
):
    appointment = Appointment(
        patient_id=test_visit.patient_id,
        doctor_id=test_visit.doctor_id,
        appointment_date=test_visit.visit_date,
        appointment_time=test_visit.visit_time,
        status=AppointmentStatus.IN_VISIT,
    )
    another_visit = Visit(
        patient_id=test_visit.patient_id,
        doctor_id=test_visit.doctor_id,
        visit_date=test_visit.visit_date,
        visit_time=test_visit.visit_time,
    )
    db_session.add_all([appointment, another_visit])
    db_session.flush()
    legacy = Prescription(appointment_id=appointment.id, is_draft=False)
    db_session.add(legacy)
    db_session.commit()
    saved = save_prescribable_workspace(client, cardio_auth_headers, test_visit.id)
    route = f"{emr_path(test_visit.id)}/workspace/prescription"
    lookup = client.get(
        route, headers=cardio_auth_headers, params={"patient_id": test_visit.patient_id}
    )
    assert lookup.status_code == 409, lookup.text
    attempt = client.post(
        route,
        headers=cardio_auth_headers,
        json={
            "patient_id": test_visit.patient_id,
            "expected_row_version": saved["row_version"],
        },
    )
    assert attempt.status_code == 409, attempt.text
    assert attempt.json()["detail"]["code"] == "PRESCRIPTION_LEGACY_AMBIGUOUS"
    assert legacy.visit_id is None
    assert db_session.query(Prescription).filter_by(visit_id=test_visit.id).count() == 0


def test_workspace_rx_refuses_to_review_or_issue_ambiguous_canonical_prescriptions(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
):
    saved = save_prescribable_workspace(client, cardio_auth_headers, test_visit.id)
    existing = [
        Prescription(visit_id=test_visit.id, instructions=content)
        for content in ("SYNTHETIC first", "SYNTHETIC second")
    ]
    db_session.add_all(existing)
    db_session.commit()
    route = f"{emr_path(test_visit.id)}/workspace/prescription"
    params = {"patient_id": test_visit.patient_id}

    lookup = client.get(route, headers=cardio_auth_headers, params=params)
    issuance = client.post(
        route,
        headers=cardio_auth_headers,
        json={
            **params,
            "expected_row_version": saved["row_version"],
        },
    )
    for result in (lookup, issuance):
        assert result.status_code == 409, result.text
        assert result.json()["detail"]["code"] == "PRESCRIPTION_LEGACY_AMBIGUOUS"
    for item, content in zip(
        existing, ("SYNTHETIC first", "SYNTHETIC second"), strict=True
    ):
        db_session.refresh(item)
        assert item.instructions == content
        assert (
            item.is_draft and item.medications is None and item.emr_revision_id is None
        )


@pytest.mark.parametrize(
    "change,expected_status,expected_code",
    [
        ({"status": "canceled"}, 409, "VISIT_CANCELED"),
        ({"doctor_id": None}, 403, None),
    ],
)
def test_workspace_rx_refreshes_visit_status_and_owner_under_lock(
    client,
    db_session,
    cardio_auth_headers,
    test_visit,
    change,
    expected_status,
    expected_code,
):
    saved = save_prescribable_workspace(client, cardio_auth_headers, test_visit.id)
    visit_id, patient_id = test_visit.id, test_visit.patient_id
    db_session.refresh(test_visit)
    db_session.execute(
        Visit.__table__.update().where(Visit.id == visit_id).values(**change)
    )
    stale_field, changed_value = next(iter(change.items()))
    assert getattr(test_visit, stale_field) != changed_value

    attempted = client.post(
        f"{emr_path(visit_id)}/workspace/prescription",
        headers=cardio_auth_headers,
        json={"patient_id": patient_id, "expected_row_version": saved["row_version"]},
    )
    assert attempted.status_code == expected_status, attempted.text
    if expected_code:
        assert attempted.json()["detail"]["code"] == expected_code
    assert db_session.query(Prescription).filter_by(visit_id=visit_id).count() == 0


def test_workspace_rejects_inactive_account_even_with_active_doctor_profile(
    client,
    db_session,
    cardio_auth_headers,
    cardio_user,
    test_doctor,
    test_visit,
):
    saved = save_prescribable_workspace(client, cardio_auth_headers, test_visit.id)
    cardio_user.is_active = False
    db_session.commit()
    assert test_doctor.active

    path = f"{emr_path(test_visit.id)}/workspace"
    lookup = client.get(path, headers=cardio_auth_headers)
    assert lookup.status_code == 403, lookup.text
    attempt = client.post(
        f"{path}/prescription",
        headers=cardio_auth_headers,
        json={
            "patient_id": test_visit.patient_id,
            "expected_row_version": saved["row_version"],
        },
    )
    assert attempt.status_code == 403, attempt.text
    assert db_session.query(Prescription).filter_by(visit_id=test_visit.id).count() == 0


def test_workspace_lab_trend_uses_scoped_numeric_values_from_the_exact_report(
    client,
    db_session,
    auth_headers,
    test_visit,
):
    earlier = Visit(
        patient_id=test_visit.patient_id,
        doctor_id=test_visit.doctor_id,
        visit_date=test_visit.visit_date,
    )
    other_patient = Patient(first_name="SYNTHETIC-Lab", last_name="Other")
    template = LabReportTemplate(
        code="SYNTHETIC-TREND", name="SYNTHETIC Trend", family="test"
    )
    db_session.add_all([earlier, other_patient, template])
    db_session.flush()
    saved = client.post(
        emr_path(earlier.id),
        headers=auth_headers,
        json={
            "data": {"complaints": "SYNTHETIC", "specialty": "cardiology"},
            "is_draft": False,
        },
    )
    assert saved.status_code == 200, saved.text
    signed = client.post(
        f"{emr_path(earlier.id)}/sign",
        headers=auth_headers,
        json={
            "data": saved.json()["data"],
            "row_version": saved.json()["row_version"],
        },
    )
    assert signed.status_code == 200, signed.text
    version, other_version = [
        LabReportTemplateVersion(
            template_id=template.id,
            version_no=number,
            status="PUBLISHED",
            layout_preset="standard",
        )
        for number in (1, 2)
    ]
    db_session.add_all([version, other_version])
    db_session.flush()

    def report(
        visit, version_id, *, patient_id=None, status="FINALIZED", previous=None
    ):
        patient_id = visit.patient_id if patient_id is None else patient_id
        if previous is None:
            order = LabOrder(visit_id=visit.id, patient_id=patient_id, status="done")
            db_session.add(order)
            db_session.flush()
            order_id = order.id
        else:
            order_id = previous.order_id
        row = LabReportInstance(
            visit_id=visit.id,
            patient_id=patient_id,
            order_id=order_id,
            template_id=template.id,
            template_version_id=version_id,
            status=status,
            finalized_at=datetime.now(UTC) if status == "FINALIZED" else None,
            supersedes_instance_id=previous.id if previous else None,
        )
        db_session.add(row)
        db_session.flush()
        return row

    def value(
        source,
        key,
        result,
        *,
        unit="synthetic-unit",
        root=None,
        projected="1",
        kind="numeric",
        observed_on="2026-01-01",
        method="SYNTHETIC-METHOD",
        material="SYNTHETIC-SERUM",
        frozen=True,
        status="evaluated",
        interpretation="normal",
        snapshot_override=None,
    ):
        result_payload = {"kind": kind}
        if kind == "qualified_numeric":
            result_payload["comparator"] = "lt"
        evaluation_snapshot = {
            "status": status,
            "interpretation": interpretation,
            "visible": True,
            "analyte_code": key,
            "unit_code": unit,
            "unit": unit,
            "material_code": material,
            "method_code": method,
            "reference_date_source": "study_date",
            "age_at_date": observed_on,
        }
        evaluation_snapshot.update(snapshot_override or {})
        db_session.add_all(
            [
                LabReportValue(
                    instance_id=source.id,
                    field_key=key,
                    value_numeric=result,
                    result_payload=result_payload if frozen else None,
                    evaluation_snapshot=evaluation_snapshot if frozen else None,
                ),
                LabResult(
                    order_id=source.order_id,
                    source_instance_id=source.id,
                    source_root_instance_id=root or source.id,
                    test_code=key,
                    test_name="SYNTHETIC Measure",
                    value=projected,
                    unit=unit,
                    abnormal=True,
                ),
            ]
        )

    old = report(earlier, version.id)
    value(old, "same-field", Decimal("0"), projected="0")
    value(old, "other-field", Decimal("7.125"), projected="7.125")
    value(old, "qualitative", None, projected="SYNTHETIC text", kind="text")
    value(old, "no-unit", Decimal("1"), unit=None)
    value(
        old,
        "qualified",
        Decimal("5"),
        projected="<5",
        kind="qualified_numeric",
        status="not_evaluated",
        interpretation=None,
    )
    value(old, "legacy", Decimal("6"), projected="6", frozen=False)
    value(
        old,
        "legacy-unit",
        Decimal("8"),
        projected="8",
        snapshot_override={"unit": {"legacy": "synthetic-unit"}},
    )
    value(
        old,
        "undated",
        Decimal("9"),
        projected="9",
        observed_on=None,
        snapshot_override={"unit": None},
    )
    prior_different_definition = report(earlier, other_version.id)
    value(prior_different_definition, "same-field", Decimal("110"), projected="110")
    prior_different_unit = report(earlier, version.id)
    value(
        prior_different_unit,
        "same-field",
        Decimal("120"),
        unit="synthetic-other-unit",
        projected="120",
    )
    prior_different_method = report(earlier, version.id)
    value(
        prior_different_method,
        "same-field",
        Decimal("130"),
        method="SYNTHETIC-OTHER",
        projected="130",
    )
    prior_different_material = report(earlier, version.id)
    value(
        prior_different_material,
        "same-field",
        Decimal("140"),
        material="SYNTHETIC-OTHER",
        projected="140",
    )
    original = report(test_visit, version.id)
    corrected = report(test_visit, version.id, previous=original)
    value(
        corrected,
        "same-field",
        Decimal("2.5"),
        root=original.id,
        projected="2.5",
        observed_on="2026-02-01",
    )
    value(corrected, "cleared", None, root=original.id, projected=None)
    foreign = report(test_visit, version.id, patient_id=other_patient.id)
    value(foreign, "same-field", Decimal("210"))
    draft = report(test_visit, version.id, status="DRAFT")
    value(draft, "same-field", Decimal("310"))
    db_session.flush()

    response = client.get(f"{emr_path(test_visit.id)}/workspace", headers=auth_headers)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert len(payload["current_laboratory"]) == 1
    current = payload["current_laboratory"][0]
    assert current["instance_id"] == corrected.id
    assert Decimal(current["comparison"]["value"]) == Decimal("2.5")
    assert current["comparison"]["template_version"] == 1
    assert current["comparison"]["observed_on"] == "2026-02-01"
    assert current["finalized_at"] == corrected.finalized_at.isoformat().replace(
        "+00:00", "Z"
    )
    assert current["abnormal"] is False
    assert current["evaluation_status"] == "evaluated"
    assert current["interpretation"] == "normal"
    previous = payload["history"][0]
    assert previous["visit_id"] == earlier.id
    previous_values = previous["laboratory"]
    assert len(previous_values) == 12
    comparable = [v for v in previous_values if v["comparison"]]
    assert len(comparable) == 6
    (zero,) = [v for v in comparable if Decimal(v["comparison"]["value"]) == 0]
    assert zero["comparison"]["key"] == current["comparison"]["key"]
    assert zero["comparison"]["observed_on"] == "2026-01-01"
    assert zero["instance_id"] == old.id
    assert len({v["comparison"]["key"] for v in comparable}) == len(comparable)
    by_value = {v["value"]: v for v in previous_values}
    qualified = by_value["<5"]
    assert qualified["evaluation_status"] == "not_evaluated"
    assert qualified["abnormal"] is None
    assert qualified["comparison"] is None
    assert by_value["6"]["evaluation_status"] == "unknown"
    assert by_value["6"]["abnormal"] is None
    assert by_value["6"]["comparison"] is None
    assert by_value["8"]["unit"] == "synthetic-unit"
    assert by_value["8"]["evaluation_status"] == "unknown"
    assert by_value["8"]["interpretation"] is None
    assert by_value["8"]["comparison"] is None
    assert by_value["9"]["unit"] is None
    assert by_value["9"]["comparison"] is None


def test_editing_a_reviewed_template_requires_review_of_the_new_version(
    client,
    db_session,
    auth_headers,
    admin_user,
):
    from app.services.section_templates_service import DoctorSectionTemplatesService

    service = DoctorSectionTemplatesService(db_session)
    item = service.learn_from_signed_emr(
        doctor_id=admin_user.id,
        section_type="recommendations",
        text="SYNTHETIC generic text",
    )
    path = f"/api/v1/section-templates/recommendations/{item.id}"
    revision = item.template_revision
    response = client.post(
        f"{path}/review", headers=auth_headers, json={"expected_revision": revision}
    )
    assert response.status_code == 200, response.text
    assert response.json()["reviewed_at"]
    shortcut = client.put(
        path,
        headers=auth_headers,
        json={
            "new_text": item.template_text,
            "shortcut": "синт-qa",
            "expected_revision": revision,
        },
    )
    assert shortcut.status_code == 200, shortcut.text
    assert shortcut.json()["shortcut"] == "синт-qa"
    assert shortcut.json()["template_revision"] == revision
    assert shortcut.json()["reviewed_at"] == response.json()["reviewed_at"]
    listing = client.get(
        "/api/v1/section-templates/recommendations", headers=auth_headers
    )
    assert listing.status_code == 200, listing.text
    assert listing.json()["templates"][0]["shortcut"] == "синт-qa"
    invalid_shortcut = client.put(
        path,
        headers=auth_headers,
        json={"new_text": item.template_text, "shortcut": "two words"},
    )
    assert invalid_shortcut.status_code == 422, invalid_shortcut.text
    updated = client.put(
        path, headers=auth_headers, json={"new_text": "SYNTHETIC changed generic text"}
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["template_revision"] == revision + 1
    assert updated.json()["reviewed_at"] is None
    assert updated.json()["shortcut"] == "синт-qa"
    stale_edit = client.put(
        path,
        headers=auth_headers,
        json={
            "new_text": "SYNTHETIC generic text",
            "shortcut": "qa",
            "expected_revision": revision,
        },
    )
    assert stale_edit.status_code == 409, stale_edit.text
    assert (
        client.post(
            f"{path}/review", headers=auth_headers, json={"expected_revision": revision}
        ).status_code
        == 409
    )


def test_transfer_rejects_a_signed_note_from_a_different_patient(
    client,
    db_session,
    auth_headers,
    test_visit,
):
    other = Patient(first_name="SYNTHETIC-Workspace", last_name="Other")
    db_session.add(other)
    db_session.flush()
    prior = Visit(
        patient_id=other.id,
        doctor_id=test_visit.doctor_id,
        visit_date=test_visit.visit_date,
    )
    db_session.add(prior)
    db_session.flush()
    prior_root = emr_path(prior.id)
    original = {
        "specialty": "cardiology",
        "recommendations": "SYNTHETIC separate patient",
    }
    saved = client.post(
        prior_root, headers=auth_headers, json={"data": original, "is_draft": False}
    ).json()
    signed = client.post(
        f"{prior_root}/sign",
        headers=auth_headers,
        json={"data": original, "row_version": saved["row_version"]},
    ).json()
    root = emr_path(test_visit.id)
    preview = client.get(
        f"{root}/workspace/history/{prior.id}/{signed['version']}", headers=auth_headers
    )
    assert preview.status_code == 409
    blocked = client.post(
        root,
        headers=auth_headers,
        json={
            "data": {
                "follow_up": {
                    "transferred_fields": [
                        {
                            "source_visit_id": prior.id,
                            "source_version": signed["version"],
                            "field": "recommendations",
                        }
                    ]
                }
            }
        },
    )
    assert blocked.status_code == 409
    assert client.get(root, headers=auth_headers).status_code == 404

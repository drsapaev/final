"""A new lab report must belong to the configured clinic, including on a fresh setup."""

from copy import deepcopy

import pytest

from app.models.clinic import ClinicSettings
from app.models.lab import LabReportTemplateVersion
from app.models.setting import Setting
from app.services.lab_reporting_service import LabReportingService

pytestmark = pytest.mark.unit


def _published(service):
    return {
        template.code: next(v for v in template.versions if v.status == "PUBLISHED")
        for template in service.list_templates()
    }


def test_seeded_branding_uses_clinic_contacts_without_modifying_templates(db_session):
    service = LabReportingService(db_session)
    versions = _published(service)
    db_session.add_all(
        [
            Setting(category="clinic", key="address", value="SYNTHETIC-legacy"),
            Setting(category="clinic", key="phone", value="SYNTHETIC-legacy"),
            ClinicSettings(category="clinic", key="phone", value="SYNTHETIC-old"),
            ClinicSettings(
                category="clinic", key="clinic_name", value="SYNTHETIC-clinic"
            ),
            ClinicSettings(
                category="clinic", key="clinic_address", value="SYNTHETIC-address"
            ),
            ClinicSettings(category="clinic", key="clinic_phone", value=""),
            ClinicSettings(
                category="clinic", key="clinic_logo_url", value="/SYNTHETIC-logo"
            ),
        ]
    )
    db_session.flush()

    for code in ("cbc_oak", "biochem_panel", "urinalysis_oam"):
        version = versions[code]
        original = deepcopy(version.branding_overrides)
        assert version.seed_signature
        assert service._build_branding_snapshot(version) == {
            "clinic_name": "SYNTHETIC-clinic",
            "address": "SYNTHETIC-address",
            "phone": "",
            "logo_url": "/SYNTHETIC-logo",
            "document_title": original["document_title"],
            "document_subtitle": "",
        }
        assert version.branding_overrides == original
        assert version not in db_session.dirty


def test_custom_branding_is_not_identified_by_contact_text_alone(db_session):
    service = LabReportingService(db_session)
    versions = _published(service)
    original = versions["cbc_oak"]
    custom = LabReportTemplateVersion(
        branding_overrides=deepcopy(original.branding_overrides),
        seed_signature=None,
    )
    assert (
        service._build_branding_snapshot(custom)["phone"]
        == custom.branding_overrides["phone"]
    )
    custom.branding_overrides["address"] = "SYNTHETIC-custom"
    assert service._build_branding_snapshot(custom)["address"] == "SYNTHETIC-custom"
    assert service._build_branding_snapshot(original)["address"] == ""
    assert service._build_branding_snapshot(original)["phone"] == ""

    db_session.add(Setting(category="clinic", key="phone", value="SYNTHETIC-legacy"))
    db_session.flush()
    assert service._build_branding_snapshot(original)["phone"] == "SYNTHETIC-legacy"
    assert (
        service._build_branding_snapshot(original, {"phone": "SYNTHETIC-explicit"})[
            "phone"
        ]
        == "SYNTHETIC-explicit"
    )
    other = next(
        v
        for k, v in versions.items()
        if k not in {"cbc_oak", "biochem_panel", "urinalysis_oam"}
        and v.branding_overrides.get("document_subtitle")
    )
    assert (
        service._build_branding_snapshot(other)["document_subtitle"]
        == other.branding_overrides["document_subtitle"]
    )


def test_clinic_changes_do_not_rewrite_finalized_report(
    db_session, test_patient, test_visit
):
    service = LabReportingService(db_session)
    version = _published(service)["cbc_oak"]
    contact = ClinicSettings(
        category="clinic", key="clinic_phone", value="SYNTHETIC-first"
    )
    db_session.add(contact)
    db_session.flush()
    report = service.create_instance(
        {
            "patient_id": test_patient.id,
            "visit_id": test_visit.id,
            "template_id": version.template_id,
            "branding_overrides": {"address": "SYNTHETIC-report"},
        }
    )
    service.bulk_upsert_values(report.id, [{"field_key": "hgb", "value_text": "100"}])
    service.mark_ready(report.id)
    final = service.finalize(report.id)
    contact.value = "SYNTHETIC-second"
    db_session.commit()
    db_session.refresh(final)
    assert final.status == "FINALIZED"
    assert final.branding_snapshot["phone"] == "SYNTHETIC-first"
    assert final.branding_snapshot["address"] == "SYNTHETIC-report"
    assert service._build_branding_snapshot(version)["phone"] == "SYNTHETIC-second"

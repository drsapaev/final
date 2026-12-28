from app.models.clinic import ClinicSettings
from app.models.online_queue import DailyQueue, QueueResource
from app.models.queue_profile import QueueProfile
from app.models.service import Service
from tests.conftest import mint_access_token
from tests.integration.test_staff_confirmation_guard_pg import guarded_pg  # noqa: F401

URL = "/api/v1/admin/clinic-wizard"


def headers(actor):
    return {"Authorization": f"Bearer {mint_access_token(actor)}"}


def test_wizard_role(client, registrar_user):
    for method, path in [("GET", ""), ("PUT", ""), ("POST", "/check")]:
        assert (
            client.request(
                method, URL + path, headers=headers(registrar_user), json={}
            ).status_code
            == 403
        )


def test_wizard_draft_and_preview(client, db_session, admin_user):
    db_session.add_all(
        [
            QueueProfile(
                key="scan",
                title="УЗИ",
                queue_tags=["ultrasound"],
                is_active=True,
                show_on_qr_page=False,
            ),
            QueueResource(
                code="scan1", display_name="УЗИ 1", queue_tag="ultrasound", active=True
            ),
            Service(name="Scan", queue_tag="ultrasound", price=500, active=True),
            Service(
                name="Wrong route",
                service_code="SYNTHETIC-002",
                queue_tag="ultrasound",
                price=1500,
                active=True,
                requires_doctor=True,
            ),
        ]
    )
    db_session.commit()
    auth = headers(admin_user)
    before = db_session.query(ClinicSettings).count()
    state = client.get(URL, headers=auth)
    assert state.status_code == 200, state.text
    assert state.json()["version"] == 0
    preview = client.post(URL + "/check", json={"selected": ["scan"]}, headers=auth)
    assert preview.status_code == 200, preview.text
    result = preview.json()
    assert result["service_count"] == 2
    assert result["bookable_count"] == 1
    profile = result["profiles"][0]
    assert not result["ready"] and not profile["qr_ready"]
    assert profile["service_issues"] == {"unbookable": ["SYNTHETIC-002"]}
    assert (
        "unbookable" in profile["issues"] and "diagnostic_signer" in profile["issues"]
    )
    assert db_session.query(ClinicSettings).count() == before
    data = {"mode": "existing", "step": 4, "selected": ["scan"], "expected_version": 0}
    for invalid in (
        {"selected": ["other"]},
        {"selected": ["scan", "scan"]},
        {"step": 7},
        {"price": 1},
    ):
        assert (
            client.put(URL, json={**data, **invalid}, headers=auth).status_code == 422
        )
    saved = client.put(URL, headers=auth, json=data)
    assert saved.status_code == 200, saved.text
    assert saved.json()["version"] == 1
    assert client.put(URL, json=data, headers=auth).status_code == 409
    assert client.get(URL, headers=auth).json()["selected"] == ["scan"]
    assert db_session.query(DailyQueue).count() == 0
    assert db_session.query(ClinicSettings).count() == before + 1


def test_progress_key_reserved():
    import pytest
    from fastapi import HTTPException

    from app.api.v1.endpoints.admin_clinic import (
        _is_reserved_public_booking_setting_key,
        _reject_reserved_public_booking_setting_key,
    )

    key = " Clinic_Wizard_Progress "
    assert _is_reserved_public_booking_setting_key(key)
    with pytest.raises(HTTPException) as caught:
        _reject_reserved_public_booking_setting_key(key)
    assert caught.value.status_code == 409


def test_lab_readiness_requires_assignment_permissions_binding_and_room(
    client, db_session, admin_user
):
    from app.models.lab import LabTemplateServiceBinding
    from app.models.role_permission import Permission
    from app.services.lab_reporting import LabReportingService
    from tests.unit.test_lab_managed_release import (
        _approved_clinical_configuration,
        _staff,
    )

    db = db_session
    auth = headers(admin_user)
    room = QueueResource(
        code="synthetic-lab",
        display_name="SYNTHETIC-Lab",
        queue_tag="laboratory",
        active=True,
    )
    db.add_all(
        [
            QueueProfile(
                key="testing",
                queue_tags=["laboratory"],
                title="SYNTHETIC-Lab",
                is_active=True,
            ),
            room,
            Service(
                name="SYNTHETIC-Test",
                service_code="l01",
                queue_tag="laboratory",
                department_key="laboratory",
                price=100,
                active=True,
                requires_doctor=False,
            ),
        ]
    )
    primary = _staff(
        db, "primary", [Permission(name="lab:review", codename="lab:review")]
    )
    substitute = _staff(
        db, "substitute", [Permission(name="lab:release", codename="lab:release")]
    )
    db.commit()
    lab = LabReportingService(db)
    lab.list_templates()
    lab.ensure_default_template_bindings()
    binding = (
        db.query(LabTemplateServiceBinding)
        .filter_by(service_code="L01", template_code="cbc_oak")
        .one()
    )

    def check(*problems, bookable=True):
        db.commit()
        state = client.get(URL, headers=auth)
        assert state.status_code == 200, state.text
        profile = next(p for p in state.json()["profiles"] if p["key"] == "testing")
        assert profile["registration_ready"] is bookable
        assert profile["service_ready"] is (not problems)
        assert profile["result_ready"] is (not problems)
        assert set(profile["issues"]) & {
            "lab_config",
            "lab_template",
            "no_resource",
        } == set(problems)
        summary = next(
            c for c in state.json()["checks"] if c["code"] == "lab_configuration"
        )
        assert summary["status"] == ("blocked" if problems else "ok")
        assert summary["count"] == int(bool(problems))
        preview = client.post(
            URL + "/check", headers=auth, json={"selected": ["testing"]}
        )
        assert preview.status_code == 200, preview.text
        assert preview.json()["profiles"] == [profile]
        return profile

    assert "lab_approval" in check("lab_config")["issues"]
    _approved_clinical_configuration(db, primary, substitute)
    assert {"lab_qc", "lab_independent"} <= set(check("lab_config")["issues"])
    author = _staff(db, "technician", [Permission(name="lab:qc", codename="lab:qc")])
    check()
    author.is_active = False
    assert {"lab_qc", "lab_independent"} <= set(check("lab_config")["issues"])
    author.is_active = True
    primary.is_active = False
    check("lab_config")
    primary.is_active = True
    substitute.is_active = False
    check("lab_config")
    substitute.is_active = True
    binding.is_active = False
    assert check("lab_template")["service_issues"] == {"lab_template": ["l01"]}
    binding.is_active = True
    room.active = False
    check("lab_config", "no_resource", bookable=False)


def test_preview_and_repair_only_reviewed_private_names(client, db_session, admin_user):
    from app.models.clinic import Doctor
    from app.models.user import User
    from app.models.user_profile import UserProfile

    actor = User(
        username="synthetic_legacy",
        email="legacy@example.invalid",
        hashed_password="unused",
        is_active=True,
        role="Doctor",
    )
    db_session.add(actor)
    db_session.flush()
    profile = UserProfile(user_id=actor.id, full_name="SYNTHETIC-Legacy")
    doctor = Doctor(user_id=actor.id, specialty="cardiology", active=True)
    db_session.add_all([doctor, profile])
    db_session.commit()
    auth = headers(admin_user)
    candidate = client.get(URL, headers=auth).json()["names"][0]
    assert candidate["user_id"] == actor.id and not actor.full_name
    path = f"/api/v1/users/users/{actor.id}"
    data = {"repair_doctor_name": doctor.id, "full_name": candidate["name"]}
    for change in (
        {"full_name": "changed"},
        {"role": "Admin"},
        {"repair_doctor_name": doctor.id + 1000},
    ):
        assert (
            client.put(path, headers=auth, json={**data, **change}).status_code == 400
        )
    assert not actor.full_name
    doctor.show_on_website = True
    db_session.commit()
    assert not client.get(URL, headers=auth).json()["names"]
    assert client.put(path, headers=auth, json=data).status_code == 400
    doctor.show_on_website = False
    db_session.commit()
    fixed = client.put(path, headers=auth, json=data)
    assert fixed.status_code == 200, fixed.text
    assert actor.full_name == profile.full_name and not doctor.show_on_website
    assert not client.get(URL, headers=auth).json()["names"]
    assert client.put(path, headers=auth, json=data).status_code == 400


def test_runtime_role_check_has_no_side_effects(guarded_pg):  # noqa: F811
    from sqlalchemy import text
    from sqlalchemy.orm import Session

    from app.services.clinic_wizard import _registrar_connection_ready

    owner, runtime, _ = guarded_pg
    for engine, accepted in ((runtime, True), (owner, False)):
        with Session(engine) as session:
            path = session.scalar(text("SHOW search_path"))
            assert _registrar_connection_ready(session) is accepted
            assert session.scalar(text("SHOW search_path")) == path
            assert session.in_transaction()


def test_lab_author_cannot_be_only_signer(db_session, admin_user, monkeypatch):
    from app.core.config import settings
    from app.models.role_permission import Permission
    from app.services.diagnostic_lab import release_team_issues
    from tests.unit.test_lab_managed_release import (
        _approved_clinical_configuration,
        _staff,
    )

    db = db_session
    qc = Permission(name="lab:qc", codename="lab:qc")
    signer = _staff(
        db,
        "signer",
        [
            Permission(name="lab:review", codename="lab:review"),
            Permission(name="lab:release", codename="lab:release"),
            qc,
        ],
    )
    author = _staff(db, "author", [])
    _approved_clinical_configuration(db, signer, author)
    monkeypatch.setattr(settings, "LAB_RELEASE_REQUIRE_DISTINCT_REVIEWER", True)
    assert release_team_issues(db) == []
    author.is_active = False
    qc.is_active = False
    db.flush()
    assert set(release_team_issues(db)) == {"lab_independent", "lab_qc"}
    qc.is_active = True
    db.flush()
    assert release_team_issues(db) == ["lab_independent"]
    monkeypatch.setattr(settings, "LAB_RELEASE_REQUIRE_DISTINCT_REVIEWER", False)
    assert release_team_issues(db) == []
    signer.is_active = False
    db.flush()
    assert set(release_team_issues(db)) == {
        "lab_author",
        "lab_qc",
        "lab_reviewer",
        "lab_release",
    }


def test_registrar_visibility_covers_the_selection_by_profile_or_all_doctor_ids(
    client, db_session, admin_user
):
    from app.models.clinic import Doctor
    from app.models.user import User
    from app.services.registrar_tabs import REGISTRAR_TABS_CATEGORY, REGISTRAR_TABS_KEY

    auth = headers(admin_user)
    db = db_session
    doctors = []
    for i in range(2):
        user = User(
            username=f"synthetic_neuro_{i}",
            full_name=f"SYNTHETIC-Neuro-{i}",
            hashed_password="unused",
            role="Doctor",
            is_active=True,
        )
        db.add(user)
        db.flush()
        doctors.append(Doctor(user_id=user.id, specialty="neurology", active=True))
    profile = QueueProfile(key="neuro", title="SYNTHETIC-N", queue_tags=["neurology"])
    room = QueueProfile(key="scan", title="SYNTHETIC-X", queue_tags=["xray"])
    group = QueueProfile(
        key="specialists", title="SYNTHETIC-Group", queue_tags=["neurology", "xray"]
    )
    db.add_all(
        [
            *doctors,
            profile,
            room,
            group,
            QueueResource(
                code="scan", display_name="SYNTHETIC-X", queue_tag="xray", active=True
            ),
            Service(
                name="SYNTHETIC-N",
                requires_doctor=True,
                queue_tag="neurology",
                price=100,
                active=True,
            ),
            Service(name="SYNTHETIC-X", queue_tag="xray", price=100, active=True),
        ]
    )
    db.commit()

    def tab(item, visible=True):
        return {
            "target_kind": "doctor" if isinstance(item, Doctor) else "profile",
            "target_id": item.id,
            "visible": visible,
        }

    saved_tabs = ClinicSettings(key=REGISTRAR_TABS_KEY, category=REGISTRAR_TABS_CATEGORY)
    saved_tabs.value = {"version": 1, "tabs": [tab(d) for d in doctors]}
    db.add(saved_tabs)
    db.commit()
    saved = client.put(
        URL,
        headers=auth,
        json={"mode": "new", "step": 6, "selected": ["neuro"], "expected_version": 0},
    )
    assert saved.status_code == 200, saved.text

    def assert_visibility(response, hidden):
        data = response.json()
        check = next(c for c in data["checks"] if c["code"] == "registrar_tabs")
        assert check["count"] == int(hidden)
        assert check["status"] == ("warning" if hidden else "ok")
        facts = {p["key"]: p for p in data["profiles"]}
        assert facts["neuro"]["doctors"] == 2
        assert facts["neuro"]["registration_ready"]
        assert ("registrar_tab_missing" in facts["neuro"]["issues"]) == hidden
        assert "registrar_tab_missing" in facts["scan"]["issues"]
        preview = client.post(
            URL + "/check", headers=auth, json={"selected": ["neuro", "scan"]}
        )
        assert preview.json()["profiles"] == [facts["neuro"], facts["scan"]]

    assert_visibility(saved, False)
    saved_tabs.value = {
        "version": 2,
        "tabs": [tab(group), tab(doctors[0]), tab(doctors[1], False), tab(profile, False)],
    }
    db.commit()
    assert_visibility(client.get(URL, headers=auth), True)
    saved_tabs.value = {"version": 3, "tabs": [tab(profile)]}
    db.commit()
    assert_visibility(client.get(URL, headers=auth), False)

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

"""Admin doctor onboarding UX — canonical User+Doctor creation contract.

Owner decision 2026-09-01: creating a new system doctor must be ONE
operation from the Users module:

    POST /users/users  role=Doctor  +  doctor_profile{specialty=...}

Invariants under test:
- 422 matrix: Doctor without profile / sentinel / non-canonical specialty /
  doctor_profile on non-Doctor roles;
- OK matrix: canonical specialties create a linked, COMPLETE Doctor profile
  in the same transaction (User + UserProfile + Preferences + Notifications
  + Doctor — one commit);
- atomicity: Doctor failure leaves no User; User failure leaves no Doctor;
- legacy doctor-role spellings via API keep the compatibility auto-map;
- GET /admin/doctors/specialty-vocabulary exposes the onboarding registry.
"""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from pydantic import TypeAdapter, ValidationError

from app.models.clinic import Doctor
from app.models.user import User
from app.schemas.user_management import UserCreateRequest
from app.services.user_mgmt._operations import get_user_management_service

# Synthetic test credential in the repo's established pattern
# (cf. "Admin1234" in test_admin_user_reserved_email.py): obviously
# role-flavored and never used outside the test database.
_TEST_PASSWORD = 'Doctor1234'

_DOCTOR_PAYLOAD = {
    "username": "onboard_doc",
    "email": "onboard.doc@clinic.test",
    "password": _TEST_PASSWORD,
    "full_name": "Onboard Doctor",
    "role": "Doctor",
}


def _post_doctor(client: TestClient, **overrides) -> tuple[int, dict]:
    payload = {**_DOCTOR_PAYLOAD, **overrides}
    for key, _value in overrides.get("_remove", {}).items():  # type: ignore[union-attr]
        payload.pop(key, None)
    payload.pop("_remove", None)
    response = client.post("/api/v1/users/users", json=payload)
    return response.status_code, (
        response.json() if response.status_code != 422 else response.json()
    )


class TestOnboardingValidationMatrix:
    def test_doctor_without_profile_is_rejected(self, client, auth_headers):
        response = client.post(
            "/api/v1/users/users", headers=auth_headers, json=_DOCTOR_PAYLOAD
        )
        assert response.status_code == 422

    def test_doctor_with_general_sentinel_is_rejected(self, client, auth_headers):
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={**_DOCTOR_PAYLOAD, "doctor_profile": {"specialty": "general"}},
        )
        assert response.status_code == 422

    @pytest.mark.parametrize(
        "specialty", ["dental", "stomatology", "dentist", "Cardiology", "kardio", ""]
    )
    def test_doctor_with_non_canonical_specialty_is_rejected(
        self, client, auth_headers, specialty
    ):
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={**_DOCTOR_PAYLOAD, "doctor_profile": {"specialty": specialty}},
        )
        assert response.status_code == 422

    def test_doctor_with_unknown_specialty_is_rejected(self, client, auth_headers):
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={**_DOCTOR_PAYLOAD, "doctor_profile": {"specialty": "neurology"}},
        )
        assert response.status_code == 422

    def test_doctor_profile_on_non_doctor_role_is_rejected(self, client, auth_headers):
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={
                "username": "plain_reg",
                "email": "plain.reg@clinic.test",
                "password": _TEST_PASSWORD,
                "full_name": "Plain Registrar",
                "role": "Registrar",
                "doctor_profile": {"specialty": "cardiology"},
            },
        )
        assert response.status_code == 422

    def test_doctor_profile_on_legacy_doctor_role_is_rejected(
        self, client, auth_headers
    ):
        """Legacy spellings are a compatibility surface without a UI path:
        they must keep the auto-map, not the canonical block."""
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={
                "username": "legacy_cardio",
                "email": "legacy.cardio@clinic.test",
                "password": _TEST_PASSWORD,
                "full_name": "Legacy Cardio",
                "role": "cardio",
                "doctor_profile": {"specialty": "cardiology"},
            },
        )
        assert response.status_code == 422


class TestOnboardingSuccess:
    def test_admin_display_name_stays_in_sync_without_website_publication(
        self, client, auth_headers, db_session
    ):
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={
                **_DOCTOR_PAYLOAD,
                "username": "synthetic_display",
                "email": "synthetic-display@example.invalid",
                "full_name": "SYNTHETIC-Display",
                "doctor_profile": {"specialty": "cardiology"},
            },
        )
        assert response.status_code == 200
        user = db_session.query(User).filter_by(username="synthetic_display").one()
        user_id = user.id

        def assert_private_name(expected: str | None) -> None:
            db_session.expire_all()
            assert user.full_name == user.profile.full_name == expected
            doctor = db_session.query(Doctor).filter_by(user_id=user_id).one()
            assert doctor.show_on_website is False

        assert_private_name("SYNTHETIC-Display")
        for changes, expected in (
            ({"first_name": "SYNTHETIC-First"}, "SYNTHETIC-Display"),
            ({"full_name": "SYNTHETIC-Renamed"}, "SYNTHETIC-Renamed"),
            ({"full_name": None}, None),
        ):
            response = client.put(
                f"/api/v1/users/users/{user_id}", headers=auth_headers, json=changes
            )
            assert response.status_code == 200
            assert_private_name(expected)

    @pytest.mark.parametrize("specialty", ["cardiology", "dermatology", "dentistry"])
    def test_canonical_onboarding_creates_complete_doctor(
        self, client, auth_headers, db_session, specialty
    ):
        username = f"onboard_{specialty}"
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={
                "username": username,
                "email": f"{username}@clinic.test",
                "password": _TEST_PASSWORD,
                "full_name": f"Onboard {specialty}",
                "role": "Doctor",
                "doctor_profile": {
                    "specialty": specialty,
                    "cabinet": "12",
                    "price_default": 150000,
                },
            },
        )
        assert response.status_code == 200, response.text

        user = db_session.query(User).filter(User.username == username).first()
        assert user is not None and user.role == "Doctor"
        doctor = db_session.query(Doctor).filter(Doctor.user_id == user.id).first()
        assert doctor is not None, "linked Doctor profile must exist"
        assert doctor.user_id == user.id
        assert doctor.specialty == specialty
        from app.services.user_mgmt._base import is_doctor_profile_incomplete

        assert is_doctor_profile_incomplete(doctor.specialty) is False
        assert doctor.cabinet == "12"

    def test_optional_fields_use_doctor_defaults(
        self, client, auth_headers, db_session
    ):
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={
                **_DOCTOR_PAYLOAD,
                "doctor_profile": {"specialty": "cardiology"},
            },
        )
        assert response.status_code == 200, response.text
        doctor = (
            db_session.query(Doctor)
            .join(User, Doctor.user_id == User.id)
            .filter(User.username == _DOCTOR_PAYLOAD["username"])
            .first()
        )
        assert doctor is not None
        assert doctor.start_number_online == 1
        assert doctor.max_online_per_day == 15


def test_admin_doctor_profile_persists_optional_experience_years(
    client, auth_headers, test_doctor, db_session
):
    response = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"experience_years": 24},
    )
    assert response.status_code == 200, response.text
    assert response.json()["experience_years"] == 24
    db_session.refresh(test_doctor)
    assert test_doctor.experience_years == 24

    invalid = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"experience_years": -1},
    )
    assert invalid.status_code == 422

    out_of_range = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"experience_years": 2_147_483_648},
    )
    assert out_of_range.status_code == 422

    create_out_of_range = client.post(
        "/api/v1/admin/doctors",
        headers=auth_headers,
        json={"specialty": "cardiology", "experience_years": 2_147_483_648},
    )
    assert create_out_of_range.status_code == 422

    maximum_supported = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"experience_years": 100},
    )
    assert maximum_supported.status_code == 200, maximum_supported.text
    assert maximum_supported.json()["experience_years"] == 100

    cleared = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"experience_years": None},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["experience_years"] is None
    db_session.refresh(test_doctor)
    assert test_doctor.experience_years is None


def test_admin_doctor_profile_persists_only_supported_professional_categories(
    client, auth_headers, test_doctor, db_session
):
    response = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"professional_category": "highest"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["professional_category"] == "highest"
    db_session.refresh(test_doctor)
    assert test_doctor.professional_category == "highest"

    invalid = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"professional_category": "honorary"},
    )
    assert invalid.status_code == 422

    cleared = client.put(
        f"/api/v1/admin/doctors/{test_doctor.id}",
        headers=auth_headers,
        json={"professional_category": None},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["professional_category"] is None
    db_session.refresh(test_doctor)
    assert test_doctor.professional_category is None


def test_doctor_professional_category_database_constraint_rejects_unknown_value(
    test_doctor, db_session
):
    from sqlalchemy.exc import IntegrityError

    test_doctor.professional_category = "honorary"
    db_session.add(test_doctor)
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()
    db_session.refresh(test_doctor)
    assert test_doctor.professional_category is None


class TestOnboardingAtomicity:
    def test_doctor_failure_leaves_no_user(
        self, client, auth_headers, db_session, monkeypatch
    ):
        """Regression (owner invariant): if Doctor creation fails inside the
        transaction, the User must NOT remain created."""
        from app.services.user_mgmt import _core as user_mgmt_core

        def _boom(*args, **kwargs):
            raise RuntimeError("injected doctor failure")

        monkeypatch.setattr(user_mgmt_core, "Doctor", _boom)
        service = get_user_management_service()

        request = TypeAdapter(UserCreateRequest).validate_python(
            {**_DOCTOR_PAYLOAD, "doctor_profile": {"specialty": "cardiology"}}
        )
        success, _message, user = service.create_user(db_session, request, created_by=1)
        assert success is False
        remaining = (
            db_session.query(User)
            .filter(User.username == _DOCTOR_PAYLOAD["username"])
            .first()
        )
        assert remaining is None, "rollback must remove the half-created User"

    def test_user_failure_leaves_no_doctor(self, client, auth_headers, db_session):
        """Duplicate username fails the User step; no Doctor row may appear."""
        service = get_user_management_service()
        request = TypeAdapter(UserCreateRequest).validate_python(
            {**_DOCTOR_PAYLOAD, "doctor_profile": {"specialty": "cardiology"}}
        )
        success, _message, _user = service.create_user(
            db_session, request, created_by=1
        )
        assert success is True

        duplicate = TypeAdapter(UserCreateRequest).validate_python(
            {
                **_DOCTOR_PAYLOAD,
                "email": "second.mail@clinic.test",
                "doctor_profile": {"specialty": "cardiology"},
            }
        )
        success2, _message2, _user2 = service.create_user(
            db_session, duplicate, created_by=1
        )
        assert success2 is False

        doctors = (
            db_session.query(Doctor)
            .join(User, Doctor.user_id == User.id)
            .filter(User.username == _DOCTOR_PAYLOAD["username"])
            .all()
        )
        assert len(doctors) == 1, "failed duplicate must not add a second Doctor"


class TestLegacyRoleCompatibility:
    def test_legacy_cardio_role_keeps_auto_map(self, client, auth_headers, db_session):
        response = client.post(
            "/api/v1/users/users",
            headers=auth_headers,
            json={
                "username": "legacy_automap",
                "email": "legacy.automap@clinic.test",
                "password": _TEST_PASSWORD,
                "full_name": "Legacy Automap",
                "role": "cardio",
            },
        )
        assert response.status_code == 200, response.text
        doctor = (
            db_session.query(Doctor)
            .join(User, Doctor.user_id == User.id)
            .filter(User.username == "legacy_automap")
            .first()
        )
        assert doctor is not None
        assert doctor.specialty == "cardiology"


class TestConditionalCreateContract:
    """Codex P2: the conditional requirement must live in the published
    contract, not only in the runtime validator."""

    def test_union_accepts_every_pattern_role(self):
        """Equivalence with the legacy role pattern: no previously accepted
        role value may start failing validation after the union refactor."""
        import re as _re

        from pydantic import TypeAdapter

        from app.schemas.user_management import _USER_MANAGEMENT_ROLE_PATTERN

        adapter = TypeAdapter(UserCreateRequest)
        pattern = _re.compile(_USER_MANAGEMENT_ROLE_PATTERN)
        # every value the legacy regex accepts must validate via the union
        # REC-1 (main): 'Receptionist' is write-frozen (filter-only), so it
        # is intentionally absent from the create union.
        # M-1 (main post-#3032): 'Manager' is equally write-frozen — the
        # merged vocabulary rejects it on create (asserted below).
        accepted = [
            "Admin",
            "Registrar",
            "Doctor",
            "Cashier",
            "Lab",
            "Patient",
            "SuperAdmin",
        ] + [
            "cardio",
            "cardiologist",
            "cardiology",
            "dentist",
            "dentistry",
            "derma",
            "dermatologist",
            "dermatology",
            "doctor",
        ]
        for role in accepted:
            assert pattern.match(role), f"test data drift: {role}"
            payload = {
                "username": f"equiv_{role}",
                "email": f"equiv_{role}@clinic.test",
                "password": _TEST_PASSWORD,
                "role": role,
            }
            if role == "Doctor":
                payload["doctor_profile"] = {"specialty": "cardiology"}
            adapter.validate_python(payload)  # must not raise

        # M-1 (main post-#3032): deprecated legacy roles stay rejected by the
        # union — the write freeze survives the discriminated-union refactor
        # for BOTH deprecated spellings.
        for frozen in ("Manager", "Receptionist"):
            assert not pattern.match(frozen), f"write freeze regression: {frozen}"
            with pytest.raises(ValidationError):
                adapter.validate_python(
                    {
                        "username": "frozen_probe",
                        "email": "frozen_probe@clinic.test",
                        "password": _TEST_PASSWORD,
                        "role": frozen,
                    }
                )

    def test_openapi_publishes_conditional_requirement(self):
        """The committed OpenAPI spec must describe the Doctor variant with
        doctor_profile REQUIRED via oneOf + role discriminator."""
        from pathlib import Path

        # Anchor by parent traversal, not parents[2]: under mutmut the test
        # copy lives in backend/mutants/tests/integration/, where parents[2]
        # resolves to backend/mutants/ - and openapi.json is not copied into
        # the mutants sandbox (nightly mutation run failed on this, #3103).
        spec_path = next(
            (
                p / "openapi.json"
                for p in Path(__file__).resolve().parents
                if (p / "openapi.json").is_file()
            ),
            None,
        )
        assert (
            spec_path is not None
        ), "openapi.json not found in any parent directory of the test file"
        spec = json.loads(spec_path.read_text(encoding="utf-8"))

        body = spec["paths"]["/api/v1/users/users"]["post"]["requestBody"]["content"][
            "application/json"
        ]["schema"]
        one_of = body.get("oneOf")
        assert one_of, "create request must be a oneOf of role variants"

        schemas = spec["components"]["schemas"]
        doctor_refs = [
            ref["$ref"].rsplit("/", 1)[-1]
            for ref in one_of
            if "DoctorUserCreateRequest" in ref["$ref"]
        ]
        assert doctor_refs, "DoctorUserCreateRequest variant missing from oneOf"
        doctor_schema = schemas[doctor_refs[0]]
        assert "doctor_profile" in doctor_schema.get(
            "required", []
        ), "doctor_profile must be REQUIRED in the published Doctor variant"

        non_doctor_refs = [
            ref["$ref"].rsplit("/", 1)[-1]
            for ref in one_of
            if "NonDoctorUserCreateRequest" in ref["$ref"]
        ]
        assert non_doctor_refs
        non_doctor_schema = schemas[non_doctor_refs[0]]
        assert "doctor_profile" not in non_doctor_schema.get("required", [])
        assert non_doctor_schema["properties"]["doctor_profile"]["type"] == "null"

        assert body.get("discriminator", {}).get("propertyName") == "role"


def test_doctor_profile_price_precision_contract():
    """Codex round-6 P2: doctors.price_default is Numeric(10, 2) —
    DoctorProfileCreate rejects values beyond the column precision with a
    field-level 422 (no driver overflow rolling back the onboarding txn)."""
    from decimal import Decimal

    from app.schemas.user_management import DoctorProfileCreate

    # boundary values pass
    ok = DoctorProfileCreate(
        specialty="cardiology", price_default=Decimal("99999999.99")
    )
    assert ok.price_default == Decimal("99999999.99")
    ok2 = DoctorProfileCreate(specialty="cardiology", price_default=Decimal("0"))
    assert ok2.price_default == Decimal("0")
    # more than 2 decimal places -> validation error
    with pytest.raises(ValidationError):
        DoctorProfileCreate(specialty="cardiology", price_default=Decimal("100.555"))
    # 9 integer digits -> beyond Numeric(10,2) -> validation error
    with pytest.raises(ValidationError):
        DoctorProfileCreate(specialty="cardiology", price_default=Decimal("100000000"))
    # None stays legal (price optional)
    assert DoctorProfileCreate(specialty="cardiology").price_default is None


def test_doctor_profile_price_string_branch_contract():
    """Codex round-10 P2: the published JSON schema advertises
    price_default as number|string. The string branch is pinned to the
    Numeric(10, 2) precision (^[+]?[0-9]{1,8}(\\.[0-9]{1,2})?$), so every
    schema-valid string converts to a Decimal that passes the range and
    scale validation — no schema-valid request can receive a 422."""
    from decimal import Decimal

    from app.schemas.user_management import _PRICE_STRING_PATTERN, DoctorProfileCreate

    # strings the published pattern admits convert cleanly
    ok = DoctorProfileCreate(specialty="cardiology", price_default="150000")
    assert ok.price_default == Decimal("150000")
    ok2 = DoctorProfileCreate(specialty="cardiology", price_default="+99999999.99")
    assert ok2.price_default == Decimal("99999999.99")

    # strings the pattern must reject — and Pydantic does reject them:
    # three decimals (scale), 9 integer digits (range), negative (ge=0)
    for bad in ("1.234", "999999999.99", "-5", "100000000"):
        with pytest.raises(ValidationError):
            DoctorProfileCreate(specialty="cardiology", price_default=bad)

    # belt and braces: the pattern itself rejects the same values
    import re

    for bad in ("1.234", "999999999.99", "-5", "100000000"):
        assert re.match(_PRICE_STRING_PATTERN, bad) is None, bad
    for good in ("150000", "99999999.99", "0.01", "+150000"):
        assert re.match(_PRICE_STRING_PATTERN, good), good


def test_first_shift_never_replaces_existing_schedule(client, auth_headers, db_session):
    payload = {**_DOCTOR_PAYLOAD, "doctor_profile": {"specialty": "cardiology"}}
    assert client.post("/api/v1/users/users", headers=auth_headers, json=payload).status_code == 200
    doctor = db_session.query(Doctor).join(User).filter(User.username == payload["username"]).one()
    url = f"/api/v1/admin/doctors/{doctor.id}/schedule"
    first = {"weekday": 1, "start_time": "08:00", "end_time": "15:00"}

    def write(shifts):
        return client.put(url, headers=auth_headers, json={
            "schedules": shifts, "only_if_empty": True,
        })

    for invalid in ([], [first, first], [{**first, "start_time": "16:00"}]):
        assert write(invalid).status_code == 422
    created = write([first])
    assert created.status_code == 200
    assert write([{**first, "weekday": 5}]).status_code == 409
    assert client.get(url, headers=auth_headers).json() == created.json()

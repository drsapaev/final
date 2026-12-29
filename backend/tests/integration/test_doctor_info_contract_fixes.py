"""Contract regressions for the doctor-info audit fixes.

Covers NOTIFYDOCLISTEMPTY-BE-001, NOTIFYDOCACTIVEFILTER-BE-001,
NOTIFYDOCSPECWILDCARD-BE-001, NOTIFYDOCPHONEPROFILE-BE-001,
NOTIFYDOCUNKNOWN-BE-001 and NOTIFYDOCDBFAILMASK-BE-001.
"""

from __future__ import annotations

import pytest

from app.api.v1.endpoints import doctor_info as doctor_info_endpoint
from app.core.security import get_password_hash
from app.models.clinic import Doctor
from app.models.user import User
from app.models.user_profile import UserProfile
from app.services.doctor_info_service import DoctorInfoService

pytestmark = pytest.mark.integration


def _user(db_session, username: str, *, active: bool = True) -> User:
    user = User(
        username=username,
        email=f"{username}@example.test",
        full_name=f"User {username}",
        hashed_password=get_password_hash("doctor123"),
        role="Doctor",
        is_active=active,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


def _doctor(
    db_session,
    username: str,
    *,
    specialty: str,
    active: bool = True,
    phone: str | None = None,
) -> Doctor:
    user = _user(db_session, username)
    if phone is not None:
        db_session.add(UserProfile(user_id=user.id, phone=phone))
        db_session.commit()
    doctor = Doctor(
        user_id=user.id,
        specialty=specialty,
        active=active,
        cabinet="305",
    )
    db_session.add(doctor)
    db_session.commit()
    db_session.refresh(doctor)
    db_session.expire_all()
    return doctor


class TestDoctorInfoContractFixes:
    def test_missing_doctor_returns_404(self, client, auth_headers):
        response = client.get(
            "/api/v1/doctor-info/doctors/999999",
            headers=auth_headers,
        )

        assert response.status_code == 404, response.text

    def test_existing_inactive_doctor_is_explicit_not_404(
        self, client, db_session, auth_headers
    ):
        doctor = _doctor(
            db_session,
            "notifydoc_inactive_row",
            specialty="cardiology",
            active=False,
        )

        response = client.get(
            f"/api/v1/doctor-info/doctors/{doctor.id}",
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        assert response.json()["is_active"] is False

    def test_unfiltered_list_returns_doctors(self, client, db_session, auth_headers):
        doctor = _doctor(
            db_session,
            "notifydoc_list_row",
            specialty="therapy",
        )

        response = client.get(
            "/api/v1/doctor-info/doctors",
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        ids = {row["id"] for row in response.json()["doctors"]}
        assert doctor.id in ids

    def test_active_only_false_includes_inactive_doctor(
        self, client, db_session, auth_headers
    ):
        doctor = _doctor(
            db_session,
            "notifydoc_inactive_filter",
            specialty="neurology",
            active=False,
        )

        active_response = client.get(
            "/api/v1/doctor-info/doctors",
            params={"specialization": "neurology", "active_only": "true"},
            headers=auth_headers,
        )
        assert active_response.status_code == 200, active_response.text
        assert doctor.id not in {row["id"] for row in active_response.json()["doctors"]}

        all_response = client.get(
            "/api/v1/doctor-info/doctors",
            params={"specialization": "neurology", "active_only": "false"},
            headers=auth_headers,
        )
        assert all_response.status_code == 200, all_response.text
        assert doctor.id in {row["id"] for row in all_response.json()["doctors"]}

    @pytest.mark.parametrize("pattern", ["%", "_", "cardio%"])
    def test_specialization_wildcards_are_literal(
        self, client, db_session, auth_headers, pattern
    ):
        doctor = _doctor(
            db_session,
            f"notifydoc_wildcard_{abs(hash(pattern))}",
            specialty="cardiology",
        )

        response = client.get(
            "/api/v1/doctor-info/doctors",
            params={"specialization": pattern},
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        assert doctor.id not in {row["id"] for row in response.json()["doctors"]}

    def test_doctor_phone_comes_from_profile(self, client, db_session, auth_headers):
        doctor = _doctor(
            db_session,
            "notifydoc_phone_profile",
            specialty="dermatology",
            phone="+998901112233",
        )

        response = client.get(
            f"/api/v1/doctor-info/doctors/{doctor.id}",
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        assert response.json()["phone"] == "+998901112233"

    def test_strict_read_reraises_database_errors(self):
        class BrokenDatabase:
            def query(self, *args, **kwargs):
                raise RuntimeError("database is down")

        service = DoctorInfoService(BrokenDatabase())

        with pytest.raises(RuntimeError, match="database is down"):
            service.get_doctor_full_info(1, strict=True)

        # Notification callers keep the lenient fallback.
        fallback = service.get_doctor_full_info(1)
        assert fallback is not None
        assert fallback["full_name"] == "Врач #1"

    def test_endpoint_database_failure_returns_500(
        self, client, auth_headers, monkeypatch
    ):
        class BrokenService:
            def get_doctor_full_info(self, doctor_id, *, strict=False):
                raise RuntimeError("database is down")

        monkeypatch.setattr(
            doctor_info_endpoint,
            "get_doctor_info_service",
            lambda db: BrokenService(),
        )

        response = client.get(
            "/api/v1/doctor-info/doctors/1",
            headers=auth_headers,
        )

        assert response.status_code == 500, response.text

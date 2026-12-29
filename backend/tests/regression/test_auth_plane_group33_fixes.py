"""Fail-first regression tests for audit group-33 auth-plane findings.

Covers (remediation registry, issue #4063):
- AUTH-BE-001: GET /sessions and GET /status compared a timezone-aware
  ``expires_at`` (DateTime(timezone=True) on PostgreSQL) against naive
  ``datetime.utcnow()`` — TypeError swallowed by the blanket handler and
  returned as a generic 500. The in-file logout-path docstring records the
  same class breaking revocation in production (Sentry 3E, #3122).
- AUTH-BE-002: POST /authentication/password-reset was an email-existence
  oracle (400 + "Пользователь с таким email не найден" vs 200 + expires_at).

AUTH-BE-005 (CSRF Secure flag) was refuted during remediation — see the
note at the bottom of this file and the registry justification.

The SQLite test DB returns naive datetimes, which is exactly why the
production break (aware column) stayed invisible locally: these tests inject
aware ``expires_at`` values through the CRUD boundary instead of relying on
the driver.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from app.api.v1.endpoints import authentication as auth_module


@pytest.fixture(autouse=True)
def no_delivery(monkeypatch):
    monkeypatch.setattr(auth_module, "schedule_email_reset", lambda email, binding: True)


def _fake_session(expires_at: datetime) -> SimpleNamespace:
    now = datetime.now(UTC)
    return SimpleNamespace(
        id=101,
        user_id=1,
        created_at=now - timedelta(hours=1),
        expires_at=expires_at,
        revoked=False,
        revoked_at=None,
        ip="127.0.0.1",
        user_agent="pytest",
    )


class TestAuthBE001TimezoneAwareExpiry:
    def test_sqlite_roundtrip_session_expiry_on_both_routes(
        self, client, auth_headers, admin_user, db_session
    ):
        from app.models.authentication import UserSession

        now = datetime.now(UTC)
        rows = [
            UserSession(user_id=admin_user.id, expires_at=now + timedelta(hours=1), revoked=False),
            UserSession(user_id=admin_user.id, expires_at=now - timedelta(hours=1), revoked=False),
            UserSession(user_id=admin_user.id, expires_at=now + timedelta(hours=1), revoked=True),
        ]
        db_session.add_all(rows)
        db_session.commit()
        ids = [row.id for row in rows]
        db_session.expire_all()
        assert db_session.get(UserSession, ids[0]).expires_at.tzinfo is None

        response = client.get("/api/v1/authentication/sessions", headers=auth_headers)
        assert response.status_code == 200, response.text
        states = {item["id"]: item["is_active"] for item in response.json()["sessions"]}
        assert [states[id_] for id_ in ids] == [True, False, False]

        status = client.get("/api/v1/authentication/status", headers=auth_headers)
        assert status.status_code == 200, status.text
        assert status.json()["session"]["id"] == ids[0]
        assert status.json()["session"]["is_active"] is True

    def test_sessions_list_survives_timezone_aware_expiry(
        self, client, auth_headers, admin_user, db_session, monkeypatch
    ):
        aware = datetime.now(UTC) + timedelta(days=1)
        monkeypatch.setattr(
            auth_module.user_session,
            "get_by_user_id",
            lambda db, user_id: [_fake_session(aware)],
        )

        response = client.get("/api/v1/authentication/sessions", headers=auth_headers)

        assert response.status_code == 200, response.text
        sessions = response.json()["sessions"]
        assert sessions, "stubbed session row must be returned"
        assert sessions[0]["is_active"] is True
        assert sessions[0]["revoked"] is False

    def test_status_survives_timezone_aware_expiry(
        self, client, auth_headers, admin_user, db_session, monkeypatch
    ):
        aware = datetime.now(UTC) + timedelta(days=1)
        monkeypatch.setattr(
            auth_module.user_session,
            "get_active_sessions",
            lambda db, user_id: [_fake_session(aware)],
        )

        response = client.get("/api/v1/authentication/status", headers=auth_headers)

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["authenticated"] is True
        assert body["session"]["is_active"] is True

    def test_expired_aware_session_is_reported_inactive(
        self, client, auth_headers, admin_user, db_session, monkeypatch
    ):
        """Negative case: an aware expiry in the past must read inactive."""
        expired_aware = datetime.now(UTC) - timedelta(days=1)
        monkeypatch.setattr(
            auth_module.user_session,
            "get_by_user_id",
            lambda db, user_id: [_fake_session(expired_aware)],
        )

        response = client.get("/api/v1/authentication/sessions", headers=auth_headers)

        assert response.status_code == 200
        assert response.json()["sessions"][0]["is_active"] is False


class TestAuthBE002PasswordResetUniformResponse:
    def test_unknown_email_gets_uniform_success_response(self, client, db_session):
        response = client.post(
            "/api/v1/authentication/password-reset",
            json={"email": "no-such-user-404@example.com"},
        )

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["success"] is True
        # No machine-readable discriminator for unknown emails.
        assert not body.get("data")

    def test_known_email_response_is_identical_in_shape(
        self, client, db_session, admin_user
    ):
        """Negative case: registered emails must not carry extra fields."""
        unknown = client.post(
            "/api/v1/authentication/password-reset",
            json={"email": "no-such-user-404@example.com"},
        )
        known = client.post(
            "/api/v1/authentication/password-reset",
            json={"email": admin_user.email},
        )

        assert known.status_code == unknown.status_code
        known_body = known.json()
        unknown_body = unknown.json()
        assert set(known_body.keys()) == set(unknown_body.keys())
        assert known_body == unknown_body
        # The old success shape leaked expires_at only for known emails.
        assert not (known_body.get("data") or {}).get("expires_at")

    def test_scheduled_request_keeps_uniform_success_response(self, client, admin_user):
        response = client.post(
            "/api/v1/authentication/password-reset",
            json={"email": admin_user.email},
        )

        assert response.status_code == 200, response.text
        assert response.json() == {
            "success": True,
            "message": (
                "Если пользователь с таким email существует, "
                "ссылка для сброса отправлена"
            ),
            "data": None,
        }


# AUTH-BE-005 (CSRF Secure flag keyed to os.getenv) was REFUTED during
# remediation: the pinned SameSite contract (PR #3407,
# tests/integration/test_csrf_cookie_samesite.py) deliberately keys the flag
# to the runtime ENV variable, and core/config.py load_dotenv() syncs
# backend/.env into the process environment before any request, so
# os.getenv("ENV") always reflects the settings-loaded value. Its original
# fail-first probes were removed when CI's own pinned contract disproved the
# finding; see registry justification for the full evidence chain.


class TestAuthBE004SessionTwoFactorStatus:
    """AUTH-BE-004: /status must report the presented session's 2FA state.

    The pre-fix endpoint answered ``two_factor_verified`` from the profile-level
    ``two_factor_enabled`` flag, so an enrolled account looked verified even in
    a session that never proved a second factor. The signed
    ``two_factor_verified`` claim now travels with the access/refresh pair and
    ``/status`` reads it from the presented bearer token.
    """

    PASSWORD = "".join(("Passw0rd", "!", "123"))

    @staticmethod
    def _make_user(db_session, username: str, role: str):
        from app.core.security import get_password_hash
        from app.models.user import User

        user = User(
            username=username,
            email=f"{username}@test.local",
            full_name=f"Session {username}",
            hashed_password=get_password_hash(
                TestAuthBE004SessionTwoFactorStatus.PASSWORD
            ),
            role=role,
            is_active=True,
            is_superuser=False,
        )
        db_session.add(user)
        db_session.commit()
        db_session.refresh(user)
        return user

    @staticmethod
    def _claims(token: str) -> dict:
        import jwt

        from app.core.config import settings

        return jwt.decode(
            token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
        )

    @staticmethod
    def _status(client, token: str):
        return client.get(
            "/api/v1/authentication/status",
            headers={"Authorization": f"Bearer {token}"},
        )

    def test_login_without_2fa_reports_unverified_session(self, client, db_session):
        user = self._make_user(db_session, "be004_plain", "Doctor")
        login = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": self.PASSWORD},
        )
        assert login.status_code == 200, login.text
        body = login.json()
        assert body["access_token"]
        assert self._claims(body["access_token"])["two_factor_verified"] is False
        assert self._claims(body["refresh_token"])["two_factor_verified"] is False

        status = self._status(client, body["access_token"])
        assert status.status_code == 200, status.text
        assert status.json()["two_factor_required"] is False
        assert status.json()["two_factor_verified"] is False

    def test_profile_enabled_session_without_claim_is_unverified(
        self, client, db_session
    ):
        from app.models.two_factor_auth import TwoFactorAuth
        from app.services.authentication_service import get_authentication_service

        user = self._make_user(db_session, "be004_profile2fa", "Doctor")
        db_session.add(
            TwoFactorAuth(
                user_id=user.id,
                totp_secret="JBSWY3DPEHPK3PXP",
                totp_enabled=True,
                totp_verified=True,
            )
        )
        db_session.commit()

        # Models a token minted before this contract (or by an issuer that did
        # not prove a factor): no signed session-level claim.
        token = get_authentication_service().create_access_token(
            {
                "sub": str(user.id),
                "username": user.username,
                "role": user.role,
                "is_active": True,
                "is_superuser": False,
                "auth_epoch": user.auth_epoch,
            }
        )

        status = self._status(client, token)
        assert status.status_code == 200, status.text
        # Pre-fix both fields were derived from the profile flag, answering
        # two_factor_verified=true for this never-verified session.
        assert status.json()["two_factor_required"] is True
        assert status.json()["two_factor_verified"] is False

    def test_verify_setup_reports_verified_and_refresh_keeps_claim(
        self, client, db_session
    ):
        from app.services.two_factor_service import get_two_factor_service

        user = self._make_user(db_session, "be004_admin", "Admin")
        login = client.post(
            "/api/v1/authentication/login",
            json={"username": user.username, "password": self.PASSWORD},
        )
        assert login.status_code == 200, login.text
        enrollment_token = login.json()["enrollment_token"]
        assert enrollment_token

        setup = client.post(
            "/api/v1/2fa/setup", json={"enrollment_token": enrollment_token}
        )
        assert setup.status_code == 200, setup.text
        secret = setup.json()["secret_key"]
        code = get_two_factor_service().generate_totp_code(secret)
        verify = client.post(
            "/api/v1/2fa/verify-setup",
            json={"enrollment_token": enrollment_token, "totp_code": code},
        )
        assert verify.status_code == 200, verify.text
        verified = verify.json()
        assert verified["success"] is True
        assert self._claims(verified["access_token"])["two_factor_verified"] is True

        status = self._status(client, verified["access_token"])
        assert status.status_code == 200, status.text
        assert status.json()["two_factor_required"] is True
        assert status.json()["two_factor_verified"] is True

        refreshed = client.post(
            "/api/v1/authentication/refresh",
            json={"refresh_token": verified["refresh_token"]},
        )
        assert refreshed.status_code == 200, refreshed.text
        rotated = refreshed.json()
        assert self._claims(rotated["access_token"])["two_factor_verified"] is True
        assert self._claims(rotated["refresh_token"])["two_factor_verified"] is True

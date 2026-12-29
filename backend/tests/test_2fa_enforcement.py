"""
Тесты принудительного 2FA для критичных ролей (Admin, Cashier).

Проверяет:
- Admin/Cashier не могут войти без настройки 2FA
- Admin/Cashier могут войти с правильным OTP после настройки 2FA
- Admin/Cashier не могут войти с неправильным OTP
"""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.security import get_password_hash
from app.models.two_factor_auth import TwoFactorAuth, TwoFactorBackupCode
from app.models.user import User
from app.services.two_factor_service import get_two_factor_service

@pytest.fixture
def admin_user_without_2fa(db_session: Session, admin_password: str) -> User:
    """Создает тестового админа БЕЗ настроенной 2FA"""
    # Проверяем, не существует ли уже пользователь
    existing = db_session.query(User).filter(User.username == "test_admin_2fa").first()
    if existing:
        # Удаляем связанные записи 2FA перед удалением пользователя
        from app.models.two_factor_auth import TwoFactorAuth
        two_fa = db_session.query(TwoFactorAuth).filter(TwoFactorAuth.user_id == existing.id).first()
        if two_fa:
            db_session.delete(two_fa)
        db_session.delete(existing)
        db_session.commit()

    user = User(
        username="test_admin_2fa",
        email="admin2fa@test.com",
        full_name="Test Admin 2FA",
        hashed_password=get_password_hash(admin_password),
        role="Admin",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


@pytest.fixture
def cashier_user_without_2fa(db_session: Session) -> User:
    """Создает тестового кассира БЕЗ настроенной 2FA"""
    # Проверяем, не существует ли уже пользователь
    existing = db_session.query(User).filter(User.username == "test_cashier_2fa").first()
    if existing:
        db_session.delete(existing)
        db_session.commit()

    user = User(
        username="test_cashier_2fa",
        email="cashier2fa@test.com",
        full_name="Test Cashier 2FA",
        hashed_password=get_password_hash("cashier123"),
        role="Cashier",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


@pytest.fixture
def admin_user_with_2fa(db_session: Session, admin_user_without_2fa: User) -> tuple[User, str]:
    """Создает тестового админа С настроенной 2FA и возвращает secret"""
    service = get_two_factor_service()

    # Генерируем secret
    secret = service.generate_totp_secret()

    # Создаем объект 2FA напрямую
    two_factor_auth = TwoFactorAuth(
        user_id=admin_user_without_2fa.id,
        totp_secret=secret,
        totp_enabled=True,
        totp_verified=True,
        recovery_enabled=False,
    )
    db_session.add(two_factor_auth)
    db_session.flush()  # Получаем ID для backup кодов

    # Создаем backup коды
    backup_codes = service.generate_backup_codes()
    for code in backup_codes:
        backup_code = TwoFactorBackupCode(
            two_factor_auth_id=two_factor_auth.id,
            code=code,
            used=False,
        )
        db_session.add(backup_code)

    db_session.commit()
    db_session.refresh(admin_user_without_2fa)

    return admin_user_without_2fa, secret


@pytest.fixture
def cashier_user_with_2fa(db_session: Session, cashier_user_without_2fa: User) -> tuple[User, str]:
    """Создает тестового кассира С настроенной 2FA и возвращает secret"""
    service = get_two_factor_service()

    # Генерируем secret
    secret = service.generate_totp_secret()

    # Создаем объект 2FA напрямую
    two_factor_auth = TwoFactorAuth(
        user_id=cashier_user_without_2fa.id,
        totp_secret=secret,
        totp_enabled=True,
        totp_verified=True,
        recovery_enabled=False,
    )
    db_session.add(two_factor_auth)
    db_session.flush()  # Получаем ID для backup кодов

    # Создаем backup коды
    backup_codes = service.generate_backup_codes()
    for code in backup_codes:
        backup_code = TwoFactorBackupCode(
            two_factor_auth_id=two_factor_auth.id,
            code=code,
            used=False,
        )
        db_session.add(backup_code)

    db_session.commit()
    db_session.refresh(cashier_user_without_2fa)

    return cashier_user_without_2fa, secret


class Test2FAEnforcement:
    """Тесты принудительного 2FA для критичных ролей"""

    def test_fallback_login_paths_are_disabled_by_default(self, client: TestClient):
        """Legacy/fallback login routes must not issue tokens in default settings."""
        assert settings.ENABLE_FALLBACK_AUTH is False

        checks = [
            (
                "/api/v1/auth/minimal-login",
                {"json": {"username": "unused_user", "password": "unused_password"}},
            ),
            (
                "/api/v1/auth/simple-login",
                {"json": {"username": "unused_user", "password": "unused_password"}},
            ),
            (
                "/api/v1/auth/json-login",
                {"json": {"username": "unused_user", "password": "unused_password"}},
            ),
            (
                "/api/v1/auth/login",
                {"data": {"username": "unused_user", "password": "unused_password"}},
            ),
        ]

        for path, kwargs in checks:
            response = client.post(path, **kwargs)
            assert response.status_code == 404
            assert "access_token" not in response.text

    def test_canonical_login_does_not_issue_access_token_before_otp(
        self, client: TestClient, admin_user_with_2fa: tuple[User, str], admin_password: str
    ):
        """The 2FA-aware login step returns only a pending 2FA token before OTP."""
        admin_user, _secret = admin_user_with_2fa

        response = client.post(
            "/api/v1/authentication/login",
            json={
                "username": admin_user.username,
                "password": admin_password,
            },
        )

        assert response.status_code == 200
        data = response.json()
        assert data.get("requires_2fa") is True
        assert data.get("pending_2fa_token")
        assert data.get("access_token") is None
        assert data.get("refresh_token") is None

    def test_admin_cannot_login_without_2fa(
        self, client: TestClient, admin_user_without_2fa: User, admin_password: str
    ):
        """Admin НЕ получает полного доступа без настройки 2FA.

        Двухстадийная аутентификация: верный пароль даёт только
        одноразовый enrollment-токен (для /2fa/setup и /2fa/verify-setup),
        но НЕ access/refresh токены.
        """
        response = client.post(
            "/api/v1/authentication/login",
            json={
                "username": admin_user_without_2fa.username,
                "password": admin_password,
            },
        )

        assert response.status_code == 200, f"Expected 200, got {response.status_code}. Response: {response.text}"
        data = response.json()
        assert data.get("requires_2fa_setup") is True, \
            f"Login should flag 2FA setup requirement. Response: {data}"
        assert data.get("enrollment_token"), \
            "Login should issue a single-use enrollment token"
        assert data.get("access_token") is None, \
            "No full access without enrolled 2FA"
        assert data.get("refresh_token") is None, \
            "No full access without enrolled 2FA"

    def test_cashier_cannot_login_without_2fa(
        self, client: TestClient, cashier_user_without_2fa: User
    ):
        """Cashier НЕ получает полного доступа без настройки 2FA"""
        response = client.post(
            "/api/v1/authentication/login",
            json={
                "username": cashier_user_without_2fa.username,
                "password": "cashier123",
            },
        )

        assert response.status_code == 200, f"Expected 200, got {response.status_code}. Response: {response.text}"
        data = response.json()
        assert data.get("requires_2fa_setup") is True, \
            f"Login should flag 2FA setup requirement. Response: {data}"
        assert data.get("enrollment_token"), \
            "Login should issue a single-use enrollment token"
        assert data.get("access_token") is None, \
            "No full access without enrolled 2FA"
        assert data.get("refresh_token") is None, \
            "No full access without enrolled 2FA"

    def test_admin_can_login_with_correct_otp(
        self, client: TestClient, admin_user_with_2fa: tuple[User, str], admin_password: str
    ):
        """Admin может войти с правильным OTP после настройки 2FA"""
        admin_user, secret = admin_user_with_2fa
        service = get_two_factor_service()

        # Генерируем правильный OTP код
        correct_otp = service.generate_totp_code(secret)

        # Шаг 1: Логин должен вернуть pending_2fa_token
        login_response = client.post(
            "/api/v1/authentication/login",
            json={
                "username": admin_user.username,
                "password": admin_password,
            },
        )
        assert login_response.status_code == 200
        login_data = login_response.json()
        # LoginResponse не содержит success, но содержит requires_2fa и pending_2fa_token
        assert login_data.get("requires_2fa") is True, "2FA should be required"
        assert "pending_2fa_token" in login_data and login_data["pending_2fa_token"] is not None, \
            "pending_2fa_token should be returned"
        pending_token = login_data["pending_2fa_token"]

        # Шаг 2: Верификация OTP должна вернуть access_token
        # pending_2fa_token передается в теле запроса, не в заголовке
        verify_response = client.post(
            "/api/v1/2fa/verify",
            json={
                "totp_code": correct_otp,
                "pending_2fa_token": pending_token,
            },
        )
        assert verify_response.status_code == 200
        verify_data = verify_response.json()
        assert verify_data["success"] is True, "2FA verification should succeed"
        assert "access_token" in verify_data, "access_token should be returned after 2FA verification"

        # AUTH-BE-004: the pending exchange must carry the session-level claim,
        # and /status must read that claim instead of the profile flag.
        import jwt

        from app.core.config import settings

        claims = jwt.decode(
            verify_data["access_token"],
            settings.SECRET_KEY,
            algorithms=[settings.ALGORITHM],
        )
        assert claims["two_factor_verified"] is True
        status = client.get(
            "/api/v1/authentication/status",
            headers={"Authorization": f"Bearer {verify_data['access_token']}"},
        )
        assert status.status_code == 200, status.text
        assert status.json()["two_factor_required"] is True
        assert status.json()["two_factor_verified"] is True

    def test_admin_cannot_login_with_incorrect_otp(
        self, client: TestClient, admin_user_with_2fa: tuple[User, str], admin_password: str
    ):
        """Admin НЕ может войти с неправильным OTP"""
        admin_user, secret = admin_user_with_2fa

        # Шаг 1: Логин должен вернуть pending_2fa_token
        login_response = client.post(
            "/api/v1/authentication/login",
            json={
                "username": admin_user.username,
                "password": admin_password,
            },
        )
        assert login_response.status_code == 200
        login_data = login_response.json()
        assert login_data["requires_2fa"] is True
        pending_token = login_data["pending_2fa_token"]

        # Шаг 2: Верификация с неправильным OTP должна провалиться
        verify_response = client.post(
            "/api/v1/2fa/verify",
            json={
                "totp_code": "000000",  # Неправильный код
                "pending_2fa_token": pending_token,
            },
        )
        assert verify_response.status_code == 200
        verify_data = verify_response.json()
        assert verify_data["success"] is False, "2FA verification should fail with incorrect OTP"
        assert "access_token" not in verify_data or verify_data.get("access_token") is None, \
            "No access_token should be returned for incorrect OTP"

    def test_cashier_can_login_with_correct_otp(
        self, client: TestClient, cashier_user_with_2fa: tuple[User, str]
    ):
        """Cashier может войти с правильным OTP после настройки 2FA"""
        cashier_user, secret = cashier_user_with_2fa
        service = get_two_factor_service()

        # Генерируем правильный OTP код
        correct_otp = service.generate_totp_code(secret)

        # Шаг 1: Логин должен вернуть pending_2fa_token
        login_response = client.post(
            "/api/v1/authentication/login",
            json={
                "username": cashier_user.username,
                "password": "cashier123",
            },
        )
        assert login_response.status_code == 200
        login_data = login_response.json()
        assert login_data["requires_2fa"] is True
        pending_token = login_data["pending_2fa_token"]

        # Шаг 2: Верификация OTP должна вернуть access_token
        verify_response = client.post(
            "/api/v1/2fa/verify",
            json={
                "totp_code": correct_otp,
                "pending_2fa_token": pending_token,
            },
            headers={"Authorization": f"Bearer {pending_token}"},
        )
        assert verify_response.status_code == 200
        verify_data = verify_response.json()
        assert verify_data["success"] is True
        assert "access_token" in verify_data



class Test2FAChallengeResolution:
    """Regression tests for the login 2FA challenge user resolution (#2986).

    /2fa/verify previously resolved the user from the Authorization header
    FIRST and only fell back to pending_2fa_token. Any unrelated valid token
    in the browser (another staff user's session) hijacked the challenge:
    the admin's correct code was verified against THAT user, returning
    "2FA not enabled". pending_2fa_token must be authoritative.
    """

    def test_stray_access_token_does_not_hijack_pending_challenge(
        self,
        client: TestClient,
        db_session: Session,
        admin_user_with_2fa: tuple[User, str],
        admin_password: str,
        cashier_user_without_2fa: User,
    ):
        from app.api.deps import create_access_token

        admin_user, secret = admin_user_with_2fa
        service = get_two_factor_service()
        correct_otp = service.generate_totp_code(secret)

        # Step 1: admin login issues the pending challenge
        login_response = client.post(
            "/api/v1/authentication/login",
            json={"username": admin_user.username, "password": admin_password},
        )
        assert login_response.status_code == 200
        login_data = login_response.json()
        assert login_data["requires_2fa"] is True
        pending_token = login_data["pending_2fa_token"]

        # Step 2: mint a VALID token for an unrelated user (no 2FA) —
        # simulates another staff session kept in the same browser
        stray_token = create_access_token(
            {"sub": str(cashier_user_without_2fa.id), "username": cashier_user_without_2fa.username}
        )

        # Step 3: verify WITH the stray Authorization header + correct OTP.
        # Old behavior: verified against the cashier -> "2FA not enabled".
        verify_response = client.post(
            "/api/v1/2fa/verify",
            json={
                "totp_code": correct_otp,
                "pending_2fa_token": pending_token,
            },
            headers={"Authorization": f"Bearer {stray_token}"},
        )
        assert verify_response.status_code == 200
        verify_data = verify_response.json()
        assert verify_data["success"] is True, (
            f"pending_2fa_token must win over the stray header; got: {verify_data.get('message')}"
        )
        assert verify_data.get("access_token"), "tokens must be issued for the challenged user"

        # Step 4: the issued session must belong to the ADMIN, not the stray user
        me_response = client.get(
            "/api/v1/auth/me",
            headers={"Authorization": f"Bearer {verify_data['access_token']}"},
        )
        assert me_response.status_code == 200
        assert me_response.json()["username"] == admin_user.username

"""Login storage failures must not be reported as a credential verdict."""

from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import exc

from app.api.v1.endpoints import authentication as auth
from app.db.windows_roles import RoleBoundaryError

CREDENTIALS = {"username": "SYNTHETIC-login", "password": "SYNTHETIC-placeholder"}


@pytest.fixture
def login(monkeypatch):
    app = FastAPI()
    db = MagicMock()
    service = auth.get_authentication_service()
    monkeypatch.setattr(auth, "get_authentication_service", lambda: service)
    app.dependency_overrides[auth.get_db] = lambda: db
    app.include_router(auth.router)
    path = app.url_path_for("login")
    with TestClient(app) as client:
        yield db, service, lambda: client.post(path, json=CREDENTIALS)


@pytest.mark.parametrize(
    "error",
    [
        exc.OperationalError(None, None, OSError("SYNTHETIC-connection")),
        exc.InterfaceError(None, None, OSError("SYNTHETIC-driver")),
        exc.TimeoutError("SYNTHETIC-pool"),
        exc.DisconnectionError("SYNTHETIC-disconnected"),
        exc.DBAPIError(
            None, None, OSError("SYNTHETIC-db"), connection_invalidated=True
        ),
        RoleBoundaryError("SYNTHETIC-guard"),
    ],
)
def test_unavailable_during_lookup(login, error, caplog):
    db, _, post = login
    db.query.side_effect = error
    response = post()
    assert response.status_code == 503
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"detail": "Login temporarily unavailable"}
    assert "SYNTHETIC-" not in caplog.text
    db.commit.assert_not_called()


def test_unavailable_during_session_issue(login, monkeypatch):
    _, service, post = login
    monkeypatch.setattr(service, "authenticate_user", lambda *a: (MagicMock(), "ok"))
    monkeypatch.setattr(
        service, "_lock_auth_user", MagicMock(side_effect=exc.TimeoutError())
    )
    response = post()
    assert response.status_code == 503
    assert response.json() == {"detail": "Login temporarily unavailable"}


def test_programming_failure_is_not_a_password_verdict(login):
    db, _, post = login
    db.query.side_effect = exc.ProgrammingError(None, None, ValueError("SYNTHETIC-bug"))
    assert post().status_code == 500


def test_credential_denial_and_second_factor_stay_distinct(login, monkeypatch):
    _, service, post = login
    monkeypatch.setattr(service, "authenticate_user", lambda *a: (None, "Denied"))
    assert post().status_code == 401
    monkeypatch.setattr(
        service,
        "login_user",
        lambda **kw: {
            "success": True,
            "requires_2fa": True,
            "user": {},
            "two_factor_method": "totp",
        },
    )
    challenge = post()
    assert challenge.status_code == 200
    assert challenge.json()["requires_2fa"] is True
    assert challenge.json()["access_token"] is None

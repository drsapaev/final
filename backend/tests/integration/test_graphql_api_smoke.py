from types import SimpleNamespace

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient

from app.api.deps import get_current_user, get_db
from app.core.config import Settings
from app.core.roles import Roles
from app.graphql.schema import _build_graphql_router, graphql_router, schema


def _app_with_graphql(router: APIRouter = graphql_router) -> FastAPI:
    app = FastAPI()
    app.include_router(router, prefix="/api")
    return app


def _synthetic_graphql_settings(**overrides: object) -> Settings:
    # CI sets TESTING=1, which the real validator rejects outside development.
    # Keep that global unchanged and construct each synthetic router config explicitly.
    return Settings(_env_file=None, TESTING=False, **overrides)


def test_graphql_schema_mount_rejects_unauthenticated_request():
    app = _app_with_graphql()

    schema_text = schema.as_str()
    assert "type Query" in schema_text

    response = TestClient(app).post(
        "/api/graphql",
        json={"query": "query Smoke { __typename }"},
    )

    assert response.status_code == 401


@pytest.mark.parametrize(
    ("environment", "ide_opt_in"), [("dev", True), ("production", False)]
)
def test_graphql_schema_mount_serves_typename_for_active_admin(environment, ide_opt_in):
    config = _synthetic_graphql_settings(
        ENV=environment, GRAPHQL_IDE_ENABLED=ide_opt_in
    )
    app = _app_with_graphql(_build_graphql_router(config))
    _use_synthetic_admin(app)

    response = TestClient(app).post(
        "/api/graphql",
        json={"query": "query Smoke { __typename }"},
    )

    assert response.status_code == 200
    assert response.json() == {"data": {"__typename": "Query"}}


def _use_synthetic_admin(app: FastAPI) -> None:
    # Substitute authentication and session, not the route's authorization dependency.
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
        id=1,
        role=Roles.ADMIN,
        is_active=True,
        is_superuser=False,
    )
    app.dependency_overrides[get_db] = object


@pytest.mark.parametrize(
    ("environment", "ide_opt_in", "expected_status"),
    [
        pytest.param(None, None, 404, id="defaults"),
        pytest.param(None, "true", 404, id="env-required"),
        pytest.param("dev", None, 404, id="opt-in-required"),
        pytest.param("dev", "false", 404, id="opted-out"),
        pytest.param("development", "true", 200, id="development-opt-in"),
        pytest.param("local", "true", 200, id="local-opt-in"),
        pytest.param("staging", "true", 404, id="staging-denied"),
        pytest.param("production", "true", 404, id="production-denied"),
    ],
)
def test_graphql_ide_requires_explicit_development_opt_in(
    monkeypatch, environment, ide_opt_in, expected_status
):
    for key, value in (("ENV", environment), ("GRAPHQL_IDE_ENABLED", ide_opt_in)):
        monkeypatch.delenv(key, raising=False)
        if value is not None:
            monkeypatch.setenv(key, value)
    app = _app_with_graphql(_build_graphql_router(_synthetic_graphql_settings()))
    _use_synthetic_admin(app)

    response = TestClient(app).get("/api/graphql", headers={"Accept": "text/html"})

    assert response.status_code == expected_status
    if expected_status == 200:
        assert "text/html" in response.headers["content-type"]
        assert "graphiql" in response.text.lower()


@pytest.mark.parametrize(
    ("role", "is_active", "is_superuser"),
    [
        pytest.param(Roles.ADMIN, False, False, id="inactive-admin"),
        pytest.param(Roles.ADMIN, False, True, id="inactive-superuser"),
        pytest.param(Roles.DOCTOR, True, False, id="active-non-admin"),
    ],
)
def test_graphql_http_rejects_disallowed_synthetic_user(
    role, is_active, is_superuser, monkeypatch
):
    config = _synthetic_graphql_settings(ENV="production", GRAPHQL_IDE_ENABLED=False)
    app = _app_with_graphql(_build_graphql_router(config))
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
        id=1,
        role=role,
        is_active=is_active,
        is_superuser=is_superuser,
    )
    app.dependency_overrides[get_db] = lambda: SimpleNamespace(commit=lambda: None)
    # Keep the real route guard; replace only external audit persistence.
    monkeypatch.setattr("app.core.audit.log_audit_event", lambda **_: None)
    monkeypatch.setattr("app.core.audit.log_critical_change", lambda **_: None)

    response = TestClient(app).post(
        "/api/graphql",
        json={"query": "{ __typename }"},
    )

    assert response.status_code == 403

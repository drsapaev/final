from types import SimpleNamespace

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient

from app.api.deps import get_current_user, get_db
from app.core.roles import Roles
from app.graphql.schema import _build_graphql_router, graphql_router, schema


def _app_with_graphql(router: APIRouter = graphql_router) -> FastAPI:
    app = FastAPI()
    app.include_router(router, prefix="/api")
    return app


def test_graphql_schema_mount_rejects_unauthenticated_request():
    app = _app_with_graphql()

    schema_text = schema.as_str()
    assert "type Query" in schema_text

    response = TestClient(app).post(
        "/api/graphql",
        json={"query": "query Smoke { __typename }"},
    )

    assert response.status_code == 401


@pytest.mark.parametrize("development", [True, False])
def test_graphql_schema_mount_serves_typename_for_active_admin(development):
    app = _app_with_graphql(_build_graphql_router(development=development))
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
    ("development", "expected_status"),
    [
        (True, 200),
        (False, 404),
    ],
)
def test_graphql_ide_is_served_only_in_development(development, expected_status):
    app = _app_with_graphql(_build_graphql_router(development=development))
    _use_synthetic_admin(app)

    response = TestClient(app).get("/api/graphql", headers={"Accept": "text/html"})

    assert response.status_code == expected_status
    if development:
        assert "text/html" in response.headers["content-type"]
        assert "graphiql" in response.text.lower()

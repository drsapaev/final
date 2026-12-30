"""
Regression: ObservabilityMiddleware read request.scope["route"] BEFORE
call_next — the route is resolved into the scope only during routing, so
metrics/logs always recorded the raw request URL instead of the route
template (Sentry alerts were being attributed to raw probe URLs like
/api/v1/payment-methods instead of real endpoints). The route is now read
after call_next; slow requests (> p95 SLA threshold) are additionally
logged as request.slow with the route template.
"""

import logging
from uuid import UUID

import pytest
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from app.middleware.audit_middleware import AuditMiddleware
from app.middleware.observability_middleware import ObservabilityMiddleware


def test_metrics_log_records_route_template(caplog):
    app = FastAPI()
    app.add_middleware(ObservabilityMiddleware)

    @app.get("/api/v1/widgets/{widget_id}")
    def get_widget(widget_id: int) -> dict:
        return {"ok": True}

    with caplog.at_level(logging.INFO, logger="app.middleware.observability_middleware"):
        client = TestClient(app)
        resp = client.get("/api/v1/widgets/42")
    assert resp.status_code == 200

    completed = [
        r for r in caplog.records if r.getMessage() == "request.completed"
    ]
    assert completed, "request.completed log expected"
    # Pre-fix this was the raw URL "/api/v1/widgets/42"
    assert completed[-1].path == "/api/v1/widgets/{widget_id}"


@pytest.mark.parametrize("observability_enabled", [True, False])
def test_audit_request_id_matches_response_and_handler(
    caplog, monkeypatch, observability_enabled
):
    audit_ids = []
    original_audit = AuditMiddleware._audit_log_request

    def observe_audit(request, request_id, method):
        # Compare before the production log filter masks arbitrary text.
        audit_ids.append(request_id)
        original_audit(request, request_id, method)

    monkeypatch.setattr(
        AuditMiddleware, "_audit_log_request", staticmethod(observe_audit)
    )
    app = FastAPI()
    app.add_middleware(AuditMiddleware)
    if observability_enabled:
        # Match app.main: the last registered middleware is outermost.
        app.add_middleware(ObservabilityMiddleware)

    @app.post("/synthetic-denial")
    def deny(request: Request):
        return JSONResponse(
            {"request_id": request.state.request_id}, status_code=403
        )

    observed = set()
    with TestClient(app) as client, caplog.at_level(logging.INFO):
        for _ in range(2):
            caplog.clear()
            audit_ids.clear()
            response = client.post("/synthetic-denial")
            assert response.status_code == 403
            request_id = response.headers["X-Request-ID"]
            assert UUID(request_id).version == 4
            assert request_id not in observed
            observed.add(request_id)
            assert response.json()["request_id"] == request_id

            audit_records = [
                record
                for record in caplog.records
                if record.name == "app.middleware.audit_middleware"
                and record.getMessage().startswith("audit.mutating_request ")
            ]
            assert len(audit_records) == 1
            assert audit_ids == [request_id]
            if observability_enabled:
                completed = [
                    record
                    for record in caplog.records
                    if record.name == "app.middleware.observability_middleware"
                    and record.getMessage() == "request.completed"
                ]
                assert len(completed) == 1
                assert completed[0].request_id == request_id

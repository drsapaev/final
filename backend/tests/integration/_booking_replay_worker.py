"""Fresh staging ASGI client for the disposable PostgreSQL/Redis recovery test."""

import hashlib
import json
import logging
import os
import re
import sys
from contextlib import redirect_stdout
from traceback import extract_tb

RECOVERY = "/api/v1/patients/public-booking/attempt-recovery"
ROUTES = {
    "create_request": "/api/v1/patients/booking-requests",
    "confirmed_appointment": "/api/v1/patients/public-booking/appointments",
}


def _check(response, expected, step):
    if response.status_code != expected:
        print(f"{step}: {response.status_code}", file=sys.__stdout__)
        raise SystemExit(1)
    return response


def exercise(phase, attempt):
    from fastapi.testclient import TestClient
    from sqlalchemy.engine import make_url

    # Refuse to boot the app outside the disposable fixture.
    url = make_url(os.environ["DATABASE_URL"])
    if not (
        phase in ("send", "replay")
        and os.environ["ENV"] == "staging"
        and url.host in ("localhost", "127.0.0.1", "::1")
        and set(url.query) == {"options"}
        and re.fullmatch(r"staff_runtime_[0-9a-f]{32}", url.username or "")
        and re.fullmatch(
            r"redis://127\.0\.0\.1:[0-9]+/14", os.environ["IDEMPOTENCY_REDIS_URL"]
        )
    ):
        raise ValueError("Expected isolated staging worker")

    from app.core.config import settings
    from app.db.session import engine
    from app.main import app
    from app.middleware.idempotency_middleware import IdempotencyMiddleware
    from app.middleware.security_middleware import SecurityMiddleware

    assert settings.ENV == "staging" and not settings.TESTING
    assert not settings.ENABLE_FALLBACK_AUTH and not app.dependency_overrides
    assert settings.IDEMPOTENCY_REDIS_URL
    assert {IdempotencyMiddleware, SecurityMiddleware} <= {
        m.cls for m in app.user_middleware
    }
    with engine.connect() as db:
        role, schema, privileged = db.exec_driver_sql(
            "SELECT current_user, current_schema(), rolsuper OR rolbypassrls OR "
            "has_any_column_privilege(current_user, 'patients', 'UPDATE') "
            "FROM pg_roles WHERE rolname = current_user"
        ).one()
        assert (role, schema) == (
            settings.TRUSTED_DB_RUNTIME_ROLE,
            settings.TRUSTED_DB_SCHEMA,
        )
        assert privileged is False

    with TestClient(
        app, base_url="http://127.0.0.1", raise_server_exceptions=False
    ) as client:
        client.headers["Authorization"] = "Bearer " + attempt.pop("token")
        if phase == "send":
            _check(client.post(RECOVERY, json=attempt), 201, "save")
        recovery = _check(client.get(RECOVERY), 200, "recover")
        assert recovery.headers["cache-control"] == "no-store"
        saved = recovery.json()
        assert all(saved[k] == v for k, v in attempt.items())
        path = ROUTES[saved["operation"]]
        headers = {
            "Content-Type": "application/json",
            "Idempotency-Key": saved["idempotency_key"],
        }
        body = saved["request_body"].encode()
        result = _check(client.post(path, content=body, headers=headers), 201, phase)
        if phase == "replay":
            changed = {**json.loads(body), "appointment_time": "09:40"}
            conflict = _check(
                client.post(path, json=changed, headers=headers), 409, "changed"
            )
            assert conflict.json()["code"] == "idempotency_payload_mismatch"
            _check(client.delete(f"{RECOVERY}/{saved['id']}"), 204, "resolve")
            assert _check(client.get(RECOVERY), 200, "empty").json() is None
        # The parent compares results without receiving the booking response.
        return hashlib.sha256(saved["id"].encode() + result.content).hexdigest()


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    with redirect_stdout(sys.stderr):
        try:
            fingerprint = exercise(sys.argv[1], json.load(sys.stdin))
        except Exception as exc:
            # Never forward the exception message, raw response or traceback.
            frames = extract_tb(exc.__traceback__)
            line = next(f.lineno for f in reversed(frames) if f.filename == __file__)
            print(f"{type(exc).__name__} at worker line {line}", file=sys.__stdout__)
            raise SystemExit(1) from None
    print(fingerprint)

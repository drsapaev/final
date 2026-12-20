"""Probe the restricted container over real loopback HTTP, without an OTP send."""

import hashlib
import json
import logging
import os
import re
import secrets
import sys
from contextlib import redirect_stdout
from datetime import datetime, timedelta
from traceback import extract_tb

import httpx
import redis
from sqlalchemy.engine import make_url

RECOVERY = "/api/v1/patients/public-booking/attempt-recovery"
ROUTES = {
    "registrar_request": ("create_request", "/api/v1/patients/booking-requests"),
    "confirmed_appointment": (
        "confirmed_appointment",
        "/api/v1/patients/public-booking/appointments",
    ),
}


def check(response, expected, stage):
    if response.status_code != expected:
        raise SystemExit(f"Booking probe {stage}: HTTP {response.status_code}")
    return response


def synthetic_session(engine):
    from app.services.authentication_service import authentication_service
    from app.services.public_booking_availability import PUBLIC_BOOKING_TIMEZONE

    with engine.connect() as db:
        row = db.exec_driver_sql("""
            SELECT current_database(), current_user, current_schema(),
                   rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
                   OR has_any_column_privilege(current_user, 'public.patients', 'UPDATE')
                   OR has_schema_privilege(current_user, 'public', 'CREATE')
            FROM pg_roles WHERE rolname=current_user
        """).one()
        if row != ("clinic_web_staging", "staging_web_booking", "public", False):
            raise ValueError("Unexpected web role")
        user_id = db.exec_driver_sql("""
            SELECT u.id FROM public.users u JOIN public.patients p ON p.user_id=u.id
            WHERE u.username='synthetic-web-patient' AND u.role='Patient'
              AND u.is_active AND NOT u.is_superuser AND NOT p.is_deleted
              AND starts_with(p.last_name, 'SYNTHETIC-')
        """).scalar_one()
        weekday = db.exec_driver_sql("""
            SELECT s.weekday FROM public.schedules s JOIN public.doctors d ON d.id=s.doctor_id
            WHERE d.slug='synthetic-web-doctor' AND s.active
        """).scalar_one()
    today = datetime.now(PUBLIC_BOOKING_TIMEZONE).date()
    day = today + timedelta(days=(weekday - today.weekday()) % 7)
    # A synthetic pre-authenticated session only, scoped to this fixture.
    token = authentication_service.create_access_token(
        {
            "sub": str(user_id),
            "username": "synthetic-web-patient",
            "role": "Patient",
            "is_active": True,
            "is_superuser": False,
        },
        expires_delta=timedelta(minutes=2),
    )
    return token, day.isoformat()


def booking_payload(mode, date):
    direct = mode == "confirmed_appointment"
    return {
        "service_slug": "synthetic-web-service",
        "doctor_slug": "synthetic-web-doctor",
        "appointment_date": date,
        "appointment_time": "09:20" if direct else "09:00",
        "expected_settings_version": 2 if direct else 1,
    }


def check_public_selection(client, mode, payload):
    """Check the unauthenticated form before any write can reserve the slot."""
    pair = {key: payload[key] for key in ("service_slug", "doctor_slug")}
    version = payload["expected_settings_version"]
    for locale in ("ru", "uz-Latn"):
        response = check(
            client.get(
                "/api/v1/public-site/booking-options", params={"locale": locale}
            ),
            200,
            f"options {locale}",
        )
        assert response.headers["cache-control"] == "no-store"
        assert response.json() == {
            "available": True,
            "mode": mode,
            "settings_version": version,
            "booking_horizon_days": 30,
            "services": [
                {"slug": pair["service_slug"], "name": f"SYNTHETIC-web-{locale}"}
            ],
            "doctors": [{"slug": pair["doctor_slug"], "name": "SYNTHETIC-Doctor"}],
            "compatible_pairs": [pair],
        }
    response = check(
        client.get(
            "/api/v1/public-site/availability",
            params={**pair, "date": payload["appointment_date"]},
        ),
        200,
        "availability",
    )
    assert response.headers["cache-control"] == "no-store"
    availability = response.json()
    assert availability["date"] == payload["appointment_date"]
    assert availability["timezone"] == "Asia/Tashkent"
    assert availability["settings_version"] == version
    assert f"{payload['appointment_time']}:00" in availability["slots"]


def exercise(client, cache, mode, phase, payload):
    operation, path = ROUTES[mode]
    body = json.dumps(payload, separators=(",", ":"))
    if phase == "send":
        attempt = {
            "operation": operation,
            "request_body": body,
            "idempotency_key": secrets.token_hex(16),
        }
        check(client.post(RECOVERY, json=attempt), 201, "save")
    response = check(client.get(RECOVERY), 200, "recover")
    assert response.headers["cache-control"] == "no-store"
    saved = response.json()
    assert saved["operation"] == operation and saved["request_body"] == body
    key = saved["idempotency_key"]
    assert re.fullmatch("[a-f0-9]{32}", key)
    if phase == "send":
        assert key == attempt["idempotency_key"]
    headers = {"Content-Type": "application/json", "Idempotency-Key": key}
    result = check(
        client.post(path, content=body.encode(), headers=headers), 201, phase
    )
    assert any(cache.scan_iter(match=f"idem:*:{key}:resp"))
    if phase == "replay":
        conflict = check(
            client.post(
                path, json={**payload, "appointment_time": "09:40"}, headers=headers
            ),
            409,
            "changed",
        )
        assert conflict.json()["code"] == "idempotency_payload_mismatch"
        check(client.delete(f"{RECOVERY}/{saved['id']}"), 204, "resolve")
        assert check(client.get(RECOVERY), 200, "empty").json() is None
    return hashlib.sha256(
        saved["id"].encode() + key.encode() + result.content
    ).hexdigest()


def main(sha, mode, phase):
    url = make_url(os.environ["DATABASE_URL"])
    cache_url = "redis://redis:6379/0"
    if not (
        __debug__
        and re.fullmatch("[0-9a-f]{40}", sha)
        and os.environ["APP_VERSION"] == sha
        and mode in ROUTES
        and phase in {"send", "replay"}
        and os.environ["ENV"] == "staging"
        and os.environ["IDEMPOTENCY_REDIS_URL"] == cache_url
        and not any(
            os.environ.get(k)
            for k in (
                "ADMIN_PASSWORD",
                "POSTGRES_PASSWORD",
                "TELEGRAM_BOT_TOKEN",
                "SENTRY_DSN",
                "TEXTBEE_API_KEY",
                "TESTING",
            )
        )
        and url.drivername == "postgresql+psycopg"
        and url.host == "postgres"
        and url.port == 5432
        and url.database == "clinic_web_staging"
        and url.username == "staging_web_booking"
        and not url.query
    ):
        raise ValueError("Expected isolated web booking runtime")

    from app.core.config import settings
    from app.db.session import engine

    assert (
        settings.ENV == "staging"
        and not settings.TESTING
        and not settings.ENABLE_FALLBACK_AUTH
    )
    assert engine.url == url
    with httpx.Client(
        base_url="http://127.0.0.1:18000", trust_env=False, timeout=15
    ) as client:
        assert check(client.get("/"), 200, "revision").json()["version"] == sha
        token, date = synthetic_session(engine)
        payload = booking_payload(mode, date)
        if phase == "send":
            check_public_selection(client, mode, payload)
        client.headers["Authorization"] = "Bearer " + token
        with redis.Redis.from_url(cache_url, socket_timeout=5) as cache:
            return exercise(client, cache, mode, phase, payload)


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    with redirect_stdout(sys.stderr):
        try:
            fingerprint = main(*sys.argv[1:])
        except Exception as exc:  # noqa: BLE001 - redact all failures at CLI boundary
            # Never forward response bodies, credentials, request IDs or SQL.
            line = next(
                f.lineno
                for f in reversed(extract_tb(exc.__traceback__))
                if f.filename == __file__
            )
            raise SystemExit(
                f"Web booking probe failed ({type(exc).__name__} at line {line})"
            ) from None
    print(fingerprint)

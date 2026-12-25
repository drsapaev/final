"""Opt in only on a fresh, migrated, disposable cluster with the synthetic Admin.

Set T2_DISPOSABLE_PGDATA to that cluster's absolute data directory and
T2_BOOKING_TEST_URL to its loopback psycopg URL. Destroy the cluster after use.
"""

import os
import secrets
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.api.deps import get_db
from app.core.config import settings
from app.main import app
from app.models.user import User
from app.services.patient_subject_lock import lock_patient_subject
from app.synthetic_seed import seed_staging_booking_fixture
from tests._pg_admin_guard import is_local_admin_dsn
from tests.conftest import mint_access_token
from tests.unit.test_telegram_mini_app_jwt import BOT_TOKEN, signed_init_data


def _check_policy_drift(owner):
    from provision_staging_booking_role import _check_booking_tables

    # Each connection rolls back its DDL before the actual rehearsal.
    changes = (
        "DROP POLICY financial_fence_lock ON public.visits",
        "ALTER POLICY financial_fence_read ON public.visits TO PUBLIC",
        "ALTER POLICY financial_fence_read ON public.visits USING (true)",
        "ALTER POLICY financial_fence_lock ON public.visits WITH CHECK (true)",
        "CREATE POLICY unexpected ON public.visits FOR SELECT USING (true)",
        "CREATE POLICY financial_fence_read ON public.patients FOR SELECT "
        "TO pg_database_owner USING (true)",
    )
    for ddl in changes:
        with owner.connect() as db:
            db.exec_driver_sql("SET LOCAL search_path = pg_catalog")
            _check_booking_tables(db)
            db.exec_driver_sql(ddl)
            with pytest.raises(ValueError, match="Unexpected booking RLS policies"):
                _check_booking_tables(db)


@pytest.mark.integration
def test_booking_role_on_disposable_postgres(monkeypatch, request):
    directory = os.environ.get("T2_DISPOSABLE_PGDATA")
    dsn = os.environ.get("T2_BOOKING_TEST_URL")
    if not directory and not dsn:
        pytest.skip("Requires an explicitly disposable T2 PostgreSQL cluster")
    if not directory or not dsn or not is_local_admin_dsn(dsn):
        pytest.fail("Only a disposable loopback cluster is permitted")
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[3] / "scripts"))
    from provision_staging_booking_role import OWNER, RUNTIME, provision

    url = make_url(dsn)
    if (
        url.host != "127.0.0.1"
        or url.database != OWNER
        or url.username != OWNER
        or url.query
        or url.drivername != "postgresql+psycopg"
        or not url.port
    ):
        pytest.fail("Expected a dedicated synthetic staging database")
    owner = create_engine(url, hide_parameters=True)
    request.addfinalizer(owner.dispose)
    chat = 1_000_000_000_000 + secrets.randbelow(1_000_000_000)
    with Session(owner) as db:
        assert Path(directory).is_absolute()
        assert (
            Path(db.scalar(text("SHOW data_directory"))).resolve()
            == Path(directory).resolve()
        )
        assert db.scalar(text("SELECT count(*) FROM patients")) == 0
        assert db.scalar(text("SELECT count(*) FROM telegram_users")) == 0
        admin = db.scalars(select(User).filter_by(username=OWNER, role="Admin")).one()
        admin_id = admin.id
        staff = mint_access_token(admin)
        fixture = seed_staging_booking_fixture(db, chat)
        db.commit()

    _check_policy_drift(owner)
    password = secrets.token_hex(32)
    provision(owner, password)
    with pytest.raises(ValueError, match="fresh synthetic"):
        provision(owner, password)
    runtime = create_engine(
        url.set(username=RUNTIME, password=password), hide_parameters=True
    )
    request.addfinalizer(runtime.dispose)
    for key, value in {
        "TRUSTED_DB_SCHEMA": "public",
        "TRUSTED_DB_SCHEMA_OWNER": "pg_database_owner",
        "TRUSTED_DB_RUNTIME_ROLE": RUNTIME,
        "TRUSTED_AUTH_TABLE_OWNER": OWNER,
        "TRUSTED_AUTH_USERS_OWNER": OWNER,
    }.items():
        monkeypatch.setattr(settings, key, value)
    with Session(runtime) as db:
        assert db.scalar(text("SELECT current_user")) == RUNTIME
        assert db.scalar(
            text(
                """
            SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication
               OR pg_has_role(current_user,'miniapp_synthetic','MEMBER')
               OR has_schema_privilege('public','CREATE')
               OR has_table_privilege('users','UPDATE')
               OR has_table_privilege('queue_entries','SELECT')
               OR has_column_privilege('telegram_mini_app_sessions','patient_id','UPDATE')
               OR has_column_privilege('public_booking_requests','doctor_id','UPDATE')
               OR has_table_privilege('patient_access_audit_logs','UPDATE,DELETE')
               OR has_table_privilege('visits','INSERT,UPDATE,DELETE'))
            FROM pg_roles WHERE rolname=current_user
        """
            )
        )
        assert lock_patient_subject(db, fixture["patient_id"], for_booking=True)
        db.rollback()
        with pytest.raises(DBAPIError) as denied:
            db.execute(text("UPDATE patients SET id=id"))
        assert denied.value.orig.sqlstate == "42501"
        db.rollback()

    def runtime_session():
        with Session(runtime) as session:
            yield session

    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", BOT_TOKEN)
    monkeypatch.setitem(app.dependency_overrides, get_db, runtime_session)
    client = TestClient(app)
    request.addfinalizer(client.close)
    base = "/api/v1/telegram/mini-app"
    auth = client.post(
        f"{base}/auth/exchange", json={"init_data": signed_init_data(chat)}
    )
    assert auth.status_code == 200
    refreshed = client.post(
        f"{base}/auth/refresh", json={"refresh_token": auth.json()["refresh_token"]}
    )
    assert refreshed.status_code == 200
    headers = {
        "Authorization": "Bearer " + refreshed.json()["access_token"],
        "Idempotency-Key": uuid4().hex,
    }
    # PatientBookingPanel maps the five UI languages onto these two API locales.
    for locale in ("ru", "uz-Latn"):
        options = client.get(
            "/api/v1/public-site/booking-options", params={"locale": locale}
        )
        assert options.status_code == 200
        assert options.json()["available"] is True
    availability = client.get(
        "/api/v1/public-site/availability",
        params={
            "service_slug": fixture["service_slug"],
            "doctor_slug": fixture["doctor_slug"],
            "date": fixture["appointment_date"],
        },
    )
    assert availability.status_code == 200
    assert fixture["appointment_time"] in availability.text
    for route in ("patient/manifest", "booking-requests/list"):
        response = client.post(
            f"{base}/{route}",
            headers={"Authorization": headers["Authorization"]},
            json={},
        )
        assert response.status_code == 200
    body = {
        key: fixture[key]
        for key in (
            "doctor_slug",
            "service_slug",
            "appointment_date",
            "appointment_time",
        )
    }
    body["expected_settings_version"] = fixture["settings_version"]
    for _ in range(2):
        result = client.post(f"{base}/booking-requests", headers=headers, json=body)
        assert result.status_code == 201
        assert result.json()["status"] == "pending"
    with owner.connect() as db:
        row = db.execute(
            text("SELECT id, version, status FROM public_booking_requests")
        ).one()
        assert row.status == "pending"
        assert db.scalar(text("SELECT count(*) FROM appointments")) == 0
        assert (
            db.scalar(text("SELECT count(*) FROM public_booking_request_events")) == 1
        )
        assert (
            db.scalar(
                text("SELECT count(*) FROM public_booking_request_notification_outbox")
            )
            == 1
        )

    confirmed = client.post(
        f"/api/v1/admin/public-booking-requests/{row.id}/confirm",
        headers={"Authorization": "Bearer " + staff},
        json={"expected_version": row.version},
    )
    assert confirmed.status_code == 200
    assert confirmed.json()["status"] == "confirmed"
    with owner.connect() as db:
        assert (
            db.execute(text("SELECT patient_id FROM appointments")).scalar_one()
            == fixture["patient_id"]
        )
        events = db.execute(
            text(
                "SELECT event_type, actor_user_id "
                "FROM public_booking_request_events ORDER BY id"
            )
        ).all()
        assert events == [("submitted", None), ("confirmed", admin_id)]
        audit = db.execute(
            text(
                """
            SELECT action, outcome, actor_type, actor_staff_user_id, actor_telegram_user_id
            FROM patient_access_audit_logs
            WHERE resource_type='public_booking_request' AND subject_patient_id=:patient
        """
            ),
            {"patient": fixture["patient_id"]},
        ).all()
        assert ("create", "success", "self", None, fixture["telegram_user_id"]) in audit
        assert ("confirm", "success", "staff", admin_id, None) in audit
        assert all(item.outcome == "success" for item in audit)

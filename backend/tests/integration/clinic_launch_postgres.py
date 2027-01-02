"""Disposable, fully migrated PostgreSQL. Only the physical web login serves HTTP."""

import importlib.util
import os
import secrets
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.api.deps import get_db
from app.core.config import settings
from app.db.session import SessionLocal
from app.db.windows_roles import split_enabled
from app.main import app
from tests._pg_admin_guard import is_local_admin_dsn

ROOT = Path(__file__).resolve().parents[3]


def _provision(name):
    path = ROOT / "scripts" / f"provision_{name}_role.py"
    spec = importlib.util.spec_from_file_location(f"clinic_launch_{name}", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.provision


def _migrate(engine):
    with engine.begin() as db:
        db.exec_driver_sql("ALTER SCHEMA public OWNER TO CURRENT_USER")
    subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=ROOT / "backend",
        env={
            **os.environ,
            "DATABASE_URL": engine.url.render_as_string(hide_password=False),
        },
        check=True,
        stdout=subprocess.DEVNULL,
    )


@contextmanager
def launch_database(monkeypatch):
    raw = os.environ.get("CLINIC_LAUNCH_TEST_URL")
    if not raw:
        pytest.skip("Set CLINIC_LAUNCH_TEST_URL on an isolated local PostgreSQL server")
    url = make_url(raw)
    if not (
        is_local_admin_dsn(raw)
        and url.host == "127.0.0.1"
        and url.database == "clinic_test_build"
        and url.username
        and not url.query
        and not split_enabled(settings, raw)
    ):
        pytest.fail("Expected an explicit local clinic_test_build administrative DSN")
    suffix = secrets.token_hex(6)
    database = "clinic_test_launch_" + suffix
    web, subject, finance, decision, reconciliation = [
        f"clinic_launch_{purpose}_{suffix}"
        for purpose in ("web", "subject", "finance", "decision", "reconciliation")
    ]
    secret = secrets.token_hex(32)
    cluster = create_engine(
        url.set(database="postgres"), isolation_level="AUTOCOMMIT", hide_parameters=True
    )
    owner = create_engine(url.set(database=database), hide_parameters=True)
    runtime = create_engine(
        owner.url.set(username=web, password=secret), hide_parameters=True
    )
    roles = []
    created = False
    try:
        with cluster.connect() as conn:
            conn.exec_driver_sql(f"CREATE DATABASE {database} TEMPLATE template0")
            created = True
            for role in (web, subject, finance, decision, reconciliation):
                flags = f"LOGIN PASSWORD '{secret}'" if role == web else "NOLOGIN"
                conn.exec_driver_sql(
                    f"CREATE ROLE {role} {flags} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
                )
                roles.append(role)
        _migrate(owner)
        _configure(owner, web, subject, finance, decision, reconciliation)
        for name, value in {
            "TRUSTED_DB_SCHEMA": "public",
            "TRUSTED_DB_SCHEMA_OWNER": url.username,
            "TRUSTED_DB_RUNTIME_ROLE": web,
            "TRUSTED_DB_OWNER_MEMBERS": (),
            "TRUSTED_AUTH_TABLE_OWNER": url.username,
            "TRUSTED_AUTH_OWNER_MEMBERS": (),
            "TRUSTED_AUTH_READ_ROLES": (),
            "TRUSTED_AUTH_WRITE_ROLES": (),
            "TRUSTED_AUTH_USERS_OWNER": url.username,
            "TRUSTED_AUTH_USERS_OWNER_MEMBERS": (),
            "TRUSTED_AUTH_USERS_WRITE_ROLES": (),
            "TIMEZONE": "Asia/Tashkent",
        }.items():
            monkeypatch.setattr(settings, name, value)

        with owner.connect() as db:
            head = db.exec_driver_sql(
                "SELECT version_num FROM public.alembic_version"
            ).scalar_one()
            version = db.exec_driver_sql("SHOW server_version_num").scalar_one()
            print("DATABASE", version, head, "restricted login, RLS active")
        with runtime_sessions(monkeypatch, runtime):
            yield owner, runtime
    finally:
        runtime.dispose()
        owner.dispose()
        try:
            with cluster.connect() as conn:
                if created:
                    conn.exec_driver_sql(f"DROP DATABASE {database}")
                for role in reversed(roles):
                    conn.exec_driver_sql(f"DROP ROLE {role}")
                print("CLEANUP removed scratch database and", len(roles), "roles")
        finally:
            cluster.dispose()


@contextmanager
def runtime_sessions(monkeypatch, runtime):
    """Bind both HTTP dependencies and background sessions to the physical login."""
    with monkeypatch.context() as monkeypatch:

        def session_override():
            with Session(runtime, autoflush=False) as db:
                assert db.execute(
                    text(
                        "SELECT current_user=session_user AND current_user=:login AND current_database()=:name"
                    ),
                    {"login": runtime.url.username, "name": runtime.url.database},
                ).scalar_one()
                yield db

        monkeypatch.setitem(SessionLocal.kw, "bind", runtime)
        monkeypatch.setitem(app.dependency_overrides, get_db, session_override)
        with runtime.connect() as db:
            assert db.exec_driver_sql("""SELECT NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
                AND NOT pg_has_role(current_user, (SELECT nspowner FROM pg_namespace WHERE nspname='public'), 'MEMBER')
                AND NOT has_column_privilege(current_user,'public.encounters','legacy_visit_id','INSERT')
                AND NOT has_column_privilege(current_user,'public.payment_invoices','paid_at','INSERT')
                AND row_security_active('public.users') AND row_security_active('public.payment_invoices')
                FROM pg_roles WHERE rolname=session_user""").scalar_one()
        failures = []

        @event.listens_for(runtime, "handle_error")
        def on_db_error(context):
            # Some after-commit notifications swallow permission errors.
            err = context.original_exception
            failures.append((getattr(err, "sqlstate", None), type(err).__name__))

        yield
        assert not failures, failures
        print("DATABASE runtime SQL errors", len(failures))


def _configure(engine, web, subject, finance, decision, reconciliation):
    expected_owner = engine.url.username
    with engine.begin() as db:
        sql = db.exec_driver_sql
        sql(f"GRANT USAGE ON SCHEMA public TO {web}")

        def permit(table, action, columns="", check="true"):
            grant = action + (" (" + columns + ")" if columns else "")
            sql(f"GRANT {grant} ON public.{table} TO {web}")
            clause = "USING (true)" if action != "INSERT" else ""
            if action != "SELECT":
                clause += f" WITH CHECK ({check})"
            sql(
                f"CREATE POLICY launch_{action} ON public.{table} FOR {action} TO {web} {clause}"
            )
            if action == "INSERT" and table not in (
                "diagnostic_acknowledgements",
                "lab_result_reviews",
            ):
                seq = sql(
                    f"SELECT pg_get_serial_sequence('public.{table}', 'id')"
                ).scalar()
                if seq:
                    sql(f"GRANT USAGE ON SEQUENCE {seq} TO {web}")

        for table in """users token_blacklist roles permissions user_permission_overrides role_permissions
            user_roles user_groups user_groups_members doctors clinic_settings services service_categories
            departments queue_profiles medical_specialties queue_resources queue_entry_transfers
            appointments nurse_workplace_assignments emr_records payment_invoices payment_invoice_visits
            schedules queue_direction_public_addresses telegram_users display_boards two_factor_auth two_factor_devices notification_settings""".split():
            permit(table, "SELECT")
        # The lab scheduler checks pending retries on each worker startup.
        permit(
            "notification_history",
            "SELECT",
            "recipient_type,recipient_id,related_entity_type,related_entity_id,"
            "notification_type,channel,status",
        )
        permit("encounters", "SELECT")
        permit(
            "encounters",
            "INSERT",
            "patient_id,provenance,generation",
            "provenance='new' AND legacy_visit_id IS NULL",
        )
        additions = """patients visits visit_services daily_queues queue_entries
            diagnostic_assignments diagnostic_results diagnostic_referrals diagnostic_acknowledgements
            service_executions user_sessions refresh_tokens login_attempts two_factor_sessions lab_result_reviews""".split()
        for table in additions:
            permit(table, "SELECT")
            permit(table, "INSERT")
        for table in "user_activities user_audit_logs audit_logs patient_access_audit_logs".split():
            permit(table, "INSERT")
            permit(
                table,
                "SELECT",
                "id,timestamp"
                if table == "patient_access_audit_logs"
                else "id,created_at",
            )
        for table in "appointments doctors clinic_settings services queue_resources nurse_workplace_assignments encounters visit_services".split():
            permit(table, "UPDATE", "id", "false")
        sql(f"GRANT SELECT (created_at) ON public.payment_visits TO {web}")
        permit("user_sessions", "UPDATE", "revoked")
        # A second login must revoke the previous refresh credential. The
        # disposable web role may mark it revoked, never change its identity.
        permit(
            "refresh_tokens",
            "UPDATE",
            "revoked,revoked_at",
            "revoked IS TRUE AND revoked_at IS NOT NULL",
        )
        permit(
            "two_factor_auth",
            "UPDATE",
            "last_used,updated_at,failed_attempts,locked_until",
        )
        permit("users", "UPDATE", "auth_epoch,updated_at", "auth_epoch > 0")
        permit("lab_orders", "UPDATE", "status,completed_at")
        permit("patients", "UPDATE", "birth_date_precision")
        # Keep the immutable patient, original visit, allocated service and
        # signed results outside the station's update permissions.
        permit(
            "queue_entries",
            "UPDATE",
            "encounter_id,status,called_at,called_by_user_id,served_at,served_by_user_id,updated_at,incomplete_reason,diagnostics_started_at",
        )
        permit("diagnostic_assignments", "UPDATE", "active,updated_by,updated_at")
        permit(
            "diagnostic_referrals",
            "UPDATE",
            "visit_service_id,visit_id,confirmed_by,confirmed_at,price,currency",
        )
        permit(
            "service_executions",
            "UPDATE",
            "status,updated_at,completed_at,performed_by_user_id,incomplete_reason",
        )
        permit("daily_queues", "UPDATE", "id", "false")
        permit(
            "visits",
            "UPDATE",
            "status,notes,visit_time,confirmed_at,confirmation_context_epoch,confirmation_token,confirmation_expires_at,reminder_sent_at,reminder_generation,price_context_generation,repeat_evidence_generation,repeat_proof_generation,repeat_proof_consultation,repeat_proof_doctor_user_id,confirmed_by,updated_at,started_appointment_checked,started_appointment_id,completed_by_user_id,completed_as_covering",
        )
        permit(
            "payment_invoices",
            "INSERT",
            "patient_id,registrar_encounter_id_snapshot,registrar_encounter_generation_snapshot,total_amount,currency,status,payment_method,notes,commission,created_at",
            "status='pending' AND commission=0 AND paid_at IS NULL",
        )
        permit(
            "payment_invoice_visits",
            "INSERT",
            "invoice_id,visit_id,visit_amount,created_at",
        )
        sql(
            f"GRANT USAGE ON SEQUENCE public.patient_notification_owner_clock,public.patient_birth_generation_seq,public.repeat_evidence_generation_seq,public.doctor_price_generation_seq,public.encounter_financial_generation_seq,public.visit_confirmation_generation_seq TO {web}"
        )

    _provision("all_free_backend")(
        engine, "public", web, expected_owner=expected_owner, decision_role=decision
    )
    _provision("confirmation_subject")(
        engine, "public", subject, web, expected_owner=expected_owner
    )
    args = {"schema": "public", "backend_role": web, "expected_owner": expected_owner}
    _provision("encounter_financial")(engine, capability_role=finance, **args)
    _provision("encounter_benefit")(engine, capability_role=finance, **args)
    _provision("reconciliation_fence")(engine, capability_role=reconciliation, **args)

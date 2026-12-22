"""Provision exactly one fresh, isolated Mini App booking rehearsal after seeding."""

from __future__ import annotations

import os
import re
import sys

from provision_capability_namespace import capability_schema_name
from provision_confirmation_subject_role import provision as provision_subject
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection, Engine, make_url

OWNER = "miniapp_synthetic"
RUNTIME = "miniapp_booking"
CAPABILITY = "miniapp_booking_capability"

# Constants only. No identifiers come from workflow inputs or the database.
READ = (
    "users", "token_blacklist", "telegram_configs", "telegram_users", "telegram_mini_app_sessions",
    "doctors", "departments", "department_services", "schedules", "services",
    "medical_specialties", "public_site_media",
    "queue_resources", "clinic_settings", "appointments", "public_booking_requests",
    "public_booking_request_events",
)
READ_COLUMNS = {
    "visit_services": "id, visit_id, qty, duration_minutes_snapshot",
    "patient_access_audit_logs": (
        "id, subject_patient_id, resource_type, action, outcome, "
        "actor_type, actor_staff_user_id, actor_telegram_user_id, extra_data, timestamp"
    ),
    "public_booking_request_notification_outbox": "id, next_attempt_at, created_at",
}
APPEND = (
    "telegram_mini_app_sessions", "appointments", "public_booking_requests",
    "public_booking_request_events", "public_booking_request_notification_outbox",
    "patient_access_audit_logs",
)
LOCK = ("patients", "telegram_users", "doctors", "departments", "services", "clinic_settings")


def _check_booking_tables(db: Connection) -> None:
    tables = sorted(set(READ + APPEND + LOCK + ("visits",)) | READ_COLUMNS.keys())
    owned = db.scalars(text("""
        SELECT relname FROM pg_class
        WHERE relnamespace='public'::regnamespace AND relname=ANY(:tables)
          AND relkind='r' AND relrowsecurity AND relowner=current_user::regrole
    """), {"tables": tables})
    if set(owned) != set(tables):
        raise ValueError("Unexpected booking table ownership or RLS state")

    # On a fresh PostgreSQL 17 cluster, 0176 installs exactly these two
    # trigger-only policies. Check their bodies as well as their names.
    guard = "((CURRENT_USER = 'pg_database_owner'::name) AND (pg_trigger_depth() > 0))"
    policies = db.execute(text("""
        SELECT c.relname, p.polname, p.polcmd::text, p.polpermissive,
               p.polroles = ARRAY['pg_database_owner'::regrole::oid],
               pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)
        FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
        WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY(:tables)
    """), {"tables": tables})
    if set(policies) != {
        ("visits", "financial_fence_read", "r", True, True, guard, None),
        ("visits", "financial_fence_lock", "w", True, True, guard, "false"),
    }:
        raise ValueError("Unexpected booking RLS policies")


def provision(engine: Engine, password: str) -> None:
    url = engine.url
    if (url.drivername != "postgresql+psycopg" or url.host not in {"postgres", "127.0.0.1"}
            or url.database != OWNER or url.username != OWNER or url.query
            or not re.fullmatch("[0-9a-f]{64}", password)):
        raise ValueError("Expected the disposable booking database and a fresh credential")
    with engine.begin() as db:
        db.exec_driver_sql("SET LOCAL search_path = pg_catalog")
        if not db.scalar(text("""
            SELECT current_database()='miniapp_synthetic'
              AND current_user='miniapp_synthetic' AND session_user=current_user
              AND (SELECT count(*) FROM public.patients)=1
              AND EXISTS (SELECT FROM public.patients WHERE address='SYNTHETIC-STAGING-BOOKING'
                          AND NOT is_deleted)
              AND NOT EXISTS (SELECT FROM public.appointments)
              AND NOT EXISTS (SELECT FROM public.public_booking_requests)
              AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN (:runtime,:cap))
        """), {"runtime": RUNTIME, "cap": CAPABILITY}):
            raise ValueError("Expected a fresh synthetic booking fixture")
        _check_booking_tables(db)
        flags = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
        db.exec_driver_sql(f"CREATE ROLE {CAPABILITY} NOLOGIN {flags}")
        db.exec_driver_sql(f"CREATE ROLE {RUNTIME} LOGIN {flags}")

    # Verify the reviewed function bodies, ownership, private namespace and RLS.
    provision_subject(engine, "public", CAPABILITY, RUNTIME, expected_owner="pg_database_owner")
    private = capability_schema_name("public")
    with engine.begin() as db:
        sql = db.exec_driver_sql
        sql("SET LOCAL search_path = pg_catalog")
        sql(f'REVOKE EXECUTE ON FUNCTION "{private}".lock_confirmation_patient(int4) FROM {RUNTIME}')
        for table in (*READ, *READ_COLUMNS):
            columns = f" ({READ_COLUMNS[table]})" if table in READ_COLUMNS else ""
            sql(f"GRANT SELECT{columns} ON public.{table} TO {RUNTIME}")
            predicate = "is_published AND asset_kind='doctor_portrait'" if table == "public_site_media" else "true"
            sql(f"CREATE POLICY t2_read ON public.{table} FOR SELECT TO {RUNTIME} USING ({predicate})")
        for table in APPEND:
            sql(f"GRANT INSERT ON public.{table} TO {RUNTIME}")
            sql(f"CREATE POLICY t2_append ON public.{table} FOR INSERT TO {RUNTIME} WITH CHECK (true)")
            sequence = db.scalar(text("SELECT pg_get_serial_sequence(:relation,'id')"),
                                 {"relation": f"public.{table}"})
            if sequence:
                sql(f"GRANT USAGE ON SEQUENCE {sequence} TO {RUNTIME}")
        # SELECT FOR [NO KEY] UPDATE needs one UPDATE column. Never allow a write.
        for table in LOCK:
            sql(f"GRANT UPDATE (id) ON public.{table} TO {RUNTIME}")
            sql(f"CREATE POLICY t2_lock ON public.{table} FOR UPDATE TO {RUNTIME} "
                "USING (true) WITH CHECK (false)")
        # The operator window can outlast a 15-minute access token.
        sql("GRANT UPDATE (refresh_token_hash, last_active_at, revoked_at) "
            f"ON public.telegram_mini_app_sessions TO {RUNTIME}")
        sql("CREATE POLICY t2_rotate ON public.telegram_mini_app_sessions "
            f"FOR UPDATE TO {RUNTIME} USING (revoked_at IS NULL) WITH CHECK (true)")
        sql("GRANT UPDATE (status, version, appointment_id, updated_at) "
            f"ON public.public_booking_requests TO {RUNTIME}")
        sql("CREATE POLICY t2_confirm ON public.public_booking_requests "
            f"FOR UPDATE TO {RUNTIME} USING (status='pending') "
            "WITH CHECK (status='confirmed' AND appointment_id IS NOT NULL)")
        # Only install a login credential after all preceding checks and grants.
        verifier = db.connection.driver_connection.pgconn.encrypt_password(
            password.encode(), RUNTIME.encode(), b"scram-sha-256"
        ).decode()
        sql(f"ALTER ROLE {RUNTIME} PASSWORD '{verifier}'")


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if (os.environ.get("ENV") != "staging" or os.environ.get("TELEGRAM_BOT_TOKEN")
            or not re.fullmatch("[0-9a-f]{40}", sys.argv[1])
            or os.environ.get("APP_VERSION") != sys.argv[1]
            or url.host != "postgres" or url.port != 5432):
        raise ValueError("Expected the reviewed staging bootstrap")
    engine = create_engine(url, hide_parameters=True)
    try:
        provision(engine, sys.stdin.readline().rstrip("\n"))
    finally:
        engine.dispose()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Isolated booking role setup failed") from None

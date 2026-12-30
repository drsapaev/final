"""One-shot setup and assertions for the disposable web booking baseline only."""

from __future__ import annotations

import logging
import os
import re
import sys
from datetime import UTC, datetime, time, timedelta

from provision_confirmation_subject_role import provision as provision_subject
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection, Engine, make_url
from sqlalchemy.orm import Session

OWNER = "clinic_web_seed"
DATABASE = "clinic_web_staging"
RUNTIME = "staging_web_booking"
CAPABILITY = "staging_web_booking_cap"
RECOVERY = "public_booking_attempt_recoveries"

# Fixed identifiers only. No integration worker, staff mutations or Telegram data.
# The public doctor projection loads both catalogs even for a text-only form.
CATALOG_READ_FILTERS = {
    "medical_specialties": "active IS TRUE",
    "public_site_media": "is_published IS TRUE AND asset_kind = 'doctor_portrait'",
}
READ = (
    *CATALOG_READ_FILTERS,
    "users",
    "token_blacklist",
    "doctors",
    "departments",
    "department_services",
    "schedules",
    "services",
    "queue_resources",
    "clinic_settings",
    "appointments",
    "public_booking_requests",
    "public_booking_request_events",
    RECOVERY,
)
READ_COLUMNS = {
    "visit_services": "id, visit_id, qty, duration_minutes_snapshot",
    "patient_access_audit_logs": "id",
    "public_booking_request_notification_outbox": "id, next_attempt_at, created_at",
}
APPEND = (
    "appointments",
    "public_booking_requests",
    "public_booking_request_events",
    "public_booking_request_notification_outbox",
    "patient_access_audit_logs",
    RECOVERY,
)
LOCK = ("users", "doctors", "departments", "services", "clinic_settings")


# Browser-only supplement. Keep the API replay probe's privileges unchanged.
# Authentication and registrar reads need their own RLS policies. No patient
# updates, administrative grants, role membership, or general table writes.
BROWSER_READ = (
    "messages", "lab_orders", "user_profiles", "user_preferences",
    "roles", "permissions", "user_roles", "role_permissions",
    "two_factor_auth", "notification_events", "notification_deliveries",
    "queue_profiles", "service_categories", "queue_entries", "daily_queues",
    "department_queue_settings",
)
# main._warm_table_reflection reads these defaults on every cold start.
BROWSER_DEFAULTS = (
    "lab_catalog_units", "lab_catalog_analytes", "lab_catalog_reference_ranges",
    "lab_report_templates", "lab_report_template_versions", "lab_report_sections",
    "lab_report_field_defs",
)
# The background lab monitor starts even on a booking-only API. Allow its
# SELECT statements, with no RLS policy exposing clinical rows.
BROWSER_EMPTY = (
    "lab_results", "lab_report_instances", "lab_report_values", "lab_critical_communications",
)
BROWSER_APPEND = (
    "login_attempts", "user_sessions", "refresh_tokens", "audit_logs", "user_activities",
)
BROWSER_LOCK = ("user_profiles", "two_factor_auth")
BROWSER_UPDATE = {
    # A successful login rotates the auth epoch and revokes previous sessions.
    # Do not give the browser role UPDATE(id) on any writable table.
    "users": "auth_epoch, updated_at",
    "user_sessions": "revoked",
    "refresh_tokens": "revoked, revoked_at",
    "public_booking_requests": (
        "status, appointment_id, appointment_date, appointment_time, "
        "settings_version, version, updated_at"
    ),
    "notification_deliveries": (
        "delivery_status, first_delivered_at, seen_at, read_at, updated_at"
    ),
}


def check_fixture(db) -> None:
    if not db.scalar(
        text("""
        SELECT current_user=:owner AND session_user=current_user
          AND current_database()=:database
          AND (SELECT count(*)=8 AND count(*) FILTER (
                WHERE starts_with(last_name,'SYNTHETIC-') AND NOT is_deleted)=8
               FROM public.patients)
    """),
        {"owner": OWNER, "database": DATABASE},
    ):
        raise ValueError("Unexpected fixture")


def seed(db: Session) -> None:
    import app.db.base  # noqa: F401 - register all models
    from app.models.clinic import ClinicSettings, Doctor, Schedule
    from app.models.department import Department
    from app.models.patient import Patient
    from app.models.service import Service
    from app.models.user import User
    from app.services.public_booking_availability import PUBLIC_BOOKING_TIMEZONE

    def user(role):
        return User(
            username=f"synthetic-web-{role.lower()}",
            role=role,
            full_name=f"SYNTHETIC-{role}",
            hashed_password="!",
            is_active=True,
            is_superuser=False,
        )

    doctor_user, patient_user = user("Doctor"), user("Patient")
    department = Department(
        key="synthetic-web",
        name_ru="SYNTHETIC-web",
        name_uz="SYNTHETIC-web",
        active=True,
    )
    db.add_all([doctor_user, patient_user, department])
    db.flush()
    patient = (
        db.query(Patient).filter(Patient.user_id.is_(None)).order_by(Patient.id).first()
    )
    if patient is None:
        raise ValueError("Missing unlinked fixture")
    patient.user_id = patient_user.id

    doctor = Doctor(
        user_id=doctor_user.id,
        department_id=department.id,
        specialty="cardiology",
        active=True,
        show_on_website=True,
        slug="synthetic-web-doctor",
        bio_ru="SYNTHETIC-web",
        bio_uz="SYNTHETIC-web",
    )
    service = Service(
        name="SYNTHETIC-web-ru",
        name_uz="SYNTHETIC-web-uz-Latn",
        slug="synthetic-web-service",
        description_ru="SYNTHETIC-web",
        description_uz="SYNTHETIC-web",
        duration_minutes=20,
        active=True,
        show_on_website=True,
        requires_doctor=True,
    )
    db.add_all([doctor, service])
    db.flush()
    day = datetime.now(PUBLIC_BOOKING_TIMEZONE).date() + timedelta(days=3)
    if day.weekday() == 6:
        day += timedelta(days=1)
    db.add(
        Schedule(
            doctor_id=doctor.id,
            weekday=day.weekday(),
            start_time=time(9),
            end_time=time(11),
            breaks=[],
            active=True,
        )
    )
    db.add(
        ClinicSettings(
            key="public_booking_settings",
            category="booking_settings",
            updated_by=doctor_user.id,
            value={
                "version": 1,
                "is_enabled": True,
                "mode": "registrar_request",
                "booking_horizon_days": 30,
                "service_ids": [service.id],
                "doctor_ids": [doctor.id],
            },
        )
    )
    db.add(
        ClinicSettings(
            key=f"public_booking_calendar_year_{day.year}",
            category="booking_calendar",
            updated_by=doctor_user.id,
            value={
                "version": 1,
                "year": day.year,
                "is_confirmed": True,
                "holidays": [],
                "confirmed_at": datetime.now(UTC).isoformat(),
                "confirmed_by": doctor_user.id,
            },
        )
    )


def grant_browser_lab_denials(db: Connection) -> None:
    # SQLAlchemy includes the nullable audit fields in INSERT and fetches
    # only the generated primary key and timestamp via RETURNING.
    sequence = db.scalar(text(
        "SELECT pg_get_serial_sequence('public.user_audit_logs', 'id')"
    ))
    if sequence != "public.user_audit_logs_id_seq":
        raise ValueError("Unexpected browser audit sequence")
    sql = db.exec_driver_sql
    predicate = (
        "action = 'ACCESS_DENIED' AND resource_type = 'lab' "
        "AND user_id IS NOT NULL AND resource_id IS NULL "
        "AND request_id <> '' AND session_id = request_id"
    )
    sql(
        "GRANT INSERT (user_id, action, resource_type, resource_id, description, "
        "old_values, new_values, diff_hash, ip_address, user_agent, session_id, request_id) "
        f"ON public.user_audit_logs TO {RUNTIME}"
    )
    sql(f"GRANT SELECT (id, created_at) ON public.user_audit_logs TO {RUNTIME}")
    sql(f"GRANT USAGE ON SEQUENCE public.user_audit_logs_id_seq TO {RUNTIME}")
    sql(
        "CREATE POLICY web_lab_denial ON public.user_audit_logs "
        f"FOR INSERT TO {RUNTIME} WITH CHECK ({predicate})"
    )
    # The server default uses the transaction timestamp. RETURNING needs
    # the new row, not the metadata of denials from earlier transactions.
    sql(
        "CREATE POLICY web_lab_returning ON public.user_audit_logs "
        f"FOR SELECT TO {RUNTIME} USING ({predicate} AND created_at = now())"
    )


def provision(engine: Engine, password: str, *, browser: bool = False) -> None:
    read = READ + BROWSER_READ + BROWSER_APPEND + BROWSER_EMPTY + BROWSER_DEFAULTS if browser else READ
    append = APPEND + BROWSER_APPEND if browser else APPEND
    url = engine.url
    if (
        url.drivername != "postgresql+psycopg"
        or url.host not in {"postgres", "127.0.0.1"}
        or url.database != DATABASE
        or url.username != OWNER
        or url.query
        or not re.fullmatch("[0-9a-f]{64}", password)
    ):
        raise ValueError("Expected disposable database and generated credential")
    with Session(engine) as db, db.begin():
        check_fixture(db)
        if db.scalar(
            text("""
            SELECT EXISTS (SELECT FROM pg_roles WHERE rolname IN (:runtime,:cap))
                OR EXISTS (SELECT FROM public.appointments)
                OR EXISTS (SELECT FROM public.public_booking_requests)
                OR EXISTS (SELECT FROM public.public_booking_attempt_recoveries)
                OR EXISTS (SELECT FROM public.clinic_settings WHERE key='public_booking_settings'
                           OR starts_with(key,'public_booking_calendar_year_'))
        """),
            {"runtime": RUNTIME, "cap": CAPABILITY},
        ):
            raise ValueError("Not a fresh database")
        checked = set(read + append + LOCK + ("patients", "visits")) | READ_COLUMNS.keys()
        if browser:
            checked.add("user_audit_logs")
        for table in sorted(checked):
            if not db.scalar(
                text("""
                SELECT relrowsecurity AND relowner=current_user::regrole
                  AND NOT EXISTS (
                    SELECT FROM pg_policy WHERE polrelid=c.oid AND NOT (
                        -- Revision 0176 reserves these trigger policies for the owner.
                        c.oid='public.visits'::regclass
                        AND polroles=ARRAY['pg_database_owner'::regrole::oid]
                        AND (polname,polcmd) IN (('financial_fence_read','r'),('financial_fence_lock','w'))
                    )
                  )
                FROM pg_class c WHERE c.oid=to_regclass(:relation) AND relkind='r'
            """),
                {"relation": f"public.{table}"},
            ):
                raise ValueError(f"Unexpected booking ownership or RLS state: {table}")
        if browser:
            # Seed as the disposable owner only. Keep the seeder's commits
            # inside the bootstrap transaction, never grant runtime writes.
            import app.db.base  # noqa: F401
            from app.services.lab_reporting_service import LabReportingService

            # Migrations already supply some templates. Units start empty.
            if db.scalar(text("SELECT EXISTS (SELECT FROM public.lab_catalog_units)")):
                raise ValueError("Expected empty browser unit catalog")
            with Session(db.connection(), join_transaction_mode="create_savepoint") as bootstrap:
                LabReportingService(bootstrap).list_templates()
        seed(db)
        flags = (
            "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
        )
        db.execute(text(f"CREATE ROLE {CAPABILITY} NOLOGIN {flags}"))
        db.execute(text(f"CREATE ROLE {RUNTIME} LOGIN {flags}"))

    # Recovery requires lock_booking_patient. The keyed-write preflight also
    # checks lock_confirmation_patient, then replay locks the actor in users.
    provision_subject(
        engine, "public", CAPABILITY, RUNTIME, expected_owner="pg_database_owner"
    )
    with engine.begin() as db:
        sql = db.exec_driver_sql
        sql("SET LOCAL search_path = pg_catalog")
        for table in (*read, *READ_COLUMNS):
            columns = f" ({READ_COLUMNS[table]})" if table in READ_COLUMNS else ""
            predicate = CATALOG_READ_FILTERS.get(table, "true")
            sql(f"GRANT SELECT{columns} ON public.{table} TO {RUNTIME}")
            if browser and table in BROWSER_EMPTY:
                continue
            sql(
                f"CREATE POLICY web_read ON public.{table} FOR SELECT TO {RUNTIME} "
                f"USING ({predicate})"
            )
        for table in append:
            sql(f"GRANT INSERT ON public.{table} TO {RUNTIME}")
            sql(
                f"CREATE POLICY web_append ON public.{table} FOR INSERT TO {RUNTIME} WITH CHECK (true)"
            )
            sequence = db.scalar(
                text("SELECT pg_get_serial_sequence(:relation,'id')"),
                {"relation": f"public.{table}"},
            )
            if sequence:
                if not re.fullmatch(r"public\.[a-z_]+", sequence):
                    raise ValueError("Unexpected sequence")
                sql(f"GRANT USAGE ON SEQUENCE {sequence} TO {RUNTIME}")
        if browser:
            grant_browser_lab_denials(db)
            for table, columns in BROWSER_UPDATE.items():
                sql(f"GRANT UPDATE ({columns}) ON public.{table} TO {RUNTIME}")
                sql(
                    f"CREATE POLICY web_transition ON public.{table} FOR UPDATE "
                    f"TO {RUNTIME} USING (true) WITH CHECK (true)"
                )
        for table in (LOCK + BROWSER_LOCK if browser else LOCK):
            if browser and table in BROWSER_UPDATE:
                continue
            # Permit SELECT FOR UPDATE, but deny writing back even the same id.
            sql(f"GRANT UPDATE (id) ON public.{table} TO {RUNTIME}")
            sql(
                f"CREATE POLICY web_lock ON public.{table} FOR UPDATE TO {RUNTIME} "
                "USING (true) WITH CHECK (false)"
            )
        sql(f"GRANT DELETE ON public.{RECOVERY} TO {RUNTIME}")
        sql(
            f"CREATE POLICY web_resolve ON public.{RECOVERY} FOR DELETE TO {RUNTIME} USING (true)"
        )
        if browser:
            ready = db.scalar(
                text("""
                    SELECT NOT rolsuper AND NOT rolbypassrls
                      AND NOT has_any_column_privilege(oid, 'public.patients', 'UPDATE')
                      AND NOT has_any_column_privilege(oid, 'public.user_audit_logs', 'UPDATE')
                      AND NOT has_table_privilege(oid, 'public.user_audit_logs', 'DELETE, TRUNCATE')
                      AND NOT EXISTS (
                          SELECT FROM pg_attribute a
                          WHERE a.attrelid = 'public.user_audit_logs'::regclass
                            AND a.attnum > 0 AND NOT a.attisdropped
                            AND (has_column_privilege(r.oid, a.attrelid, a.attnum, 'SELECT')
                                   <> (a.attname IN ('id', 'created_at'))
                              OR has_column_privilege(r.oid, a.attrelid, a.attnum, 'INSERT')
                                   <> (a.attname NOT IN ('id', 'created_at')))
                      )
                      AND NOT has_any_column_privilege(oid, 'public.users', 'INSERT')
                      AND NOT has_column_privilege(oid, 'public.users', 'role', 'UPDATE')
                      AND NOT has_column_privilege(oid, 'public.users', 'id', 'UPDATE')
                      AND NOT has_column_privilege(oid, 'public.users', 'hashed_password', 'UPDATE')
                      AND NOT has_column_privilege(oid, 'public.user_profiles', 'phone', 'UPDATE')
                      AND has_column_privilege(oid, 'public.users', 'auth_epoch', 'UPDATE')
                      AND has_column_privilege(oid, 'public.user_profiles', 'id', 'UPDATE')
                      AND has_column_privilege(oid, 'public.two_factor_auth', 'id', 'UPDATE')
                      AND has_table_privilege(oid, 'public.user_activities', 'INSERT')
                      AND has_table_privilege(oid, 'public.queue_profiles', 'SELECT')
                      AND has_table_privilege(oid, 'public.service_categories', 'SELECT')
                      AND has_table_privilege(oid, 'public.department_queue_settings', 'SELECT')
                      AND has_table_privilege(oid, 'public.queue_entries', 'SELECT')
                      AND has_table_privilege(oid, 'public.daily_queues', 'SELECT')
                      AND NOT has_any_column_privilege(oid, 'public.queue_entries', 'UPDATE')
                      AND NOT has_table_privilege(oid, 'public.queue_entries', 'INSERT')
                      AND NOT has_table_privilege(oid, 'public.lab_catalog_units', 'INSERT')
                      AND has_column_privilege(oid, 'public.public_booking_requests', 'status', 'UPDATE')
                      AND NOT has_column_privilege(oid, 'public.public_booking_requests', 'patient_id', 'UPDATE')
                      AND has_table_privilege(oid, 'public.notification_deliveries', 'SELECT')
                      AND has_table_privilege(oid, 'public.login_attempts', 'INSERT')
                    FROM pg_roles r WHERE rolname=:runtime
                """),
                {"runtime": RUNTIME},
            )
            if not ready:
                raise ValueError("Unexpected browser role privileges")
        verifier = db.connection.driver_connection.pgconn.encrypt_password(
            password.encode(), RUNTIME.encode(), b"scram-sha-256"
        ).decode()
        sql(f"ALTER ROLE {RUNTIME} PASSWORD '{verifier}'")


def verify(engine: Engine, mode: str) -> None:
    """Observe durable effects separately from the API and advance only the fixture."""
    direct = mode == "confirmed_appointment"
    with engine.begin() as db:
        check_fixture(db)
        counts = db.execute(
            text("""
            WITH subject AS (
                SELECT p.id FROM public.patients p JOIN public.users u ON u.id=p.user_id
                WHERE u.username='synthetic-web-patient' AND u.role='Patient' AND NOT p.is_deleted
            )
            SELECT (SELECT count(*) FROM public.public_booking_attempt_recoveries),
                   (SELECT count(*) FROM public.public_booking_requests),
                   (SELECT count(*) FROM public.public_booking_requests WHERE status='pending'
                    AND appointment_id IS NULL AND patient_id=(SELECT id FROM subject)),
                   (SELECT count(*) FROM public.appointments),
                   (SELECT count(*) FROM public.appointments WHERE duration_minutes_snapshot=20
                    AND status='scheduled' AND patient_id=(SELECT id FROM subject)),
                   (SELECT count(*) FROM public.patient_access_audit_logs
                    WHERE extra_data->>'replayed'='true' AND subject_patient_id=(SELECT id FROM subject))
        """)
        ).one()
        if counts != (0, 1, 1, int(direct), int(direct), 1 + int(direct)):
            raise ValueError("Unexpected saved booking or replay count")
        if not direct:
            changed = db.execute(
                text("""
                UPDATE public.clinic_settings
                SET value = value::jsonb || jsonb_build_object('version', 2, 'mode', 'confirmed_appointment')
                WHERE key='public_booking_settings' AND value->>'mode'='registrar_request'
                  AND value->>'version'='1'
            """)
            )
            if changed.rowcount != 1:
                raise ValueError("Unexpected booking mode")


def main() -> None:
    sha, phase = sys.argv[1:]
    url = make_url(os.environ["DATABASE_URL"])
    if (
        os.environ.get("ENV") != "staging"
        or any(
            os.environ.get(k)
            for k in ("TELEGRAM_BOT_TOKEN", "SENTRY_DSN", "TEXTBEE_API_KEY", "TESTING")
        )
        or not re.fullmatch("[0-9a-f]{40}", sha)
        or os.environ.get("APP_VERSION") != sha
        or url.host != "postgres"
        or url.port != 5432
        or url.username != OWNER
        or url.database != DATABASE
        or url.query
        or url.drivername != "postgresql+psycopg"
    ):
        raise ValueError("Wrong bootstrap")
    engine = create_engine(url, hide_parameters=True)
    try:
        if phase in ("setup", "setup-browser"):
            provision(
                engine, sys.stdin.readline().rstrip("\n"), browser=phase == "setup-browser"
            )
        elif phase in ("registrar_request", "confirmed_appointment"):
            verify(engine, phase)
        else:
            raise ValueError("Unexpected phase")
    finally:
        engine.dispose()


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - redact all DB and configuration failures at CLI boundary
        import traceback

        line = next(
            f.lineno
            for f in reversed(traceback.extract_tb(exc.__traceback__))
            if f.filename == __file__
        )
        raise SystemExit(
            f"Web booking setup failed ({type(exc).__name__} at line {line})"
        ) from None

"""One synthetic Lab reminder. Run only from the protected staging workflow."""

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import logging
import os
import re
import sys
import tempfile
from pathlib import Path

from psycopg import sql
from sqlalchemy import text
from sqlalchemy.engine import make_url

DB = "miniapp_synthetic"
ROLE = "lab_seed_runtime"
SHARED_SHA256 = "717db15e74769649732fa33d0716b8431a13d507579abf0faa16fa6521464be0"
LEASE_COLUMNS = {
    "reminder_claimed_at",
    "reminder_sent_at",
    "confirmation_token",
    "confirmation_expires_at",
}


def require(ok):
    if not ok:
        raise ValueError("Lab staging worker guard failed.")


def check_environment(phase, sha, env):
    require(phase in {"provision", "preflight", "worker"})
    require(env.get("ENV") == "staging" and re.fullmatch("[a-f0-9]{40}", sha))
    require(env.get("APP_VERSION") == sha)
    require(env.get("ARQ_REDIS_URL") == "redis://redis:6379/0")
    url = make_url(env["DATABASE_URL"])
    require(
        (url.drivername, url.host, url.port, url.database)
        == ("postgresql+psycopg", "postgres", 5432, DB)
        and not url.query
    )
    require(bool(env.get("TELEGRAM_BOT_TOKEN")) == (phase == "worker"))
    if phase == "provision":
        require(url.username == DB)
        return
    require(url.username == ROLE and url.password is None)
    require(env.get("TRUSTED_DB_RUNTIME_ROLE") == ROLE)
    require(env.get("TRUSTED_DB_SCHEMA") == "public")
    require(env.get("TRUSTED_DB_SCHEMA_OWNER") == "pg_database_owner")
    require(env.get("PGTZ") == "UTC")


def load_shared(source):
    # Same reviewed module as seed, link, ready, enqueue and verify. No
    # candidate checkout, host mount or unverified module on the import path.
    require(hashlib.sha256(source).hexdigest() == SHARED_SHA256)
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "staging_miniapp_arq_check.py"
        path.write_bytes(source)
        spec = importlib.util.spec_from_file_location("lab_shared", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module


def provision(db, password):
    """Narrow the pre-created passwordless role after ingress closes, in one transaction."""
    require(re.fullmatch(rb"[0-9a-f]{64}", password))
    require(
        db.execute(
            text("""
        SELECT current_database(), current_user, session_user
    """)
        ).one()
        == (DB, DB, DB)
    )
    require(
        db.scalar(
            text("""
        SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole
          OR rolcreatedb OR rolreplication) AND rolpassword IS NULL
        FROM pg_catalog.pg_authid WHERE rolname='lab_seed_runtime'
    """)
        )
        is True
    )
    # The staging environment credential must be the only possible source.
    require(
        db.scalar(
            text("""
        SELECT NOT EXISTS (SELECT FROM public.telegram_configs)
          AND NOT EXISTS (SELECT FROM public.clinic_settings WHERE key='bot_token')
    """)
        )
    )
    ids = db.execute(
        text("""
        SELECT p.id,v.id,t.id,d.id,u.id FROM public.visits v
        JOIN public.patients p ON p.id=v.patient_id
        JOIN public.doctors d ON d.id=v.doctor_id
        JOIN public.users u ON u.id=d.user_id
        JOIN public.telegram_users t ON t.patient_id=p.id
        WHERE p.address='SYNTHETIC-STAGING-CHECK' AND starts_with(p.last_name,'SYNTHETIC-')
          AND starts_with(u.full_name,'SYNTHETIC') AND v.status='pending_confirmation'
          AND v.confirmation_channel='telegram' AND v.reminder_sent_at IS NULL
          AND v.reminder_claimed_at IS NULL AND t.active AND NOT t.blocked
          AND t.notifications_enabled AND t.appointment_reminders
    """)
    ).one()
    require(all(type(value) is int and value > 0 for value in ids))
    patient, visit, link, doctor, user = map(sql.Literal, ids)
    policies = {
        "patients": sql.SQL("id={} AND address='SYNTHETIC-STAGING-CHECK'").format(
            patient
        ),
        "doctors": sql.SQL("id={} AND user_id={}").format(doctor, user),
        "users": sql.SQL("id={} AND starts_with(full_name,'SYNTHETIC')").format(user),
        "telegram_users": sql.SQL("id={} AND patient_id={}").format(link, patient),
        "patient_onboarding_requests": sql.SQL(
            "resolved_patient_id={} AND telegram_user_id={}"
        ).format(patient, link),
        "patient_access_audit_logs": sql.SQL(
            "subject_patient_id={} AND actor_patient_id={} AND actor_telegram_user_id={} "
            "AND resource_type='cabinet_summary'"
        ).format(patient, patient, link),
        # Token lookup requires SELECT, but RLS must expose no configuration rows.
        "telegram_configs": None,
        "clinic_settings": None,
    }
    require(
        db.scalar(
            text("""
        SELECT count(*) FROM pg_catalog.pg_class
        WHERE relnamespace='public'::regnamespace AND relrowsecurity
          AND relname=ANY(:tables)
    """),
            {"tables": [*policies, "visits"]},
        )
        == len(policies) + 1
    )
    connection = db.connection().connection.driver_connection
    with connection.cursor() as cur:
        for table, predicate in policies.items():
            target = sql.Identifier("public", table)
            cur.execute(
                sql.SQL("GRANT SELECT ON {} TO lab_seed_runtime").format(target)
            )
            if predicate is not None:
                cur.execute(
                    sql.SQL(
                        "CREATE POLICY lab_read ON {} FOR SELECT TO lab_seed_runtime USING ({})"
                    ).format(target, predicate)
                )
        # Remove write grants inherited from the canonical setup scripts.
        cur.execute(
            "REVOKE USAGE ON ALL SEQUENCES IN SCHEMA public FROM lab_seed_runtime"
        )
        cur.execute(
            "REVOKE INSERT ON public.all_free_requests, public.all_free_request_lines, "
            "public.all_free_request_events FROM lab_seed_runtime"
        )
        cur.execute("REVOKE UPDATE (status) ON public.payments FROM lab_seed_runtime")
        cur.execute(
            "REVOKE UPDATE (total_amount, updated_at) ON public.payment_invoices FROM lab_seed_runtime"
        )
        cur.execute(
            "REVOKE UPDATE (visit_amount) ON public.payment_invoice_visits FROM lab_seed_runtime"
        )
        cur.execute(
            "GRANT UPDATE (reminder_claimed_at, reminder_sent_at, confirmation_token, "
            "confirmation_expires_at) ON public.visits TO lab_seed_runtime"
        )
        identity = sql.SQL("id={} AND patient_id={} AND doctor_id={}").format(
            visit, patient, doctor
        )
        cur.execute(
            sql.SQL(
                "CREATE POLICY lab_one_visit ON public.visits AS RESTRICTIVE "
                "FOR SELECT TO lab_seed_runtime USING ({})"
            ).format(identity)
        )
        scope = sql.SQL(
            "{} AND status='pending_confirmation' AND confirmation_channel='telegram' "
            "AND EXISTS (SELECT FROM public.patients p WHERE p.id=visits.patient_id)"
        ).format(identity)
        cur.execute(
            sql.SQL(
                "CREATE POLICY lab_lease ON public.visits FOR UPDATE TO lab_seed_runtime "
                "USING ({}) WITH CHECK ({})"
            ).format(scope, scope)
        )
        verifier = connection.pgconn.encrypt_password(
            password, ROLE.encode(), b"scram-sha-256"
        )
        cur.execute(
            sql.SQL("ALTER ROLE lab_seed_runtime PASSWORD {}").format(
                sql.Literal(verifier.decode("ascii"))
            )
        )


def check_worker(db):
    from app.services.encounter_benefit_net import require_postgres_quote_capability

    require(
        db.execute(
            text("""
        SELECT current_database(),current_user,session_user,current_setting('TimeZone'),
               current_setting('row_security')
    """)
        ).one()
        == (DB, ROLE, ROLE, "UTC", "on")
    )
    require_postgres_quote_capability(db)
    writes = set(
        db.execute(
            text("""
        SELECT table_name,column_name,privilege_type
        FROM information_schema.column_privileges
        WHERE table_schema='public' AND grantee IN (current_user,'PUBLIC')
          AND privilege_type IN ('UPDATE','INSERT')
    """)
        )
    )
    require(writes == {("visits", column, "UPDATE") for column in LEASE_COLUMNS})
    require(
        not db.scalar(
            text("""
        SELECT EXISTS (SELECT FROM information_schema.table_privileges
        WHERE table_schema='public' AND grantee IN (current_user,'PUBLIC')
          AND privilege_type IN ('DELETE','TRUNCATE','TRIGGER'))
    """)
        )
    )
    require(
        db.scalar(
            text("""
        SELECT NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members
                           WHERE member=current_user::regrole)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_class
              WHERE relnamespace='public'::regnamespace
              AND CASE WHEN relkind='S' THEN has_sequence_privilege(oid,'USAGE,UPDATE')
                       ELSE false END)
          AND NOT EXISTS (
              SELECT FROM unnest(ARRAY[
                  'public.visits','public.patients','public.telegram_users',
                  'public.doctors','public.users','public.patient_onboarding_requests',
                  'public.patient_access_audit_logs','public.telegram_configs','public.clinic_settings'
              ]) AS protected_table WHERE NOT row_security_active(protected_table)
          )
          AND NOT EXISTS (SELECT FROM public.telegram_configs)
          AND NOT EXISTS (SELECT FROM public.clinic_settings)
    """)
        )
    )


def check_quote(db, visit):
    # The canonical quote also verifies the definer's policies and triggers.
    # Exercise it before credentials, even for a fixture without benefits.
    from app.services.encounter_benefit_net import benefit_visit_quote

    require(benefit_visit_quote(db, visit.id) is None)


def run(phase, sha, stream):
    check_environment(phase, sha, os.environ)
    password = stream.readline(66).rstrip(b"\n")
    require(re.fullmatch(rb"[0-9a-f]{64}", password))
    if phase != "provision":
        os.environ["PGPASSWORD"] = password.decode("ascii")
    shared = load_shared(stream.read(65537))
    with shared.SessionLocal() as db:
        require(str(shared.settings.ARQ_REDIS_URL) == os.environ["ARQ_REDIS_URL"])
        require(db.get_bind().url == make_url(os.environ["DATABASE_URL"]))
        require(bool(shared.settings.TELEGRAM_BOT_TOKEN) == (phase == "worker"))
        if phase == "provision":
            shared.verify_runtime(db, sha)
        else:
            check_worker(db)
        patient, visit, user = shared.fixture(db)
        require(shared.native_cabinet_view(db, patient, user))
        if phase == "provision":
            provision(db, password)
            db.commit()
            return
        require(
            visit.confirmation_channel == "telegram" and visit.reminder_sent_at is None
        )
        require(user.appointment_reminders and user.notifications_enabled)
        check_quote(db, visit)
        if phase == "worker":
            asyncio.run(shared.run_queue_check("worker", db, visit, user))


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        run(sys.argv[1], sys.argv[2], sys.stdin.buffer)
    except Exception:  # noqa: BLE001 - never print exception payloads from the worker.
        # Never log database details, Telegram data, URLs or exception payloads.
        sys.exit(1)

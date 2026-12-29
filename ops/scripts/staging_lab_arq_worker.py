"""One synthetic Lab or Registrar reminder from the protected staging workflow."""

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
REGISTRAR_SHA = "6032573b5324ea9229d9ebf6c145b04570976dd3"
REGISTRAR_11_SHA = "60cfad8a4e1241c8d86beea56291940983593130"
LAB_RELEASE_SHA = "354175777cccda4563ee3e46965e720911e2290f"
REGISTRAR_ROLE = "registrar_reminder_runtime"
SHARED_SHA256 = "717db15e74769649732fa33d0716b8431a13d507579abf0faa16fa6521464be0"
LEASE_COLUMNS = {
    "reminder_claimed_at",
    "reminder_sent_at",
    "confirmation_token",
    "confirmation_expires_at",
}


def require(ok):
    if not ok:
        raise ValueError("Staging worker guard failed.")


def runtime_role(sha):
    if sha in (REGISTRAR_SHA, REGISTRAR_11_SHA, LAB_RELEASE_SHA):
        return REGISTRAR_ROLE
    return ROLE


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
    role = runtime_role(sha)
    require(url.username == role and url.password is None)
    require("PGPASSWORD" not in env)
    require(env.get("TRUSTED_DB_RUNTIME_ROLE") == role)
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


def revoke_lab_writes(cur):
    cur.execute("REVOKE USAGE ON ALL SEQUENCES IN SCHEMA public FROM lab_seed_runtime")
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


def narrow_registrar(cur):
    from app.db.capability_namespace import capability_schema_name

    private = sql.Identifier(capability_schema_name("public"))
    cur.execute(
        "REVOKE ALL ON ALL TABLES IN SCHEMA public FROM registrar_reminder_runtime"
    )
    cur.execute(
        "REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM registrar_reminder_runtime"
    )
    cur.execute(
        sql.SQL(
            "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA {} FROM registrar_reminder_runtime"
        ).format(private)
    )
    # The canonical quote checks the ACLs of its two financial guards as well.
    cur.execute(
        sql.SQL(
            "GRANT EXECUTE ON FUNCTION {0}.financial_lock_rows(text,integer[]), "
            "{0}.financial_probe_group(integer), {0}.encounter_benefit_quote(integer) "
            "TO registrar_reminder_runtime"
        ).format(private)
    )
    cur.execute("GRANT SELECT ON public.visits TO registrar_reminder_runtime")


def provision(db, password, role):
    """Narrow the pre-created passwordless role after ingress closes, in one transaction."""
    require(re.fullmatch(rb"[0-9a-f]{64}", password))
    require(role in (ROLE, REGISTRAR_ROLE))
    grantee = sql.Identifier(role)
    require(
        db.execute(
            text(
                """
        SELECT current_database(), current_user, session_user
    """
            )
        ).one()
        == (DB, DB, DB)
    )
    require(
        db.scalar(
            text(
                """
        SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole
          OR rolcreatedb OR rolreplication) AND rolpassword IS NULL
        FROM pg_catalog.pg_authid WHERE rolname=:role
    """
            ),
            {"role": role},
        )
        is True
    )
    # The staging environment credential must be the only possible source.
    require(
        db.scalar(
            text(
                """
        SELECT NOT EXISTS (SELECT FROM public.telegram_configs)
          AND NOT EXISTS (SELECT FROM public.clinic_settings WHERE key='bot_token')
    """
            )
        )
    )
    ids = db.execute(
        text(
            """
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
    """
        )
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
    registrar = role == REGISTRAR_ROLE
    if registrar:
        policies["visit_services"] = sql.SQL("visit_id={}").format(visit)
    require(
        db.scalar(
            text(
                """
        SELECT count(*) FROM pg_catalog.pg_class
        WHERE relnamespace='public'::regnamespace AND relrowsecurity
          AND relname=ANY(:tables)
    """
            ),
            {"tables": [*policies, "visits"]},
        )
        == len(policies) + 1
    )
    connection = db.connection().connection.driver_connection
    with connection.cursor() as cur:
        if registrar:
            # The canonical bootstrap installs finance access before seeding.
            # Drop its table/column grants before the role receives a password.
            narrow_registrar(cur)
        for table, predicate in policies.items():
            target = sql.Identifier("public", table)
            cur.execute(sql.SQL("GRANT SELECT ON {} TO {}").format(target, grantee))
            if registrar:
                # A permissive bootstrap SELECT must not widen this scope.
                cur.execute(
                    sql.SQL(
                        "CREATE POLICY registrar_scope ON {} AS RESTRICTIVE "
                        "FOR SELECT TO {} USING ({})"
                    ).format(
                        target,
                        grantee,
                        predicate if predicate is not None else sql.SQL("false"),
                    )
                )
            if predicate is not None:
                cur.execute(
                    sql.SQL(
                        "CREATE POLICY reminder_read ON {} FOR SELECT TO {} USING ({})"
                    ).format(target, grantee, predicate)
                )
        if not registrar:
            revoke_lab_writes(cur)
        cur.execute(
            sql.SQL(
                "GRANT UPDATE (reminder_claimed_at, reminder_sent_at, confirmation_token, "
                "confirmation_expires_at) ON public.visits TO {}"
            ).format(grantee)
        )
        identity = sql.SQL("id={} AND patient_id={} AND doctor_id={}").format(
            visit, patient, doctor
        )
        cur.execute(
            sql.SQL(
                "CREATE POLICY reminder_one_visit ON public.visits AS RESTRICTIVE "
                "FOR SELECT TO {} USING ({})"
            ).format(grantee, identity)
        )
        scope = sql.SQL(
            "{} AND status='pending_confirmation' AND confirmation_channel='telegram' "
            "AND EXISTS (SELECT FROM public.patients p WHERE p.id=visits.patient_id)"
        ).format(identity)
        if registrar:
            # Restrict even a blind UPDATE if another permissive policy exists.
            cur.execute(
                sql.SQL(
                    "CREATE POLICY registrar_update_scope ON public.visits AS RESTRICTIVE "
                    "FOR UPDATE TO {} USING ({}) WITH CHECK ({})"
                ).format(grantee, scope, scope)
            )
        cur.execute(
            sql.SQL(
                "CREATE POLICY reminder_lease ON public.visits FOR UPDATE TO {} "
                "USING ({}) WITH CHECK ({})"
            ).format(grantee, scope, scope)
        )
        verifier = connection.pgconn.encrypt_password(
            password, role.encode(), b"scram-sha-256"
        )
        cur.execute(
            sql.SQL("ALTER ROLE {} PASSWORD {}").format(
                grantee, sql.Literal(verifier.decode("ascii"))
            )
        )


def check_worker(db, role):
    from app.services.encounter_benefit_net import require_postgres_quote_capability

    require(
        db.execute(
            text(
                """
        SELECT current_database(),current_user,session_user,current_setting('TimeZone'),
               current_setting('row_security')
    """
            )
        ).one()
        == (DB, role, role, "UTC", "on")
    )
    require_postgres_quote_capability(db)
    if role == REGISTRAR_ROLE:
        from app.db.capability_namespace import capability_schema_name

        reads = set(
            db.scalars(
                text(
                    """
            SELECT DISTINCT table_name FROM information_schema.column_privileges
            WHERE table_schema='public' AND grantee IN (current_user,'PUBLIC')
              AND privilege_type='SELECT'
        """
                )
            )
        )
        require(
            reads
            == {
                "patients",
                "visits",
                "doctors",
                "users",
                "telegram_users",
                "patient_onboarding_requests",
                "patient_access_audit_logs",
                "telegram_configs",
                "clinic_settings",
                "visit_services",
            }
        )
        require(db.scalar(text("SELECT row_security_active('public.visit_services')")))
        require(
            db.scalar(
                text(
                    """
            SELECT count(*) = 3 FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname=:private AND has_function_privilege(p.oid,'EXECUTE')
        """
                ),
                {"private": capability_schema_name("public")},
            )
        )
    writes = set(
        db.execute(
            text(
                """
        SELECT table_name,column_name,privilege_type
        FROM information_schema.column_privileges
        WHERE table_schema='public' AND grantee IN (current_user,'PUBLIC')
          AND privilege_type IN ('UPDATE','INSERT')
    """
            )
        )
    )
    require(writes == {("visits", column, "UPDATE") for column in LEASE_COLUMNS})
    require(
        not db.scalar(
            text(
                """
        SELECT EXISTS (SELECT FROM information_schema.table_privileges
        WHERE table_schema='public' AND grantee IN (current_user,'PUBLIC')
          AND privilege_type IN ('DELETE','TRUNCATE','TRIGGER'))
    """
            )
        )
    )
    require(
        db.scalar(
            text(
                """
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
    """
            )
        )
    )


def check_quote(db, visit):
    # The canonical quote also verifies the definer's policies and triggers.
    # Exercise it before credentials, even for a fixture without benefits.
    from app.services.encounter_benefit_net import benefit_visit_quote

    require(benefit_visit_quote(db, visit.id) is None)


def run(phase, sha, stream):
    check_environment(phase, sha, os.environ)
    role = runtime_role(sha)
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
            check_worker(db, role)
        patient, visit, user = shared.fixture(db)
        require(shared.native_cabinet_view(db, patient, user))
        if phase == "provision":
            provision(db, password, role)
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

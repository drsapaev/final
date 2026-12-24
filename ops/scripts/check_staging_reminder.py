"""Staging Check 5. Run only via check_staging_reminder.sh in its private network."""

import asyncio
import logging
import os
import re
import secrets
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path("/check")
SETUP = "stage5_setup"
OWNER = "stage5_finance"
REDIS = "redis://127.0.0.1:6379/0"


def require(condition):
    if not condition:
        raise RuntimeError("Check 5 invariant failed")


def isolated(phase, interfaces, env):
    require(phase in {"prepare", "worker", "verify"})
    require(interfaces == {"lo"} and env.get("ENV") == "staging")
    require(
        not any(
            env.get(k)
            for k in ("DATABASE_URL", "PGPASSWORD", "TELEGRAM_BOT_TOKEN", "SENTRY_DSN")
        )
    )


def read_key():
    key = sys.stdin.readline().strip()
    require(re.fullmatch("[0-9a-f]{64}", key))
    return key


def mock_only(manager, provider_type):
    provider = manager.get_provider()
    require(
        type(provider) is provider_type
        and list(manager.providers.values()) == [provider]
    )
    return provider


def provision(engine, guard):
    import provision_all_free_backend_role as free
    import provision_encounter_benefit_role as benefits
    import provision_encounter_financial_role as finance
    from sqlalchemy import text

    with engine.begin() as conn:
        require(
            conn.execute(
                text("SELECT current_database(),current_user,session_user")
            ).one()
            == (guard.DB,) * 3
        )
        require(
            conn.scalar(
                text("""
            SELECT pg_get_userbyid(nspowner)='pg_database_owner'
              AND NOT EXISTS (SELECT FROM public.visits)
              AND NOT EXISTS (SELECT FROM public.patients)
              AND NOT EXISTS (SELECT FROM public.telegram_users)
              AND NOT EXISTS (SELECT FROM public.telegram_configs)
              AND NOT EXISTS (SELECT FROM public.clinic_settings WHERE key='bot_token')
            FROM pg_namespace WHERE nspname='public'
        """)
            )
        )
        # Only this passwordless bootstrap identity receives the backend grants.
        conn.exec_driver_sql("CREATE ROLE stage5_setup LOGIN NOSUPERUSER NOBYPASSRLS")
        conn.exec_driver_sql(
            "CREATE ROLE stage5_finance NOLOGIN NOSUPERUSER NOBYPASSRLS"
        )
    options = {
        "schema": "public",
        "backend_role": SETUP,
        "capability_role": OWNER,
        "expected_owner": "pg_database_owner",
    }
    free.provision(engine, "public", SETUP, expected_owner="pg_database_owner")
    finance.provision(engine, **options)
    benefits.provision(engine, **options, enable_registrar_decisions=False)


def seed(db):
    from app.models.user import User
    from app.services.patient_access_audit import log_patient_access
    from app.synthetic_seed import seed_staging_reminder_fixture

    fixture = seed_staging_reminder_fixture(db)
    require(fixture["expected_channel"] == "pwa")
    log_patient_access(
        db,
        actor_user=db.get(User, fixture["user_id"]),
        subject_patient_id=fixture["patient_id"],
        resource_type="visit",
        resource_id=str(fixture["visit_id"]),
        action="view",
    )
    db.commit()
    return fixture


def restrict(db, guard, fixture, key):
    from app.db.capability_namespace import capability_schema_name
    from provision_capability_namespace import reconcile_namespace_roles
    from psycopg import sql

    role = guard.REGISTRAR_ROLE
    grantee = sql.Identifier(role)
    visit, patient, doctor, user = (
        sql.Literal(fixture[k + "_id"]) for k in ("visit", "patient", "doctor", "user")
    )
    identity = sql.SQL(
        "id={} AND patient_id={} AND doctor_id={} AND status='pending_confirmation' "
        "AND confirmation_channel='pwa'"
    ).format(visit, patient, doctor)
    hidden = sql.SQL("false")
    reads = {
        "patients": sql.SQL("id={} AND address='SYNTHETIC-STAGING-CHECK'").format(
            patient
        ),
        "doctors": sql.SQL("id={} AND user_id={}").format(doctor, user),
        "users": sql.SQL("id={} AND starts_with(full_name,'SYNTHETIC')").format(user),
        "visit_services": sql.SQL("visit_id={}").format(visit),
        "patient_access_audit_logs": sql.SQL(
            "subject_patient_id={} AND actor_staff_user_id={} AND resource_type='visit' "
            "AND resource_id={} AND action='view' AND outcome='success'"
        ).format(patient, user, sql.Literal(str(fixture["visit_id"]))),
        "telegram_users": hidden,
        "telegram_configs": hidden,
        "clinic_settings": hidden,
        "patient_onboarding_requests": hidden,
        "visits": identity,
    }
    conn = db.connection()
    driver = conn.connection.driver_connection
    with driver.cursor() as cur:
        cur.execute(
            sql.SQL("CREATE ROLE {} LOGIN NOSUPERUSER NOBYPASSRLS").format(grantee)
        )
        # The financial contract admits one caller for the three quote guards.
        cur.execute(
            sql.SQL(
                "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA {} FROM stage5_setup"
            ).format(sql.Identifier(capability_schema_name("public")))
        )
        reconcile_namespace_roles(
            conn,
            "public",
            expected_owner="pg_database_owner",
            backend_roles=(role,),
            capability_owner_roles=(OWNER,),
        )
        cur.execute("ALTER ROLE stage5_setup NOLOGIN")
        guard.narrow_registrar(cur)
        for table, predicate in reads.items():
            target = sql.Identifier("public", table)
            cur.execute(sql.SQL("GRANT SELECT ON {} TO {}").format(target, grantee))
            for kind in ("RESTRICTIVE", "PERMISSIVE"):
                cur.execute(
                    sql.SQL(
                        "CREATE POLICY {} ON {} AS {} FOR SELECT TO {} USING ({})"
                    ).format(
                        sql.Identifier("mock_read_" + kind),
                        target,
                        sql.SQL(kind),
                        grantee,
                        predicate,
                    )
                )
        columns = sql.SQL(",").join(map(sql.Identifier, sorted(guard.LEASE_COLUMNS)))
        cur.execute(
            sql.SQL("GRANT UPDATE ({}) ON public.visits TO {}").format(columns, grantee)
        )
        for kind in ("RESTRICTIVE", "PERMISSIVE"):
            cur.execute(
                sql.SQL(
                    "CREATE POLICY {} ON public.visits AS {} FOR UPDATE TO {} "
                    "USING ({}) WITH CHECK ({})"
                ).format(
                    sql.Identifier("mock_write_" + kind),
                    sql.SQL(kind),
                    grantee,
                    identity,
                    identity,
                )
            )
        verifier = driver.pgconn.encrypt_password(
            key.encode(), role.encode(), b"scram-sha-256"
        )
        cur.execute(
            sql.SQL("ALTER ROLE {} PASSWORD {}").format(
                grantee, sql.Literal(verifier.decode())
            )
        )
    db.commit()


def prepare(engine, guard):
    from alembic import command
    from alembic.config import Config
    from app.models.clinic import Doctor
    from app.models.patient import Patient
    from app.scripts.dev_seed import _upsert_visit, seed_departments_and_services
    from app.tasks import enqueue_reminder
    from sqlalchemy import text
    from sqlalchemy.orm import Session

    with engine.connect() as conn:
        require(
            conn.execute(
                text("SELECT current_database(),current_user,session_user")
            ).one()
            == (guard.DB,) * 3
        )
        require(
            conn.scalar(
                text(
                    "SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)"
                )
            )
        )
    command.upgrade(Config("alembic.ini"), "head")
    provision(engine, guard)
    with Session(engine) as db:
        target = seed(db)
        control = seed(db)
        _, services = seed_departments_and_services(db)
        _upsert_visit(
            db,
            marker="control",
            patient=db.get(Patient, control["patient_id"]),
            doctor=db.get(Doctor, control["doctor_id"]),
            department_key="cardio",
            service=services["K01"],
            status="pending_confirmation",
            visit_time="10:00",
        )
        db.commit()
        require(db.scalar(text("SELECT count(*) FROM visits")) == 3)
        require(db.scalar(text("SELECT count(*) FROM visit_services")) > 0)
        require(db.scalar(text("SELECT count(*) FROM patient_access_audit_logs")) >= 2)
        restrict(db, guard, target, read_key())
        require(
            asyncio.run(
                enqueue_reminder(
                    visit_id=target["visit_id"],
                    channel="pwa",
                    schedule_version=target["schedule_version"],
                )
            )
        )


async def process(engine, guard):
    from app.models.visit import Visit
    from app.services.sms_providers import MockSMSProvider, get_sms_manager
    from app.tasks.scheduler import build_reminder_schedule_version
    from app.tasks.worker import WorkerSettings, send_visit_reminder
    from arq import Worker, create_pool
    from arq.jobs import Job
    from sqlalchemy import text
    from sqlalchemy.orm import Session

    with Session(engine) as db:
        guard.check_worker(db, guard.REGISTRAR_ROLE)
        require(
            db.scalar(
                text("""
            SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
              AND NOT has_any_column_privilege('public.encounters','SELECT,UPDATE')
              AND (SELECT count(*) FROM patients)=1
              AND (SELECT count(*) FROM doctors)=1
              AND (SELECT count(*) FROM users)=1
              AND (SELECT count(*) FROM patient_access_audit_logs)=1
              AND NOT EXISTS (SELECT FROM visit_services)
              AND NOT EXISTS (SELECT FROM telegram_users)
            FROM pg_roles WHERE rolname=current_user
        """)
            )
        )
        visit = db.query(Visit).one()
        require(visit.reminder_sent_at is None and visit.reminder_claimed_at is None)
        guard.check_quote(db, visit)
        require(
            db.execute(
                text("UPDATE visits SET reminder_sent_at=now() WHERE id<>:target"),
                {"target": visit.id},
            ).rowcount
            == 0
        )
        version = build_reminder_schedule_version(visit)
        job_id = f"reminder:visit:{visit.id}:{version}:pwa"
        expected = {"visit_id": visit.id, "channel": "pwa", "schedule_version": version}

    provider = mock_only(get_sms_manager(), MockSMSProvider)
    queue = WorkerSettings.queue_name
    redis = await create_pool(WorkerSettings.redis_settings)
    try:
        require(
            await redis.zrange(queue, 0, -1) == [job_id.encode()]
            and not await redis.all_job_results()
        )
        job = await Job(job_id, redis, _queue_name=queue).info()
        require(
            job
            and job.function == send_visit_reminder.__name__
            and not job.args
            and job.kwargs == expected
        )
        worker = Worker(
            [send_visit_reminder],
            queue_name=queue,
            redis_settings=WorkerSettings.redis_settings,
            burst=True,
            max_burst_jobs=1,
            max_jobs=1,
            max_tries=1,
            job_timeout=30,
            retry_jobs=False,
            handle_signals=False,
        )
        try:
            # Count the actual built-in provider call, never synthesize its response.
            with patch.object(provider, "send_sms", wraps=provider.send_sms) as sent:
                require(await asyncio.wait_for(worker.run_check(), 45) == 1)
                require(sent.await_count == 1)
        finally:
            await worker.close()
        (result,) = await redis.all_job_results()
        require(
            result.success
            and result.job_try == 1
            and result.job_id == job_id
            and result.kwargs == expected
            and not await redis.zcard(queue)
        )
    finally:
        await redis.aclose()


def run(phase):
    isolated(phase, set(os.listdir("/sys/class/net")), os.environ)
    require(Path("/.dockerenv").exists() and Path.cwd() == ROOT / "backend")
    sys.path[:0] = [str(ROOT / path) for path in ("backend", "scripts", "ops/scripts")]
    import staging_lab_arq_worker as guard

    login = guard.REGISTRAR_ROLE if phase == "worker" else guard.DB
    url = f"postgresql+psycopg://{login}:{read_key()}@127.0.0.1:5432/{guard.DB}"
    os.environ.clear()
    os.environ.update(
        ENV="staging",
        SECRET_KEY=secrets.token_hex(48),
        DATABASE_URL=url,
        ARQ_REDIS_URL=REDIS,
        FRONTEND_URL="http://127.0.0.1:18080",
        TIMEZONE="Asia/Tashkent",
        SMS_DEFAULT_PROVIDER="mock",
    )
    if phase == "worker":
        os.environ.update(
            TRUSTED_DB_RUNTIME_ROLE=login,
            TRUSTED_DB_SCHEMA="public",
            TRUSTED_DB_SCHEMA_OWNER="pg_database_owner",
        )
    from app.core.config import settings
    from app.db import base  # noqa: F401 - register models
    from app.synthetic_seed import _check_db_safety
    from sqlalchemy import create_engine, text

    require(
        str(settings.DATABASE_URL) == url
        and settings.ARQ_REDIS_URL == REDIS
        and settings.ENV == "staging"
        and not settings.TELEGRAM_BOT_TOKEN
    )
    _check_db_safety(url)
    engine = create_engine(url)
    try:
        if phase == "prepare":
            prepare(engine, guard)
        elif phase == "worker":
            asyncio.run(process(engine, guard))
        else:
            with engine.connect() as conn:
                require(
                    conn.scalar(
                        text("""
                    SELECT count(*)=3 AND count(reminder_sent_at)=1
                      AND count(reminder_claimed_at)=0
                      AND bool_and(reminder_sent_at IS NULL OR confirmation_channel='pwa')
                    FROM public.visits
                """)
                    )
                )
    finally:
        engine.dispose()


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        with (
            open(os.devnull, "w") as sink,
            redirect_stdout(sink),
            redirect_stderr(sink),
        ):
            run(sys.argv[1])
    except Exception as exc:  # noqa: BLE001 - sanitize the CLI boundary, then fail
        # No DSNs, SQL, provider text or fixture details in CI output.
        import traceback

        lines = [
            str(f.lineno)
            for f in traceback.extract_tb(exc.__traceback__)
            if f.filename == __file__
        ]
        sys.exit(
            f"Check 5 failed ({type(exc).__name__}, helper lines {','.join(lines)})"
        )

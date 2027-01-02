"""One-shot bootstrap for the disposable registrar payment check only."""

import os
import re
import subprocess
import sys
from datetime import datetime
from zoneinfo import ZoneInfo

import provision_all_free_backend_role as free
import provision_encounter_benefit_role as benefits
import provision_encounter_financial_role as finance
import provision_reconciliation_fence_role as reconciliation
from sqlalchemy import create_engine, make_url, text
from sqlalchemy.orm import Session

API = "r6_api"
CAP = "r6_finance"
OWNER = "r6_seed"
DATABASE = "clinic_r6_staging"
HEAD = "0184_diagnostic_visit_idx"
ACTOR = "synthetic-r6@example.com"
FLAGS = "NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def target(env):
    url = make_url(env["DATABASE_URL"])
    require(
        env.get("ENV") == "staging"
        and re.fullmatch(r"r6-[a-z0-9-]+", env.get("R6_PROJECT", ""))
        and (url.drivername, url.host, url.port, url.database, url.username)
        == ("postgresql+psycopg", "postgres", 5432, DATABASE, OWNER)
        and not url.query,
        "Expected the isolated R6 Compose cluster",
    )
    keys = (url.password, env["R6_SQL_PASSWORD"], env["R6_LOGIN_PASSWORD"])
    require(
        len(set(keys)) == 3
        and all(re.fullmatch("[0-9a-f]{64}", k or "") for k in keys),
        "Expected three independent temporary credentials",
    )
    return url


def check_identity(db):
    require(
        db.exec_driver_sql(
            "SELECT current_database(),current_user,session_user,"
            "pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='public'"
        ).one()
        == (DATABASE, OWNER, OWNER, "pg_database_owner")
        and int(db.exec_driver_sql("SHOW server_version_num").scalar_one()) // 10000 == 17
        and not db.scalar(
            text("SELECT EXISTS (SELECT FROM pg_roles WHERE rolname IN (:a,:b))"),
            {"a": API, "b": CAP},
        ),
        "Expected a fresh R6 cluster",
    )


def seed(db, password):
    from app.core.security import get_password_hash
    from app.models.clinic import Branch, ClinicSettings
    from app.models.patient import Patient
    from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit
    from app.models.service import Service
    from app.models.user import User
    from app.models.visit import Visit, VisitService

    # The first-run guard accepts a named clinic with a branch. Keep the
    # registrar as the only user and let the API evaluate the normal guard.
    db.add(ClinicSettings(key="clinic_name", value="SYNTHETIC-R6", category="clinic"))
    db.add(Branch(name="SYNTHETIC-R6", code="SYNTHETIC-R6"))
    day = datetime.now(ZoneInfo("Asia/Tashkent")).date()
    db.add(
        User(
            username=ACTOR,
            email=ACTOR,
            full_name="SYNTHETIC-R6",
            hashed_password=get_password_hash(password),
            role="Registrar",
            is_active=True,
            is_superuser=False,
        )
    )
    service = Service(
        code="SYNTHETIC-R6",
        name="SYNTHETIC-R6",
        price=150000,
        department_key="cardiology",
        currency="UZS",
        active=True,
    )
    db.add(service)
    for suffix in ("A", "B"):
        patient = Patient(
            first_name="SYNTHETIC",
            last_name=f"SYNTHETIC-R6-{suffix}",
            doc_number=f"SYNTHETIC-R6-{suffix}",
        )
        db.add(patient)
        db.flush()
        visit = Visit(
            patient_id=patient.id,
            status="open",
            visit_date=day,
            department="cardiology",
            discount_mode="none",
            confirmation_context_epoch=1,
        )
        invoice = PaymentInvoice(
            patient_id=patient.id, total_amount=150000, currency="UZS"
        )
        db.add_all([visit, invoice])
        db.flush()
        db.add(
            VisitService(
                visit_id=visit.id,
                service_id=service.id,
                name=service.name,
                qty=1,
                price=150000,
                currency="UZS",
            )
        )
        db.add(
            PaymentInvoiceVisit(
                invoice_id=invoice.id, visit_id=visit.id, visit_amount=150000
            )
        )


def restrict(db):
    # The canonical provisioners support other financial commands too. Remove
    # their write grants before this login can authenticate.
    sql = db.exec_driver_sql
    for table in free.TABLES:
        sql(f"REVOKE SELECT, INSERT ON public.{table} FROM {API}")
        seq = db.scalar(
            text("SELECT pg_get_serial_sequence(:t,'id')"), {"t": "public." + table}
        )
        sql(f"REVOKE USAGE ON SEQUENCE {seq} FROM {API}")
    sql(f"REVOKE UPDATE (status) ON public.payments FROM {API}")
    sql(f"REVOKE UPDATE (total_amount) ON public.payment_invoices FROM {API}")
    sql(f"REVOKE UPDATE (visit_amount) ON public.payment_invoice_visits FROM {API}")

    actor = (
        f"username='{ACTOR}' AND role='Registrar' AND is_active AND NOT is_superuser"
    )
    session = f"user_id IN (SELECT id FROM public.users WHERE {actor})"
    subject = "doc_number IN ('SYNTHETIC-R6-A','SYNTHETIC-R6-B')"
    patient = "patient_id IN (SELECT id FROM public.patients)"
    visits = "visit_id IN (SELECT id FROM public.visits)"
    # The ledger requires complete reads across all financial links. Isolate
    # the entire database, never filter receipts from the balance calculation.
    reads = dict.fromkeys(
        [
            "token_blacklist",
            "login_attempts",
            "roles",
            "user_roles",
            "role_permissions",
            "permissions",
            "user_permission_overrides",
            "departments",
            "department_services",
            "doctors",
            "schedules",
            "services",
            "service_categories",
            "clinic_settings",
            "settings",
            "department_queue_settings",
            "department_registration_settings",
            "queue_profiles",
            "queue_resources",
            "daily_queues",
            "queue_entries",
            "appointments",
            "lab_report_instances",
        ],
        "true",
    )
    reads.update(
        dict.fromkeys(
            [
                "user_sessions",
                "refresh_tokens",
                "user_profiles",
                "user_preferences",
                "user_notification_settings",
                "two_factor_auth",
            ],
            session,
        )
    )
    # The registrar shell reads its own unread counts on every sign-in.
    recipient = "recipient_id IN (SELECT id FROM public.users)"
    reads.update(
        users=actor,
        patients=subject,
        messages=recipient,
        notification_deliveries=recipient,
        notification_events="id IN (SELECT event_id FROM public.notification_deliveries)",
    )
    for table, predicate in reads.items():
        sql(f"GRANT SELECT ON public.{table} TO {API}")
        sql(
            f"CREATE POLICY r6_read ON public.{table} FOR SELECT TO {API} USING ({predicate})"
        )
    sql(f"GRANT SELECT (id) ON public.branches TO {API}")
    sql(
        f"CREATE POLICY r6_read ON public.branches FOR SELECT TO {API} USING (code='SYNTHETIC-R6')"
    )
    sql(f"GRANT SELECT ON public.payments TO {API}")
    sql(f"GRANT SELECT (created_at) ON public.payment_visits TO {API}")
    # ORM INSERT ... RETURNING requires read access to the returned columns.
    for table, columns, predicate in (
        ("user_activities", "id,created_at", session),
        (
            "audit_logs",
            "id,created_at",
            "actor_user_id IN (SELECT id FROM public.users)",
        ),
        (
            "patient_access_audit_logs",
            "id,timestamp",
            "subject_patient_id IN (SELECT id FROM public.patients)",
        ),
    ):
        sql(f"GRANT SELECT ({columns}) ON public.{table} TO {API}")
        sql(
            f"CREATE POLICY r6_read ON public.{table} FOR SELECT TO {API} USING ({predicate})"
        )
    inserts = {
        "login_attempts": "true",
        "refresh_tokens": session,
        "user_activities": session,
        "audit_logs": "true",
        "patient_access_audit_logs": "subject_patient_id IN (SELECT id FROM public.patients)",
        "payments": f"{visits} AND amount>0 AND amount<=150000 AND currency='UZS' "
        "AND status='paid' AND method='cash' AND provider IS NULL "
        "AND refunded_amount IS NULL AND provider_payment_id IS NULL",
    }
    for table, predicate in inserts.items():
        sql(f"GRANT INSERT ON public.{table} TO {API}")
        sql(
            f"CREATE POLICY r6_append ON public.{table} FOR INSERT TO {API} WITH CHECK ({predicate})"
        )
        seq = db.scalar(
            text("SELECT pg_get_serial_sequence(:t,'id')"), {"t": "public." + table}
        )
        if seq:
            sql(f"GRANT USAGE ON SEQUENCE {seq} TO {API}")
    for table, columns, scope, check in (
        ("visits", "id", patient, "false"),
        ("users", "auth_epoch,updated_at", actor, actor),
        ("user_sessions", "revoked", session, session),
        ("refresh_tokens", "revoked,revoked_at", session, session),
    ):
        sql(f"GRANT UPDATE ({columns}) ON public.{table} TO {API}")
        sql(
            f"CREATE POLICY r6_change ON public.{table} FOR UPDATE TO {API} "
            f"USING ({scope}) WITH CHECK ({check})"
        )
    sql(
        f"GRANT UPDATE (status,payment_method,paid_at,updated_at) ON public.payment_invoices TO {API}"
    )
    sql(
        f"CREATE POLICY r6_invoice ON public.payment_invoices AS RESTRICTIVE FOR UPDATE TO {API} "
        f"USING ({patient}) WITH CHECK ({patient})"
    )


def verify_runtime(url):
    """Fail the one-shot service before starting the API on an unsafe ACL."""
    runtime = create_engine(url, hide_parameters=True)
    try:
        with runtime.connect() as db:
            require(
                db.exec_driver_sql("""
                SELECT current_user='r6_api' AND session_user=current_user
                    AND current_database()='clinic_r6_staging'
                    AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
                    AND NOT pg_has_role(current_user, 'r6_finance', 'MEMBER')
                    AND NOT pg_has_role(current_user, 'r6_seed', 'MEMBER')
                    AND NOT has_schema_privilege('public','CREATE')
                    AND has_table_privilege('public.users','SELECT')
                    AND has_table_privilege('public.token_blacklist','SELECT')
                    AND has_table_privilege('public.patients','SELECT')
                    AND has_table_privilege('public.visits','SELECT')
                    AND NOT has_any_column_privilege('public.visits','INSERT')
                    AND NOT has_any_column_privilege('public.payment_invoices','INSERT')
                    AND NOT has_any_column_privilege('public.payment_invoice_visits','INSERT')
                    AND has_table_privilege('public.payments','INSERT')
                    AND NOT has_any_column_privilege('public.payments','UPDATE')
                    AND NOT has_table_privilege('public.payments','DELETE,TRUNCATE,TRIGGER')
                    AND NOT has_column_privilege('public.payment_invoices','total_amount','UPDATE')
                    AND NOT has_column_privilege('public.payment_invoice_visits','visit_amount','UPDATE')
                    AND NOT has_column_privilege('public.users','role','UPDATE')
                    AND NOT has_table_privilege('public.all_free_requests','SELECT,INSERT')
                    AND row_security_active('public.payments')
                    AND NOT has_any_column_privilege('public.branches','INSERT,UPDATE')
                    AND NOT has_table_privilege('public.branches','DELETE')
                    AND (SELECT count(id) FROM public.branches)=1
                    AND row_security_active('public.messages')
                    AND row_security_active('public.notification_deliveries')
                    AND row_security_active('public.notification_events')
                    AND NOT has_table_privilege('public.messages','INSERT,UPDATE,DELETE')
                    AND NOT has_table_privilege('public.notification_deliveries','INSERT,UPDATE,DELETE')
                    AND NOT has_table_privilege('public.notification_events','INSERT,UPDATE,DELETE')
                    AND (SELECT count(*) FROM public.visits)=2
                    AND (SELECT count(*) FROM public.patients)=2
                    AND NOT EXISTS (SELECT FROM public.payments)
                FROM pg_roles WHERE rolname=current_user
            """).scalar(),
                "Unexpected R6 privileges or fixture",
            )
            # A readable row can be invisible to a row lock under RLS.
            # Verify both existing visit/invoice pairs, without creating a cart.
            visits = db.exec_driver_sql(
                "SELECT id FROM public.visits ORDER BY id FOR UPDATE"
            ).scalars().all()
            invoices = db.exec_driver_sql(
                "SELECT id FROM public.payment_invoices ORDER BY id FOR UPDATE"
            ).scalars().all()
            links = db.exec_driver_sql(
                "SELECT visit_id, invoice_id FROM public.payment_invoice_visits"
            ).all()
            require(
                len(links) == len(visits) == len(invoices) == 2
                and sorted(row.visit_id for row in links) == visits
                and sorted(row.invoice_id for row in links) == invoices,
                "R6 visit or invoice is not lockable",
            )
            from app.services.setup_service import SetupService

            with Session(db) as session:
                require(SetupService(session).is_initialized(), "R6 setup incomplete")
    finally:
        runtime.dispose()


def install(engine, password, login):
    with engine.begin() as db:
        check_identity(db)
        require(
            db.exec_driver_sql("SELECT version_num FROM public.alembic_version").all()
            == [(HEAD,)],
            "Unexpected migration state",
        )
        for table in (
            "users",
            "patients",
            "visits",
            "payments",
            "payment_invoices",
            "appointments",
            "branches",
        ):
            require(
                not db.exec_driver_sql(
                    f"SELECT EXISTS (SELECT FROM public.{table})"
                ).scalar(),
                "Expected empty staging data",
            )
        db.exec_driver_sql(f"CREATE ROLE {API} LOGIN {FLAGS} PASSWORD NULL")
        db.exec_driver_sql(f"CREATE ROLE {CAP} NOLOGIN {FLAGS}")
        with Session(db) as session:
            seed(session, login)
            session.commit()
    options = {
        "schema": "public",
        "backend_role": API,
        "capability_role": CAP,
        "expected_owner": "pg_database_owner",
    }
    free.provision(engine, "public", API, expected_owner="pg_database_owner")
    finance.provision(engine, **options)
    benefits.provision(engine, **options, enable_registrar_decisions=False)
    # The baseline creates the events table as the migrator. The fence
    # requires the same trusted schema owner as the mutex and Click receipts.
    with engine.begin() as db:
        require(
            db.exec_driver_sql("""
            SELECT relowner=current_user::regrole AND relrowsecurity
              AND NOT EXISTS (SELECT FROM public.provider_reconciliation_events)
            FROM pg_class WHERE oid='public.provider_reconciliation_events'::regclass
        """).scalar(),
            "Unexpected reconciliation owner or data",
        )
        db.exec_driver_sql(
            "ALTER TABLE public.provider_reconciliation_events OWNER TO pg_database_owner"
        )
    reconciliation.provision(engine, **options)
    with engine.begin() as db:
        restrict(db)
        raw = db.connection.driver_connection
        verifier = raw.pgconn.encrypt_password(
            password.encode(), API.encode(), b"scram-sha-256"
        )
        from psycopg import sql

        raw.execute(
            sql.SQL("ALTER ROLE r6_api PASSWORD {}").format(
                sql.Literal(verifier.decode())
            )
        )
    verify_runtime(engine.url.set(username=API, password=password))


def main():
    url = target(os.environ)
    engine = create_engine(url, hide_parameters=True)
    try:
        with engine.connect() as db:
            check_identity(db)
            require(
                not db.exec_driver_sql(
                    "SELECT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace "
                    "AND relkind IN ('r','p','v','m','f','S'))"
                ).scalar(),
                "Expected a blank disposable database",
            )
        subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], check=True)
        install(engine, os.environ["R6_SQL_PASSWORD"], os.environ["R6_LOGIN_PASSWORD"])
    finally:
        engine.dispose()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - never print driver errors with credentials
        raise SystemExit(
            f"R6 setup failed ({type(exc).__name__}). Discard the project."
        ) from None

"""Rehearse the reviewed 0177 snapshot on a disposable 17.12 clone only.

No connection factory, production switch, commit, or automatic startup. See
docs/runbooks/KM17_PROFILE_REHEARSAL.md for the separate release blockers.
"""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from pathlib import Path

from alembic.config import Config
from alembic.runtime.environment import EnvironmentContext
from alembic.script import ScriptDirectory
from app.db.capability_namespace import capability_schema_name
from app.db.financial_capability_contract import financial_contract_is_valid
from app.db.windows_roles import verify_recovery_migration_revision
from sqlalchemy.engine import Connection

from scripts import provision_all_free_backend_role as requests
from scripts import provision_km17_guard_policies as guards

BASE = "0177_morning_qr_closed_at"
CHAIN = (
    "0178_visit_start_patient",
    "0179_registrar_cart_total",
    "0180_free_visit_guard",
    "0181_cart_rls_visibility",
)
CAP = capability_schema_name("public")
HERE = Path(__file__).resolve().parent
# A different archive layout needs review, never automatic re-baselining.
CATALOG = "667a80ae81960adb24ad511bfad5dfeb117390525b2759d537953c2bc63c44ac"
FINANCE = ("payments", "payment_invoices", "payment_invoice_visits", "payment_client_requests")


def _require(condition, message):
    if not condition:
        raise RuntimeError(message)


def _catalog(db):
    """Fingerprint the reviewed archive layout. No role passwords or row contents."""
    queries = (
        "SELECT nspname,nspowner::regrole,nspacl FROM pg_namespace WHERE nspname='public' OR nspname LIKE 'clinic_internal_%%'",
        """SELECT c.oid::regclass,c.relkind,c.relowner::regrole,c.relacl,c.relrowsecurity,c.relforcerowsecurity
             FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE (nspname='public' OR nspname LIKE 'clinic_internal_%%') AND relkind IN ('r','S','p','f','v','m')""",
        """SELECT c.oid::regclass,a.attname,a.attacl FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
             JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE (nspname='public' OR nspname LIKE 'clinic_internal_%%') AND NOT a.attisdropped AND a.attacl IS NOT NULL""",
        "SELECT schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies",
        """SELECT p.oid::regprocedure,p.proowner::regrole,p.proacl,pg_get_functiondef(p.oid)
             FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE (nspname='public' OR nspname LIKE 'clinic_internal_%%') AND p.prokind='f'""",
        "SELECT tgenabled, pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal",
    )
    parts = [sorted(json.dumps(list(map(str, row))) for row in db.exec_driver_sql(query))
             for query in queries]
    return hashlib.sha256(json.dumps(parts).encode("utf8")).hexdigest()


def _check_target(db, system_id, data_dir):
    q = db.exec_driver_sql
    _require(
        q("""SELECT current_database()='clinic_test_cart' AND session_user='synthetic_admin'
                AND current_user=session_user AND inet_server_port()>40000
                AND current_setting('is_superuser')='on'
                AND current_setting('listen_addresses')='127.0.0.1'
                AND NOT EXISTS (SELECT FROM pg_prepared_xacts WHERE database=current_database())
                AND inet_server_addr()='127.0.0.1'::inet AND inet_client_addr()='127.0.0.1'::inet
                AND current_setting('cluster_name')='kosmed_recovery_1712'
                AND current_setting('server_version_num')='170012' AND NOT pg_is_in_recovery()
                AND current_setting('row_security')='on' AND current_setting('session_replication_role')='origin'
                AND datdba='km17_owner'::regrole AND NOT EXISTS (
                    SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid())
                FROM pg_database WHERE datname=current_database()""").scalar_one() is True,
        "Expected an exclusive disposable km17 restore",
    )
    _require(
        q("SELECT system_identifier::text FROM pg_control_system()").scalar_one() == system_id
        and data_dir.is_absolute() and data_dir.resolve(strict=True) == data_dir
        and Path(q("SHOW data_directory").scalar_one()).resolve(strict=True) == data_dir
        and data_dir.name == "data" and data_dir.is_relative_to(HERE.parent / ".scratch"),
        "Wrong restore identity or directory",
    )
    _lock_baseline(db)


def _lock_baseline(db):
    """Shared catalog/empty-data boundary after a verified target check."""
    q = db.exec_driver_sql
    _require(
        q("""SELECT NOT (o.rolcanlogin OR o.rolsuper OR o.rolbypassrls OR o.rolcreatedb
                         OR o.rolcreaterole OR o.rolreplication)
                 AND a.rolcanlogin AND NOT (a.rolinherit OR a.rolsuper OR a.rolbypassrls
                         OR a.rolcreatedb OR a.rolcreaterole OR a.rolreplication)
                 AND NOT EXISTS (SELECT FROM pg_roles r WHERE
                    (r.oid<>a.oid AND pg_has_role(a.oid,r.oid,'MEMBER'))
                    OR (r.oid<>o.oid AND r.rolname<>'pg_database_owner' AND pg_has_role(o.oid,r.oid,'MEMBER'))
                    OR (NOT r.rolsuper AND ((r.oid<>a.oid AND pg_has_role(r.oid,a.oid,'MEMBER'))
                        OR (r.oid<>o.oid AND pg_has_role(r.oid,o.oid,'MEMBER')))))
                 AND NOT has_database_privilege(a.oid,current_database(),'CREATE')
                 AND NOT EXISTS (SELECT FROM pg_namespace WHERE has_schema_privilege(a.oid,oid,'CREATE'))
                FROM pg_roles o,pg_roles a WHERE o.rolname='km17_owner' AND a.rolname='km17_app'""").scalar_one() is True,
        "Unexpected role boundary",
    )
    q("""LOCK TABLE public.alembic_version, public.appointments, public.patients, public.visits,
          public.encounters, public.users, public.services, public.invoices, public.payment_invoices,
          public.payment_invoice_visits, public.payments, public.payment_visits,
          public.payment_client_requests, public.all_free_requests, public.all_free_request_events,
          public.all_free_request_lines IN ACCESS EXCLUSIVE MODE NOWAIT""")
    _require(q("SELECT version_num FROM public.alembic_version").all() == [(BASE,)], "Expected 0177")
    _require(_catalog(db) == CATALOG, "Unexpected restored catalog")
    _require(
        q("""SELECT (SELECT count(*) FROM public.services)=66 AND (SELECT count(*) FROM public.users)=11
            AND NOT EXISTS (SELECT FROM public.patients) AND NOT EXISTS (SELECT FROM public.visits)
            AND NOT EXISTS (SELECT FROM public.appointments) AND NOT EXISTS (SELECT FROM public.encounters)
            AND NOT EXISTS (SELECT FROM public.invoices) AND NOT EXISTS (SELECT FROM public.payments)
            AND NOT EXISTS (SELECT FROM public.payment_invoices) AND NOT EXISTS (SELECT FROM public.all_free_requests)
            AND NOT EXISTS (SELECT FROM public.all_free_request_lines) AND NOT EXISTS (SELECT FROM public.all_free_request_events)
            AND NOT EXISTS (SELECT FROM public.payment_invoice_visits) AND NOT EXISTS (SELECT FROM public.payment_visits)
            AND NOT EXISTS (SELECT FROM public.payment_client_requests)""").scalar_one() is True,
        "Expected empty synthetic clinical and financial fixture",
    )


def _upgrade(db):
    cfg = Config()
    cfg.set_main_option("script_location", str(HERE.parent / "backend" / "alembic"))
    scripts = ScriptDirectory.from_config(cfg)
    _require(scripts.get_heads() == [CHAIN[-1]], "Unreviewed Alembic head")
    verify_recovery_migration_revision(db)

    def plan(current, _context):
        _require(tuple(current) == (BASE,), "Wrong migration starting point")
        steps = scripts._upgrade_revs(CHAIN[-1], current)
        _require(
            tuple(step.revision.revision for step in steps) == CHAIN
            and tuple(step.revision.down_revision for step in steps) == (BASE, *CHAIN[:-1]),
            "Unexpected migration chain",
        )
        return steps

    with EnvironmentContext(cfg, scripts, fn=plan, destination_rev=CHAIN[-1]) as ctx:
        ctx.configure(connection=db, version_table_schema="public", trusted_capability_owner_members=None)
        with ctx.begin_transaction():
            ctx.run_migrations()
    _require(
        db.exec_driver_sql("SELECT version_num FROM public.alembic_version").all() == [(CHAIN[-1],)],
        "Unexpected migrated revision",
    )


class _SingleTransaction:
    """Adapt the existing engine.begin() helper to one caller-owned connection."""

    def __init__(self, db):
        self._db = db
        self.dialect = db.dialect

    @contextmanager
    def begin(self):
        with self._db.begin_nested():
            yield self._db


def _financial_contract(db, owner):
    app_oid, owner_oid = db.exec_driver_sql(
        "SELECT 'km17_app'::regrole::oid, %s::regrole::oid", (owner,)
    ).one()
    _require(
        financial_contract_is_valid(
            db, schema="public", private=CAP, quoted_schema="public",
            backend_oid=app_oid, allowed_owner_oids=(owner_oid,),
        ),
        "Unexpected financial functions or trigger bindings",
    )


def _map_owners(db):
    # No blanket REASSIGN OWNED. ALTER TABLE includes owned sequences.
    q = db.exec_driver_sql
    for schema in ("public", CAP):
        q(f"ALTER SCHEMA {schema} OWNER TO km17_owner")
    for table in ("clinic_capability_namespace", "clinic_capability_role_profile"):
        q(f"ALTER TABLE {CAP}.{table} OWNER TO km17_owner")
    for table in requests.TABLES:
        q(f"ALTER TABLE public.{table} OWNER TO km17_owner")
        for policy in requests.TEMPLATES:
            q(f"ALTER POLICY {policy} ON public.{table} TO km17_owner")
    # The namespace validator requires a single NOLOGIN owner for *every*
    # private routine until a distinct capability role is formally provisioned.
    # Never discover ALTER targets from the database or change public functions.
    signatures = (
        "all_free_pending_exists(integer)",
        "approve_registrar_benefit(integer,integer,integer,bigint,text)",
        "click_review_mutex_lock()",
        "decide_all_free(integer,text,text,integer,bigint,integer,integer,integer,bigint,bigint,bigint)",
        "doctor_price_gen_doctors()",
        "doctor_price_gen_visit_services()",
        "doctor_price_gen_visits()",
        "encounter_benefit_quote(integer)",
        "financial_encounter_generation_fence()",
        "financial_lock_rows(text,integer[])",
        "financial_probe_group(integer)",
        "financial_visit_membership_fence()",
        "financial_visit_reference_fence()",
        "invalidate_patient_owner_confirmations()",
        "legacy_benefit_cents(double precision)",
        "lock_booking_patient(integer)",
        "lock_confirmation_patient(integer)",
        "reconciliation_mutex_lock()",
        "reconciliation_pending_guard()",
    )
    for signature in signatures:
        q(f"ALTER FUNCTION {CAP}.{signature} OWNER TO km17_owner")

    # Preserve 0176's trigger-only scope and false write checks. The old
    # recipient also occurs inside USING and WITH CHECK.
    fence = "CURRENT_USER='km17_owner' AND pg_catalog.pg_trigger_depth()>0"
    for table in ("visits", "encounters", "payment_invoices", "payment_invoice_visits"):
        # The invoice pair is validated and retargeted by guards.provision.
        predicate = f" USING ({fence})" if table in ("visits", "encounters") else ""
        q(f"ALTER POLICY financial_fence_read ON public.{table} TO km17_owner{predicate}")
    for table in ("visits", "payment_invoices"):
        q(f"ALTER POLICY financial_fence_lock ON public.{table} TO km17_owner "
          f"USING ({fence}) WITH CHECK (false)")
    q(f"ALTER POLICY financial_fence_generation ON public.encounters TO km17_owner "
      f"USING ({fence}) WITH CHECK ({fence})")


def missing_prerequisites(db: Connection) -> tuple[str, ...]:
    """Report definite gaps only. An empty result is not a release decision."""
    q = db.exec_driver_sql
    _require(
        q("""SELECT current_database()='clinic_test_cart' AND inet_server_port()>40000
            AND inet_server_addr()='127.0.0.1'::inet AND inet_client_addr()='127.0.0.1'::inet
            AND current_setting('cluster_name')='kosmed_recovery_1712'
            AND current_setting('server_version_num')='170012'
            AND current_setting('row_security')='on' AND current_user=session_user
            AND session_user IN ('km17_app','synthetic_admin')""").scalar_one() is True,
        "Expected disposable profile check",
    )
    return _missing(db)


def _missing(db):
    q = db.exec_driver_sql
    gaps = []
    for role in ("km17_migrator", "km17_reader"):
        if not q("SELECT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname=%s AND rolcanlogin)",
                 (role,)).scalar_one():
            gaps.append(f"{role}:LOGIN")
    for table, operation in (("payments", "INSERT"), ("payment_client_requests", "INSERT"),
                             ("payments", "UPDATE"), ("payment_invoices", "UPDATE")):
        relation = "public." + table
        acl, policy = q(
            """SELECT has_any_column_privilege('km17_app', %s, %s),
                   EXISTS (SELECT FROM pg_catalog.pg_policies
                       WHERE schemaname='public' AND tablename=%s AND cmd IN (%s,'ALL')
                       AND permissive='PERMISSIVE' AND ('km17_app'=ANY(roles) OR 'public'=ANY(roles)))""",
            (relation, operation, table, operation),
        ).one()
        if not acl:
            gaps.append(f"{table}:{operation}:ACL")
        if not policy:
            gaps.append(f"{table}:{operation}:RLS")
    return tuple(gaps)


def rehearse(db: Connection, *, system_id: str, data_dir: Path) -> tuple[str, ...]:
    """Use a fresh transaction. The caller immediately commits or rolls it back."""
    _require(
        db.in_transaction() and not db.connection.driver_connection.autocommit
        and db.dialect.name == "postgresql" and db.dialect.driver == "psycopg",
        "Explicit PostgreSQL transaction required",
    )
    q = db.exec_driver_sql
    with db.begin_nested():
        settings = ("search_path", "lock_timeout", "statement_timeout")
        saved = {key: q(f"SHOW {key}").scalar_one() for key in settings}
        q("SET LOCAL search_path=pg_catalog")
        q("SET LOCAL lock_timeout='2s'")
        q("SET LOCAL statement_timeout='45s'")
        _check_target(db, system_id, data_dir)
        _migrate_locked(db, guards.provision)
        gaps = missing_prerequisites(db)
        for key, value in saved.items():
            q("SELECT pg_catalog.set_config(%s,%s,true)", (key, value))
        return gaps


def _migrate_locked(db, guard_policies):
    """Internal body. The caller holds the verified 0177 locks and a savepoint."""
    q = db.exec_driver_sql
    _financial_contract(db, "pg_database_owner")
    _map_owners(db)
    _financial_contract(db, "km17_owner")
    q("SET LOCAL ROLE km17_owner")
    q("SET LOCAL search_path=public")
    _upgrade(db)
    q("SET LOCAL search_path=pg_catalog")
    q("SET LOCAL lock_timeout='2s'")
    requests.provision(_SingleTransaction(db), "public", "km17_app", expected_owner="km17_owner")
    for table in FINANCE:
        q(f"ALTER TABLE public.{table} FORCE ROW LEVEL SECURITY")
    raw = db.connection.driver_connection
    guard_policies(raw)
    for overlay in ("reads", "refunds"):
        raw.execute((HERE / f"provision_km17_cashier_{overlay}.psql").read_text(encoding="utf-8"))
    _financial_contract(db, "km17_owner")
    q("SET LOCAL ROLE NONE")

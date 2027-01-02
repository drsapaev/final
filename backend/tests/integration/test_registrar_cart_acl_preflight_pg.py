"""Catalogue preflight tests; real PG cases require a dedicated disposable database.

The catalogue checker itself never executes these behavioural SQL probes. The
optional fixture explicitly creates synthetic roles/rows in a separate local
test database. No production DSN fallback.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import os
import secrets
from pathlib import Path

import pytest


def _checker_path(test_file: Path) -> Path:
    # mutmut executes copies below backend/mutants/. A fixed parent index
    # would fail collection there. Find the same checkout's declared Ops
    # source, not a copied app module or an unrelated working directory.
    for root in test_file.resolve().parents:
        marker = root / ".github/workflows/mutation.yml"
        checker = root / "ops/scripts/check_registrar_cart_acl.py"
        if marker.is_file() and checker.is_file():
            return checker
    raise RuntimeError("registrar ACL checker source unavailable")


SPEC = importlib.util.spec_from_file_location(
    "registrar_acl_preflight", _checker_path(Path(__file__))
)
assert SPEC and SPEC.loader
CHECK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECK)

ROLE = "registrar_acl_demo"
DB = "registrar_acl_preflight_test"
CONTRACT = CHECK.load_contract()


def identity(**changes):
    return {
        "session_name": ROLE,
        "role_name": ROLE,
        "database_name": DB,
        "read_only": True,
        "snapshot": True,
        "server_version": 170012,
        "login": True,
        "superuser": False,
        "bypassrls": False,
        "createrole": False,
        "createdb": False,
        "replication": False,
        "database_owner_usage": False,
        "database_owner_set": False,
        "database_create": False,
        "database_connect": True,
        **changes,
    }


def membership(**changes):
    return {
        "name": "ordinary_member",
        "superuser": False,
        "bypassrls": False,
        "createrole": False,
        "createdb": False,
        "replication": False,
        "usable": False,
        "settable": False,
        "admin": False,
        **changes,
    }


def relation(**changes):
    return {
        "kind": "r",
        "rls": True,
        "force": True,
        "active": True,
        "owner_usage": False,
        "owner_set": False,
        "inherited": False,
        "privileges": [],
        "grant_options": [],
        "columns": {
            "id": {"privileges": ["SELECT"], "grant_options": []},
            "marker": {"privileges": ["UPDATE"], "grant_options": []},
        },
        "policies": [
            {
                "command": "r",
                "applicable": True,
                "permissive": True,
                "using_true": True,
            },
            {
                "command": "w",
                "applicable": True,
                "permissive": True,
                "using_true": False,
            },
        ],
        "sequences": {},
        "triggers": {},
        **changes,
    }


def snapshot(**changes):
    return {
        "identity": identity(),
        "memberships": [],
        "schemas": {},
        "relations": {"daily_queues": relation()},
        "functions": {},
        **changes,
    }


def evaluate(spec, snap):
    return CHECK.evaluate(spec, snap, CONTRACT, ROLE, DB)


def op(report, op_id):
    return next(x for x in report["operations"] if x["id"] == op_id)


LOCK = {"kind": "row_lock", "table": "daily_queues", "columns": ["id"]}


def test_finds_same_ops_source_from_mutmut_copy(tmp_path):
    source = tmp_path / "ops/scripts/check_registrar_cart_acl.py"
    marker = tmp_path / ".github/workflows/mutation.yml"
    test_file = tmp_path / "backend/mutants/tests/integration/test_preflight.py"
    for path in (source, marker, test_file):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    assert _checker_path(test_file) == source


@pytest.mark.parametrize(
    ("operation", "table", "column"),
    [
        ("Q01", "queue_entries", "patient_id"),
        ("Q01", "queue_entries", "telegram_id"),
        ("Q05", "queue_entries", "session_id"),
        ("Q05", "daily_queues", "day"),
    ],
)
def test_cart_reads_queue_rows_without_qr_join_sessions(operation, table, column):
    relations = {
        name: relation(
            privileges=["SELECT"],
            columns={field: {"privileges": ["SELECT"]} for field in fields.split()},
        )
        for name, fields in {
            "daily_queues": "id day",
            "queue_resources": "id",
            "queue_entries": "id queue_id patient_id phone patient_name telegram_id status session_id",
            "queue_entry_transfers": "id",
        }.items()
    }
    snap = snapshot(relations=relations)
    result = op(CHECK.assess(CONTRACT, snap, ROLE, DB), operation)
    assert result["metadata"] == result["behavior"] == CHECK.UNPROVEN
    assert all(check["status"] != CHECK.FAIL for check in result["checks"])

    relations[table]["privileges"] = []
    relations[table]["columns"][column]["privileges"] = []
    result = op(CHECK.assess(CONTRACT, snap, ROLE, DB), operation)
    assert result["metadata"] == CHECK.FAIL
    assert "COLUMN_ACL_MISSING" in {check["reason"] for check in result["checks"]}

    # A general table grant cannot make a missing required column available.
    relations[table]["privileges"] = ["SELECT"]
    del relations[table]["columns"][column]
    result = op(CHECK.assess(CONTRACT, snap, ROLE, DB), operation)
    assert result["metadata"] == CHECK.FAIL
    assert "REQUIRED_COLUMN_MISSING" in {check["reason"] for check in result["checks"]}


def test_case_01_identity_and_matrix():
    snap = snapshot()
    assert evaluate({"kind": "identity"}, snap)[0] == CHECK.PASS
    assert evaluate({"kind": "membership"}, snap)[0] == CHECK.PASS
    assert len(CONTRACT["operations"]) == 24 and len(CONTRACT["cases"]) == 22
    assert op(CHECK.assess(CONTRACT, snap, ROLE, DB), "I01")["metadata"] == CHECK.PASS


@pytest.mark.parametrize(
    "change",
    [
        {"name": "clinic_prod_migrator", "settable": True},
        {"name": "other_owner", "superuser": True, "settable": True},
        {"admin": True},
    ],
)
def test_case_02_indirect_set_role_or_admin(change):
    assert (
        evaluate({"kind": "membership"}, snapshot(memberships=[membership(**change)]))[
            0
        ]
        == CHECK.FAIL
    )


def test_case_03_public_or_owner_access():
    snap = snapshot(
        schemas={
            "public": {
                "usage": True,
                "create": True,
                "owner_usage": False,
                "owner_set": False,
            }
        }
    )
    assert evaluate({"kind": "schema", "schema": "public"}, snap)[0] == CHECK.FAIL
    private = CONTRACT["private_schema"]
    fn = {
        "execute": True,
        "schema_usage": True,
        "owner_usage": False,
        "owner_set": False,
        "public_execute": True,
    }
    assert (
        evaluate(
            {
                "kind": "function",
                "schema": "private",
                "name": "f",
                "arguments": ["integer"],
            },
            snapshot(functions={(private, "f", ("integer",)): fn}),
        )[0]
        == CHECK.FAIL
    )


def test_case_03_public_table_and_default_acl_are_observations_not_grant_policy():
    row = relation(public_privileges=["SELECT"])
    snap = snapshot(relations={"daily_queues": row}, default_acl=True)
    spec = {"kind": "public_acl", "table": "daily_queues"}
    assert evaluate(spec, snap)[0] == CHECK.UNPROVEN
    assert evaluate(dict(spec, authoritative=True), snap)[0] == CHECK.FAIL
    assert evaluate({"kind": "default_acl"}, snap)[0] == CHECK.UNPROVEN


def test_case_04_required_force_mismatch():
    spec = {"kind": "rls", "table": "daily_queues", "force": True}
    assert (
        evaluate(spec, snapshot(relations={"daily_queues": relation(force=False)}))[0]
        == CHECK.FAIL
    )


def test_case_05_unreviewed_force():
    assert (
        evaluate({"kind": "rls", "table": "daily_queues", "force": None}, snapshot())[0]
        == CHECK.UNPROVEN
    )


def test_case_06_select_only_is_not_lock_permission():
    rel = relation(columns={"id": {"privileges": ["SELECT"], "grant_options": []}})
    assert evaluate(LOCK, snapshot(relations={"daily_queues": rel})) == (
        CHECK.FAIL,
        "LOCK_UPDATE_ACL_MISSING",
    )


def test_case_07_missing_applicable_update_policy():
    rel = relation(policies=[{"command": "r", "applicable": True, "permissive": True}])
    assert evaluate(LOCK, snapshot(relations={"daily_queues": rel})) == (
        CHECK.FAIL,
        "LOCK_POLICY_MISSING",
    )


def test_case_08_policy_exists_but_lock_unproven():
    assert evaluate(dict(LOCK, kind="lock_acl"), snapshot())[0] == CHECK.PASS
    assert evaluate(dict(LOCK, kind="lock_policy"), snapshot())[0] == CHECK.PASS
    assert evaluate(LOCK, snapshot()) == (CHECK.UNPROVEN, "ROW_LOCK_BEHAVIOR_UNPROVEN")


def test_case_09_and_10_catalog_never_certifies_lock_behavior():
    report = CHECK.assess(CONTRACT, snapshot(), ROLE, DB)
    assert op(report, "Q04")["behavior"] == CHECK.UNPROVEN
    assert not report["release_ready"]


def test_case_11_excess_requires_reviewed_deny_and_competing_policy_is_not_proof():
    spec = {
        "kind": "excess",
        "table": "daily_queues",
        "privilege": "UPDATE",
        "columns": ["marker"],
    }
    assert evaluate(spec, snapshot()) == (
        CHECK.UNPROVEN,
        "POTENTIALLY_EXCESSIVE_COLUMN_ACL",
    )
    assert evaluate(dict(spec, authoritative=True), snapshot())[0] == CHECK.FAIL
    rel = relation(
        policies=relation()["policies"]
        + [{"command": "*", "applicable": True, "permissive": True, "using_true": True}]
    )
    assert (
        evaluate(LOCK, snapshot(relations={"daily_queues": rel}))[0] == CHECK.UNPROVEN
    )


def test_case_12_missing_insert_column_or_sequence():
    spec = {
        "kind": "columns",
        "table": "daily_queues",
        "privilege": "INSERT",
        "columns": ["id"],
    }
    assert evaluate(spec, snapshot())[0] == CHECK.FAIL
    s = {
        "usage": False,
        "update": False,
        "schema_usage": True,
        "owner_usage": False,
        "owner_set": False,
    }
    rel = relation(sequences={"id": [s]})
    assert (
        evaluate(
            {"kind": "sequence", "table": "daily_queues", "column": "id"},
            snapshot(relations={"daily_queues": rel}),
        )[0]
        == CHECK.FAIL
    )


@pytest.mark.parametrize(
    "row",
    [
        {
            "enabled": "D",
            "deferrable": True,
            "initially_deferred": True,
            "function_name": "guard",
            "schema_name": "public",
        },
        {
            "enabled": "O",
            "deferrable": False,
            "initially_deferred": False,
            "function_name": "guard",
            "schema_name": "public",
        },
        {
            "enabled": "O",
            "deferrable": True,
            "initially_deferred": True,
            "function_name": "other_guard",
            "schema_name": "public",
        },
    ],
)
def test_case_13_disabled_not_deferred_or_wrong_function(row):
    check = {
        "kind": "trigger",
        "table": "daily_queues",
        "name": "guard_trigger",
        "deferrable": True,
        "function_name": "guard",
        "function_schema": "public",
    }
    assert (
        evaluate(
            check,
            snapshot(
                relations={"daily_queues": relation(triggers={"guard_trigger": row})}
            ),
        )[0]
        == CHECK.FAIL
    )


def test_case_14_partial_visibility_not_proven_by_catalogue():
    report = CHECK.assess(CONTRACT, snapshot(), ROLE, DB)
    assert op(report, "Q05")["behavior"] == CHECK.UNPROVEN


def test_case_15_missing_financial_reader():
    spec = {
        "kind": "columns",
        "table": "payments",
        "privilege": "SELECT",
        "columns": ["id", "status"],
    }
    assert evaluate(spec, snapshot(relations={"payments": relation()}))[0] == CHECK.FAIL


def test_case_16_direct_financial_write_requires_approved_deny_rule():
    spec = {
        "kind": "excess",
        "table": "payment_invoices",
        "privilege": "UPDATE",
        "columns": ["status"],
    }
    rel = relation(columns={"status": {"privileges": ["UPDATE"], "grant_options": []}})
    snap = snapshot(relations={"payment_invoices": rel})
    assert evaluate(spec, snap)[0] == CHECK.UNPROVEN
    assert evaluate(dict(spec, authoritative=True), snap)[0] == CHECK.FAIL


def test_case_17_function_overload_and_schema_usage():
    private = CONTRACT["private_schema"]
    spec = {
        "kind": "function",
        "schema": "private",
        "name": "f",
        "arguments": ["integer"],
    }
    fn = {
        "execute": True,
        "schema_usage": False,
        "owner_usage": False,
        "owner_set": False,
        "public_execute": False,
    }
    assert (
        evaluate(spec, snapshot(functions={(private, "f", ("integer",)): fn}))[0]
        == CHECK.FAIL
    )
    assert (
        evaluate(
            spec,
            snapshot(
                functions={(private, "f", ("text",)): dict(fn, schema_usage=True)}
            ),
        )[0]
        == CHECK.FAIL
    )


def test_case_18_redis_and_workers_not_catalogue():
    report = CHECK.assess(CONTRACT, snapshot(), ROLE, DB)
    assert op(report, "R04")["metadata"] == CHECK.UNPROVEN
    assert op(report, "R04")["behavior"] == CHECK.UNPROVEN


def test_case_19_incomplete_contract_has_no_green_verdict():
    broken = copy.deepcopy(CONTRACT)
    broken["operations"].pop()
    with pytest.raises(ValueError):
        CHECK.validate_contract(broken)
    report = CHECK.assess(CONTRACT, {"identity": {}}, ROLE, DB)
    assert report["metadata"] == report["behavior"] == CHECK.UNPROVEN
    assert report["release_ready"] is False


def test_manifest_tracks_invoice_total_guard_without_approving_free_visit():
    assert CONTRACT["intended_alembic_head"] == "0184_diagnostic_visit_idx"
    cart = next(row for row in CONTRACT["operations"] if row["id"] == "C04")
    spec = next(
        check
        for check in cart["checks"]
        if check.get("name") == "trg_registrar_cart_total_verify"
    )
    assert spec == {
        "kind": "trigger",
        "table": "payment_invoices",
        "name": "trg_registrar_cart_total_verify",
        "deferrable": True,
        "function_name": "verify_registrar_cart_total",
        "function_schema": "public",
    }
    assert not cart["metadata_complete"]
    free = next(row for row in CONTRACT["operations"] if row["id"] == "C05")
    assert not free["metadata_complete"]
    assert free["checks"] == [
        {"kind": "unproven", "reason": "CONDITIONAL_FINANCE_CONTRACT_UNPROVEN"}
    ]
    report = CHECK.assess(CONTRACT, snapshot(), ROLE, DB)
    assert report["behavior"] == CHECK.UNPROVEN and not report["release_ready"]
    outdated = copy.deepcopy(CONTRACT)
    outdated["intended_alembic_head"] = "0178_visit_start_patient"
    with pytest.raises(ValueError):
        CHECK.validate_contract(outdated)


def test_proposed_manifest_cannot_mark_acl_as_authoritatively_approved():
    modified = copy.deepcopy(CONTRACT)
    modified["operations"][4]["metadata_complete"] = True
    with pytest.raises(ValueError):
        CHECK.validate_contract(modified)
    modified = copy.deepcopy(CONTRACT)
    next(c for c in modified["operations"][4]["checks"] if c["kind"] == "excess")[
        "authoritative"
    ] = True
    with pytest.raises(ValueError):
        CHECK.validate_contract(modified)


def test_case_20_errors_redacted(monkeypatch, capsys):
    monkeypatch.setenv("REGISTRAR_CART_ACL_DSN", "SECRET-DO-NOT-PRINT")

    def refused(*args, **kwargs):
        raise RuntimeError("SECRET-DO-NOT-PRINT postgres://user:pass@host/db")

    monkeypatch.setattr(CHECK, "connection_settings", refused)
    assert (
        CHECK.main(
            ["--synthetic-only", "--expected-role", ROLE, "--expected-database", DB]
        )
        == 2
    )
    out = capsys.readouterr()
    assert "SECRET-DO-NOT-PRINT" not in out.out + out.err
    assert "postgres://" not in out.out + out.err
    assert json.loads(out.out)["release_ready"] is False


@pytest.mark.parametrize(
    "dsn,db",
    [
        (
            "host=example.invalid port=5432 dbname=registrar_acl_preflight_test user=registrar_acl_demo password=x",
            DB,
        ),
        (
            "host=127.0.0.1 port=5432 dbname=clinic_prod_local user=registrar_acl_demo password=x",
            "clinic_prod_local",
        ),
        (
            "host=127.0.0.1 port=5432 dbname=registrar_acl_preflight_test user=registrar_acl_demo password=x options='-c default_transaction_read_only=off'",
            DB,
        ),
    ],
)
def test_case_21_reject_unapproved_connection(dsn, db):
    with pytest.raises(ValueError):
        CHECK.connection_settings(dsn, ROLE, db)
    assert (
        evaluate({"kind": "identity"}, snapshot(identity=identity(read_only=False)))[0]
        == CHECK.FAIL
    )


def test_case_22_catalogue_cannot_pass_commit_replay():
    report = CHECK.assess(CONTRACT, snapshot(), ROLE, DB)
    assert report["behavior"] == CHECK.UNPROVEN and not report["release_ready"]
    assert all(row["behavior"] == CHECK.UNPROVEN for row in report["operations"])


@pytest.fixture(scope="module")
def pg():
    """Must be a freshly created, explicitly named disposable cluster/database."""
    import psycopg
    from psycopg import sql
    from psycopg.conninfo import conninfo_to_dict, make_conninfo

    dsn = os.environ.get("REGISTRAR_ACL_TEST_ADMIN_DSN")
    if not dsn:
        pytest.skip("explicit disposable REGISTRAR_ACL_TEST_ADMIN_DSN required")
    args = conninfo_to_dict(dsn)
    assert args.get("dbname") == DB and args.get("user") == "registrar_acl_admin"
    assert (
        args.get("host") in ("127.0.0.1", "::1")
        and args.get("port")
        and args.get("password")
    )
    assert set(args).issubset({"host", "port", "dbname", "user", "password", "sslmode"})
    with psycopg.connect(dsn, autocommit=True) as admin:
        actual = admin.execute("SELECT current_database(), current_user").fetchone()
        assert actual == (DB, "registrar_acl_admin")
        # Stop instead of altering an existing application or prior fixture.
        assert (
            admin.execute(
                "SELECT pg_catalog.to_regclass('public.daily_queues')"
            ).fetchone()[0]
            is None
        )
        assert not admin.execute(
            "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=%s)", (ROLE,)
        ).fetchone()[0]
        assert not admin.execute(
            "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=%s)",
            (CONTRACT["private_schema"],),
        ).fetchone()[0]
        password = secrets.token_urlsafe(32)
        admin.execute(
            sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
                sql.Identifier(ROLE), sql.Literal(password)
            )
        )
        admin.execute(
            "CREATE TABLE public.daily_queues (id serial PRIMARY KEY, marker integer NOT NULL DEFAULT 0)"
        )
        admin.execute("INSERT INTO public.daily_queues(id) VALUES (1),(2)")
        admin.execute("ALTER TABLE public.daily_queues ENABLE ROW LEVEL SECURITY")
        admin.execute("ALTER TABLE public.daily_queues FORCE ROW LEVEL SECURITY")
        admin.execute(
            sql.SQL("GRANT USAGE ON SCHEMA public TO {}").format(sql.Identifier(ROLE))
        )
        admin.execute(
            sql.SQL("GRANT SELECT(id) ON public.daily_queues TO {}").format(
                sql.Identifier(ROLE)
            )
        )
        admin.execute(
            sql.SQL(
                "CREATE POLICY dq_select ON public.daily_queues FOR SELECT TO {} USING (true)"
            ).format(sql.Identifier(ROLE))
        )
        private = sql.Identifier(CONTRACT["private_schema"])
        admin.execute(sql.SQL("CREATE SCHEMA {}").format(private))
        admin.execute(
            sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(
                private, sql.Identifier(ROLE)
            )
        )
        admin.execute(
            sql.SQL(
                "CREATE FUNCTION {}.lock_confirmation_patient(integer) RETURNS boolean LANGUAGE sql AS 'SELECT true'"
            ).format(private)
        )
        admin.execute(
            sql.SQL(
                "REVOKE ALL ON FUNCTION {}.lock_confirmation_patient(integer) FROM PUBLIC"
            ).format(private)
        )
        admin.execute(
            sql.SQL(
                "GRANT EXECUTE ON FUNCTION {}.lock_confirmation_patient(integer) TO {}"
            ).format(private, sql.Identifier(ROLE))
        )
        runtime_dsn = make_conninfo(**dict(args, user=ROLE, password=password))
        yield admin, runtime_dsn
        # The entire isolated database/cluster is owned by the caller for
        # teardown. No destructive cleanup of a potentially shared database.


def snapshot_pg(pg):
    from psycopg import connect
    from psycopg.rows import dict_row

    _, dsn = pg
    with connect(
        **CHECK.connection_settings(dsn, ROLE, DB),
        autocommit=True,
        row_factory=dict_row,
    ) as conn:
        with conn.cursor() as cur:
            cur.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
            try:
                catalog = CHECK.collect_catalog(cur, CONTRACT, ROLE, DB)
                assert (
                    cur.execute(
                        "SELECT pg_catalog.current_setting('transaction_read_only')"
                    ).fetchone()["current_setting"]
                    == "on"
                )
                return catalog
            finally:
                cur.execute("ROLLBACK")


def test_actual_pg_select_only_and_no_policy(pg):
    admin, dsn = pg
    snap = snapshot_pg(pg)
    assert evaluate({"kind": "identity"}, snap)[0] == CHECK.PASS
    assert evaluate(LOCK, snap) == (CHECK.FAIL, "LOCK_UPDATE_ACL_MISSING")
    admin.execute("GRANT UPDATE(marker) ON public.daily_queues TO registrar_acl_demo")
    try:
        snap = snapshot_pg(pg)
        assert evaluate(LOCK, snap) == (CHECK.FAIL, "LOCK_POLICY_MISSING")
        assert op(CHECK.run(dsn, ROLE, DB), "Q04")["metadata"] == CHECK.FAIL
    finally:
        admin.execute(
            "REVOKE UPDATE(marker) ON public.daily_queues FROM registrar_acl_demo"
        )


def test_actual_pg_cases_09_10_hidden_row_and_competing_lock(pg):
    import psycopg

    admin, dsn = pg
    admin.execute("GRANT UPDATE(marker) ON public.daily_queues TO registrar_acl_demo")
    admin.execute(
        "CREATE POLICY dq_update ON public.daily_queues FOR UPDATE TO registrar_acl_demo USING (id=1) WITH CHECK (false)"
    )
    try:
        snap = snapshot_pg(pg)
        assert evaluate(LOCK, snap) == (CHECK.UNPROVEN, "ROW_LOCK_BEHAVIOR_UNPROVEN")
        with psycopg.connect(dsn) as left, psycopg.connect(dsn) as right:
            assert left.execute(
                "SELECT id FROM public.daily_queues WHERE id=2"
            ).fetchone() == (2,)
            assert (
                left.execute(
                    "SELECT id FROM public.daily_queues WHERE id=2 FOR UPDATE"
                ).fetchone()
                is None
            )
            assert left.execute(
                "SELECT id FROM public.daily_queues WHERE id=1 FOR UPDATE"
            ).fetchone() == (1,)
            with pytest.raises(psycopg.errors.LockNotAvailable):
                right.execute(
                    "SELECT id FROM public.daily_queues WHERE id=1 FOR UPDATE NOWAIT"
                )
            right.rollback()
            left.rollback()
            assert right.execute(
                "SELECT id FROM public.daily_queues WHERE id=1 FOR UPDATE NOWAIT"
            ).fetchone() == (1,)
            right.rollback()
        assert op(CHECK.run(dsn, ROLE, DB), "Q04")["behavior"] == CHECK.UNPROVEN
    finally:
        admin.execute("DROP POLICY dq_update ON public.daily_queues")
        admin.execute(
            "REVOKE UPDATE(marker) ON public.daily_queues FROM registrar_acl_demo"
        )


def test_actual_pg_c01_doctor_and_owner_lock_prerequisites(pg):
    """The cart preflight must not confuse readable rows with locked rows."""
    import psycopg
    from psycopg import sql

    admin, dsn = pg
    tables = (
        "departments",
        "queue_profiles",
        "medical_specialties",
        "services",
        "doctors",
        "clinic_settings",
        "users",
    )
    lock_tables = {"services", "clinic_settings", "users", "doctors"}
    for table in tables:
        ident = sql.Identifier("public", table)
        admin.execute(sql.SQL("CREATE TABLE {} (id integer PRIMARY KEY)").format(ident))
        admin.execute(sql.SQL("INSERT INTO {} VALUES (1), (2)").format(ident))
        admin.execute(sql.SQL("GRANT SELECT ON {} TO registrar_acl_demo").format(ident))
        admin.execute(sql.SQL("ALTER TABLE {} ENABLE ROW LEVEL SECURITY").format(ident))
        admin.execute(sql.SQL("ALTER TABLE {} FORCE ROW LEVEL SECURITY").format(ident))
        admin.execute(
            sql.SQL(
                "CREATE POLICY c01_read ON {} FOR SELECT TO registrar_acl_demo USING (true)"
            ).format(ident)
        )
        if table in lock_tables:
            admin.execute(
                sql.SQL("GRANT UPDATE(id) ON {} TO registrar_acl_demo").format(ident)
            )
            admin.execute(
                sql.SQL(
                    "CREATE POLICY c01_lock ON {} FOR UPDATE TO registrar_acl_demo USING (id=1) WITH CHECK (false)"
                ).format(ident)
            )
    try:
        for table in ("users", "doctors"):
            ident = sql.Identifier("public", table)
            admin.execute(
                sql.SQL("REVOKE UPDATE(id) ON {} FROM registrar_acl_demo").format(ident)
            )
            result = op(CHECK.run(dsn, ROLE, DB), "C01")
            assert result["metadata"] == CHECK.FAIL, table
            assert "LOCK_UPDATE_ACL_MISSING" in {c["reason"] for c in result["checks"]}
            admin.execute(
                sql.SQL("GRANT UPDATE(id) ON {} TO registrar_acl_demo").format(ident)
            )
            admin.execute(sql.SQL("DROP POLICY c01_lock ON {}").format(ident))
            result = op(CHECK.run(dsn, ROLE, DB), "C01")
            assert result["metadata"] == CHECK.FAIL, table
            assert "LOCK_POLICY_MISSING" in {c["reason"] for c in result["checks"]}
            admin.execute(
                sql.SQL(
                    "CREATE POLICY c01_lock ON {} FOR UPDATE TO registrar_acl_demo USING (id=1) WITH CHECK (false)"
                ).format(ident)
            )
            result = op(CHECK.run(dsn, ROLE, DB), "C01")
            assert result["metadata"] == result["behavior"] == CHECK.UNPROVEN
            assert all(c["status"] != CHECK.FAIL for c in result["checks"])
            with psycopg.connect(dsn) as runtime:
                assert runtime.execute(
                    sql.SQL("SELECT id FROM {} WHERE id=2").format(ident)
                ).fetchone() == (2,)
                assert (
                    runtime.execute(
                        sql.SQL("SELECT id FROM {} WHERE id=2 FOR SHARE").format(ident)
                    ).fetchone()
                    is None
                )
                assert runtime.execute(
                    sql.SQL("SELECT id FROM {} WHERE id=1 FOR SHARE").format(ident)
                ).fetchone() == (1,)
                runtime.rollback()
    finally:
        for table in reversed(tables):
            admin.execute(
                sql.SQL("DROP TABLE {}").format(sql.Identifier("public", table))
            )


@pytest.mark.parametrize(
    ("operation", "table"),
    [
        ("A01", "users"),
        ("A01", "token_blacklist"),
        ("A02", "patients"),
        ("A02", "visits"),
    ],
)
def test_actual_pg_auth_subject_table_select_prerequisite(pg, operation, table):
    """All-column SELECT is not table SELECT for the trusted relation lock."""
    import psycopg
    from psycopg import sql

    admin, dsn = pg
    ident = sql.Identifier("public", table)
    area = next(row for row in CONTRACT["operations"] if row["id"] == operation)
    spec = next(
        c
        for c in area["checks"]
        if c.get("table") == table and c.get("privilege") == "SELECT"
    )
    admin.execute(
        sql.SQL("CREATE TABLE {} (id integer PRIMARY KEY, marker integer)").format(
            ident
        )
    )
    try:
        admin.execute(sql.SQL("INSERT INTO {} VALUES (1, 1)").format(ident))
        admin.execute(sql.SQL("ALTER TABLE {} ENABLE ROW LEVEL SECURITY").format(ident))
        admin.execute(sql.SQL("ALTER TABLE {} FORCE ROW LEVEL SECURITY").format(ident))
        admin.execute(
            sql.SQL(
                "CREATE POLICY acl_read ON {} FOR SELECT TO registrar_acl_demo USING (true)"
            ).format(ident)
        )
        admin.execute(
            sql.SQL("GRANT SELECT(id, marker) ON {} TO registrar_acl_demo").format(
                ident
            )
        )
        with psycopg.connect(dsn) as runtime:
            assert runtime.execute(
                sql.SQL("SELECT * FROM {}").format(ident)
            ).fetchall() == [(1, 1)]
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                runtime.execute(
                    sql.SQL("LOCK TABLE {} IN ACCESS SHARE MODE").format(ident)
                )
            runtime.rollback()
        snap = snapshot_pg(pg)
        assert (
            evaluate({"kind": "table", "table": table, "privilege": "SELECT"}, snap)[0]
            == CHECK.PASS
        )
        assert evaluate(spec, snap) == (CHECK.FAIL, "TABLE_LEVEL_ACL_MISSING")
        admin.execute(sql.SQL("GRANT SELECT ON {} TO registrar_acl_demo").format(ident))
        with psycopg.connect(dsn) as runtime:
            runtime.execute(sql.SQL("LOCK TABLE {} IN ACCESS SHARE MODE").format(ident))
            runtime.rollback()
        snap = snapshot_pg(pg)
        assert evaluate(spec, snap) == (CHECK.PASS, "TABLE_LEVEL_ACL_PRESENT")
        report = CHECK.assess(CONTRACT, snap, ROLE, DB)
        assert op(report, operation)["behavior"] == CHECK.UNPROVEN
        assert not report["release_ready"]
    finally:
        admin.execute(sql.SQL("DROP TABLE {}").format(ident))


def test_actual_pg_sequence_and_exact_function(pg):
    admin, _ = pg
    seq = {"kind": "sequence", "table": "daily_queues", "column": "id"}
    fn = {
        "kind": "function",
        "schema": "private",
        "name": "lock_confirmation_patient",
        "arguments": ["integer"],
    }
    snap = snapshot_pg(pg)
    assert evaluate(seq, snap) == (CHECK.FAIL, "SEQUENCE_NEXTVAL_ACL_MISSING")
    assert evaluate(fn, snap)[0] == CHECK.PASS
    assert evaluate(dict(fn, arguments=["text"]), snap)[0] == CHECK.FAIL
    admin.execute(
        "GRANT USAGE ON SEQUENCE public.daily_queues_id_seq TO registrar_acl_demo"
    )
    try:
        snap = snapshot_pg(pg)
        assert evaluate(seq, snap)[0] == CHECK.PASS
    finally:
        admin.execute(
            "REVOKE USAGE ON SEQUENCE public.daily_queues_id_seq FROM registrar_acl_demo"
        )


def test_actual_pg_read_only_and_no_change(pg):
    import psycopg

    admin, dsn = pg
    before = admin.execute(
        "SELECT id, marker FROM public.daily_queues ORDER BY id"
    ).fetchall()
    report = CHECK.run(dsn, ROLE, DB)
    assert op(report, "I01")["metadata"] == CHECK.PASS
    assert op(report, "Q04")["metadata"] == CHECK.FAIL
    assert report["behavior"] == CHECK.UNPROVEN
    assert ROLE not in json.dumps(report) and DB not in json.dumps(report)
    with psycopg.connect(
        **CHECK.connection_settings(dsn, ROLE, DB), autocommit=True
    ) as conn:
        conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
            conn.execute("UPDATE public.daily_queues SET marker=123 WHERE id=1")
        conn.execute("ROLLBACK")
    assert (
        admin.execute(
            "SELECT id, marker FROM public.daily_queues ORDER BY id"
        ).fetchall()
        == before
    )


def test_actual_pg_indirect_set_owner_and_public_acl(pg):
    admin, _ = pg
    admin.execute("CREATE ROLE registrar_acl_owner_demo NOLOGIN")
    try:
        admin.execute(
            "ALTER TABLE public.daily_queues OWNER TO registrar_acl_owner_demo"
        )
        admin.execute(
            "GRANT registrar_acl_owner_demo TO registrar_acl_demo WITH INHERIT FALSE, SET TRUE"
        )
        try:
            snap = snapshot_pg(pg)
            assert any(m["settable"] and not m["usable"] for m in snap["memberships"])
            assert evaluate({"kind": "ownership"}, snap) == (
                CHECK.FAIL,
                "OBJECT_OWNER_ROLE_REACHABLE",
            )
        finally:
            admin.execute("REVOKE registrar_acl_owner_demo FROM registrar_acl_demo")
            admin.execute(
                "ALTER TABLE public.daily_queues OWNER TO registrar_acl_admin"
            )
    finally:
        admin.execute("DROP ROLE registrar_acl_owner_demo")
    admin.execute("GRANT SELECT(id) ON public.daily_queues TO PUBLIC")
    try:
        snap = snapshot_pg(pg)
        check = {"kind": "public_acl", "table": "daily_queues"}
        assert evaluate(check, snap)[0] == CHECK.UNPROVEN
        assert evaluate(dict(check, authoritative=True), snap)[0] == CHECK.FAIL
    finally:
        admin.execute("REVOKE SELECT(id) ON public.daily_queues FROM PUBLIC")


def test_actual_pg_partial_visibility_does_not_prove_queue_numbers(pg):
    import psycopg

    admin, dsn = pg
    admin.execute("ALTER POLICY dq_select ON public.daily_queues USING (id=1)")
    try:
        with psycopg.connect(dsn) as actor:
            # The other occupied number is hidden. Deliberately do not make an
            # allocation or assert a real application idempotency outcome.
            assert actor.execute(
                "SELECT id FROM public.daily_queues ORDER BY id"
            ).fetchall() == [(1,)]
        snap = snapshot_pg(pg)
        assert (
            evaluate({"kind": "rls_active", "table": "daily_queues"}, snap)[0]
            == CHECK.PASS
        )
        assert (
            op(CHECK.assess(CONTRACT, snap, ROLE, DB), "Q05")["behavior"]
            == CHECK.UNPROVEN
        )
    finally:
        admin.execute("ALTER POLICY dq_select ON public.daily_queues USING (true)")


def test_actual_pg_deferred_trigger_identity_and_disabled_trigger(pg):
    admin, _ = pg
    admin.execute(
        "CREATE FUNCTION public.acl_demo_guard() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'"
    )
    admin.execute(
        "CREATE CONSTRAINT TRIGGER acl_demo_verify AFTER INSERT ON public.daily_queues DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.acl_demo_guard()"
    )
    spec = {
        "kind": "trigger",
        "table": "daily_queues",
        "name": "acl_demo_verify",
        "deferrable": True,
        "function_name": "acl_demo_guard",
        "function_schema": "public",
    }
    try:
        assert evaluate(spec, snapshot_pg(pg))[0] == CHECK.UNPROVEN
        assert evaluate(dict(spec, function_name="wrong_guard"), snapshot_pg(pg)) == (
            CHECK.FAIL,
            "TRIGGER_FUNCTION_IDENTITY_MISMATCH",
        )
        admin.execute("ALTER TABLE public.daily_queues DISABLE TRIGGER acl_demo_verify")
        assert evaluate(spec, snapshot_pg(pg))[0] == CHECK.FAIL
    finally:
        admin.execute("DROP TRIGGER acl_demo_verify ON public.daily_queues")
        admin.execute("DROP FUNCTION public.acl_demo_guard()")


AUDIT_INSERT_COLUMNS = {
    "action",
    "actor_patient_id",
    "actor_staff_user_id",
    "actor_telegram_user_id",
    "actor_type",
    "correlation_id",
    "extra_data",
    "ip_address",
    "outcome",
    "resource_id",
    "resource_type",
    "session_id",
    "subject_patient_id",
    "timestamp",
    "user_agent",
}


def audit_specs():
    q07 = next(row for row in CONTRACT["operations"] if row["id"] == "Q07")
    assert not q07["metadata_complete"]
    specs = [
        check
        for check in q07["checks"]
        if check.get("table") == "patient_access_audit_logs"
    ]
    assert len(specs) == 3
    by_kind = {(check["kind"], check.get("privilege")): check for check in specs}
    insert = by_kind[("columns", "INSERT")]
    select_id = by_kind[("columns", "SELECT")]
    sequence = by_kind[("sequence", None)]
    assert set(insert["columns"]) == AUDIT_INSERT_COLUMNS
    assert select_id["columns"] == ["id"] and sequence["column"] == "id"
    assert any(
        check.get("reason") == "POST_COMMIT_AUDIT_UNPROVEN" for check in q07["checks"]
    )
    return insert, select_id, sequence


def test_q07_audit_metadata_requires_observed_write_shape():
    insert, select_id, sequence = audit_specs()
    columns = {
        name: {"privileges": ["INSERT"], "grant_options": []}
        for name in AUDIT_INSERT_COLUMNS
    }
    columns["id"] = {"privileges": ["SELECT"], "grant_options": []}
    seq = {
        "usage": True,
        "update": False,
        "schema_usage": True,
        "owner_usage": False,
        "owner_set": False,
    }
    rel = relation(columns=columns, sequences={"id": [seq]})
    snap = snapshot(relations={"patient_access_audit_logs": rel})
    for spec in (insert, select_id, sequence):
        assert evaluate(spec, snap)[0] == CHECK.PASS
    for field in AUDIT_INSERT_COLUMNS:
        missing = copy.deepcopy(snap)
        missing["relations"]["patient_access_audit_logs"]["columns"][field][
            "privileges"
        ] = []
        assert evaluate(insert, missing) == (CHECK.FAIL, "COLUMN_ACL_MISSING")
    report = CHECK.assess(CONTRACT, snap, ROLE, DB)
    assert op(report, "Q07")["behavior"] == CHECK.UNPROVEN
    assert not report["release_ready"]


def test_actual_pg_q07_audit_column_and_sequence_prerequisites(pg):
    from psycopg import sql

    admin, _ = pg
    insert, select_id, sequence = audit_specs()
    columns = sorted(AUDIT_INSERT_COLUMNS)
    admin.execute(
        sql.SQL(
            "CREATE TABLE public.patient_access_audit_logs (id serial PRIMARY KEY, {})"
        ).format(
            sql.SQL(", ").join(
                sql.SQL("{} text").format(sql.Identifier(c)) for c in columns
            )
        )
    )
    try:
        initial = snapshot_pg(pg)
        for spec in (insert, select_id, sequence):
            assert evaluate(spec, initial)[0] == CHECK.FAIL
        admin.execute(
            sql.SQL(
                "GRANT INSERT ({}) ON public.patient_access_audit_logs TO {}"
            ).format(
                sql.SQL(", ").join(
                    sql.Identifier(c) for c in columns if c != "outcome"
                ),
                sql.Identifier(ROLE),
            )
        )
        assert evaluate(insert, snapshot_pg(pg)) == (CHECK.FAIL, "COLUMN_ACL_MISSING")
        admin.execute(
            "GRANT INSERT (outcome) ON public.patient_access_audit_logs TO registrar_acl_demo"
        )
        assert evaluate(insert, snapshot_pg(pg))[0] == CHECK.PASS
        assert evaluate(select_id, snapshot_pg(pg))[0] == CHECK.FAIL
        admin.execute(
            "GRANT SELECT (id) ON public.patient_access_audit_logs TO registrar_acl_demo"
        )
        assert evaluate(select_id, snapshot_pg(pg))[0] == CHECK.PASS
        assert evaluate(sequence, snapshot_pg(pg))[0] == CHECK.FAIL
        admin.execute(
            "GRANT USAGE ON SEQUENCE public.patient_access_audit_logs_id_seq TO registrar_acl_demo"
        )
        snap = snapshot_pg(pg)
        assert evaluate(sequence, snap)[0] == CHECK.PASS
        # No table-wide read or update is required by this metadata subset.
        assert (
            "SELECT" not in snap["relations"]["patient_access_audit_logs"]["privileges"]
        )
        assert (
            "UPDATE" not in snap["relations"]["patient_access_audit_logs"]["privileges"]
        )
        report = CHECK.assess(CONTRACT, snap, ROLE, DB)
        assert op(report, "Q07")["behavior"] == CHECK.UNPROVEN
        assert not report["release_ready"]
        # Catalogue collection never inserts an audit row or advances its sequence.
        assert (
            admin.execute(
                "SELECT count(*) FROM public.patient_access_audit_logs"
            ).fetchone()[0]
            == 0
        )
        assert (
            admin.execute(
                "SELECT is_called FROM public.patient_access_audit_logs_id_seq"
            ).fetchone()[0]
            is False
        )
    finally:
        admin.execute("DROP TABLE public.patient_access_audit_logs")


INVOICE_INSERT_COLUMNS = {
    "payment_invoices": {
        "commission",
        "created_at",
        "currency",
        "notes",
        "patient_id",
        "payment_method",
        "registrar_encounter_generation_snapshot",
        "registrar_encounter_id_snapshot",
        "status",
        "total_amount",
    },
    "payment_invoice_visits": {"created_at", "invoice_id", "visit_amount", "visit_id"},
}


def invoice_write_specs():
    c04 = next(row for row in CONTRACT["operations"] if row["id"] == "C04")
    assert not c04["metadata_complete"]
    checks = {
        (check["table"], check["privilege"]): check
        for check in c04["checks"]
        if check["kind"] == "columns" and check["table"] in INVOICE_INSERT_COLUMNS
    }
    assert set(checks) == {
        (table, privilege)
        for table in INVOICE_INSERT_COLUMNS
        for privilege in ("INSERT", "SELECT")
    }
    for table, columns in INVOICE_INSERT_COLUMNS.items():
        assert set(checks[(table, "INSERT")]["columns"]) == columns
        assert checks[(table, "SELECT")]["columns"] == ["id"]
    assert any(
        check.get("reason") == "FINANCIAL_POLICY_UNPROVEN" for check in c04["checks"]
    )
    return checks


def test_c04_invoice_metadata_requires_observed_pending_write_shape():
    checks = invoice_write_specs()
    rels = {}
    for table, columns in INVOICE_INSERT_COLUMNS.items():
        acl = {
            name: {"privileges": ["INSERT"], "grant_options": []} for name in columns
        }
        acl["id"] = {"privileges": ["SELECT"], "grant_options": []}
        rels[table] = relation(columns=acl)
    snap = snapshot(relations=rels)
    for spec in checks.values():
        assert evaluate(spec, snap)[0] == CHECK.PASS
    for table, columns in INVOICE_INSERT_COLUMNS.items():
        for field in columns | {"id"}:
            missing = copy.deepcopy(snap)
            missing["relations"][table]["columns"][field]["privileges"] = []
            privilege = "SELECT" if field == "id" else "INSERT"
            assert evaluate(checks[(table, privilege)], missing) == (
                CHECK.FAIL,
                "COLUMN_ACL_MISSING",
            )
    report = CHECK.assess(CONTRACT, snap, ROLE, DB)
    assert op(report, "C04")["behavior"] == CHECK.UNPROVEN
    assert not report["release_ready"]


def test_actual_pg_c04_invoice_column_prerequisites(pg):
    from psycopg import sql

    admin, _ = pg
    checks = invoice_write_specs()
    created = []
    try:
        for table, fields in INVOICE_INSERT_COLUMNS.items():
            identifier = sql.Identifier("public", table)
            admin.execute(
                sql.SQL("CREATE TABLE {} (id serial PRIMARY KEY, {})").format(
                    identifier,
                    sql.SQL(", ").join(
                        sql.SQL("{} text").format(sql.Identifier(c))
                        for c in sorted(fields)
                    ),
                )
            )
            created.append(table)
            insert, read = checks[(table, "INSERT")], checks[(table, "SELECT")]
            assert evaluate(insert, snapshot_pg(pg))[0] == CHECK.FAIL
            assert evaluate(read, snapshot_pg(pg))[0] == CHECK.FAIL
            absent = "created_at"
            admin.execute(
                sql.SQL("GRANT INSERT ({}) ON {} TO {}").format(
                    sql.SQL(", ").join(
                        sql.Identifier(c) for c in sorted(fields - {absent})
                    ),
                    identifier,
                    sql.Identifier(ROLE),
                )
            )
            assert evaluate(insert, snapshot_pg(pg)) == (
                CHECK.FAIL,
                "COLUMN_ACL_MISSING",
            )
            admin.execute(
                sql.SQL("GRANT INSERT ({}) ON {} TO {}").format(
                    sql.Identifier(absent), identifier, sql.Identifier(ROLE)
                )
            )
            assert evaluate(insert, snapshot_pg(pg))[0] == CHECK.PASS
            assert evaluate(read, snapshot_pg(pg))[0] == CHECK.FAIL
            admin.execute(
                sql.SQL("GRANT SELECT (id) ON {} TO {}").format(
                    identifier, sql.Identifier(ROLE)
                )
            )
            snap = snapshot_pg(pg)
            assert evaluate(read, snap)[0] == CHECK.PASS
            assert "SELECT" not in snap["relations"][table]["privileges"]
            assert "UPDATE" not in snap["relations"][table]["privileges"]
            assert (
                admin.execute(
                    sql.SQL("SELECT count(*) FROM {}").format(identifier)
                ).fetchone()[0]
                == 0
            )
            assert (
                admin.execute(
                    sql.SQL("SELECT is_called FROM {}").format(
                        sql.Identifier("public", table + "_id_seq")
                    )
                ).fetchone()[0]
                is False
            )
        report = CHECK.assess(CONTRACT, snapshot_pg(pg), ROLE, DB)
        assert op(report, "C04")["behavior"] == CHECK.UNPROVEN
        assert not report["release_ready"]
    finally:
        for table in reversed(created):
            admin.execute(
                sql.SQL("DROP TABLE {}").format(sql.Identifier("public", table))
            )


def test_actual_pg_invoice_total_trigger_catalogue_only(pg):
    admin, _ = pg
    cart = next(row for row in CONTRACT["operations"] if row["id"] == "C04")
    spec = next(
        check
        for check in cart["checks"]
        if check.get("name") == "trg_registrar_cart_total_verify"
    )
    admin.execute("CREATE TABLE public.payment_invoices (id integer PRIMARY KEY)")
    try:
        assert evaluate(spec, snapshot_pg(pg)) == (
            CHECK.FAIL,
            "REQUIRED_TRIGGER_MISSING_OR_DISABLED",
        )
        admin.execute(
            "CREATE FUNCTION public.verify_registrar_cart_total() RETURNS trigger "
            "LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'"
        )
        admin.execute(
            "CREATE CONSTRAINT TRIGGER trg_registrar_cart_total_verify AFTER INSERT "
            "ON public.payment_invoices DEFERRABLE INITIALLY DEFERRED FOR EACH ROW "
            "EXECUTE FUNCTION public.verify_registrar_cart_total()"
        )
        snap = snapshot_pg(pg)
        assert evaluate(spec, snap) == (
            CHECK.UNPROVEN,
            "TRIGGER_DEFINITION_AND_BEHAVIOR_UNPROVEN",
        )
        assert not CHECK.assess(CONTRACT, snap, ROLE, DB)["release_ready"]
        admin.execute(
            "ALTER TABLE public.payment_invoices DISABLE TRIGGER trg_registrar_cart_total_verify"
        )
        assert evaluate(spec, snapshot_pg(pg)) == (
            CHECK.FAIL,
            "REQUIRED_TRIGGER_MISSING_OR_DISABLED",
        )
    finally:
        admin.execute("DROP TABLE public.payment_invoices")
        admin.execute("DROP FUNCTION IF EXISTS public.verify_registrar_cart_total()")


def test_connection_error_cannot_expose_secret(monkeypatch):
    import psycopg

    def refused(*args, **kwargs):
        raise RuntimeError("SECRET-DO-NOT-PRINT private role and policy expression")

    monkeypatch.setattr(psycopg, "connect", refused)
    report = CHECK.run(
        "host=127.0.0.1 port=65432 dbname=registrar_acl_preflight_test user=registrar_acl_demo password=x",
        ROLE,
        DB,
    )
    assert report["metadata"] == CHECK.UNPROVEN
    assert report["reason"] == "CATALOG_CONNECTION_OR_QUERY_FAILED"
    assert "SECRET-DO-NOT-PRINT" not in json.dumps(report)


# Observed ordinary no-discount cart path on migrated PostgreSQL 17.12.
# The visit set is pinned by the actual cart/GraphQL lock-order regression.
# This is a diagnostic subset, not an approved executable role contract.
VISIT_INSERT_COLUMNS = {
    "encounters": {"patient_id", "provenance", "generation"},
    "visits": {
        "patient_id",
        "encounter_id",
        "status",
        "notes",
        "created_at",
        "updated_at",
        "completed_as_covering",
        "discount_mode",
        "approval_status",
        "doctor_id",
        "visit_date",
        "visit_time",
        "calendar_rescheduled",
        "department",
        "department_id",
        "confirmed_at",
        "confirmed_by",
        "reminder_generation",
        "source",
    },
    "visit_services": {
        "visit_id",
        "service_id",
        "code",
        "name",
        "duration_minutes_snapshot",
        "qty",
        "price",
        "currency",
        "created_at",
    },
}


def visit_write_specs():
    c02 = next(row for row in CONTRACT["operations"] if row["id"] == "C02")
    assert not c02["metadata_complete"]
    checks = {
        check["table"]: check
        for check in c02["checks"]
        if check["kind"] == "columns" and check["privilege"] == "INSERT"
    }
    assert set(checks) == set(VISIT_INSERT_COLUMNS)
    for table, columns in VISIT_INSERT_COLUMNS.items():
        assert set(checks[table]["columns"]) == columns
    assert any(
        check.get("reason") == "WRITE_FIELDS_AND_TRIGGER_CONTRACT_UNPROVEN"
        for check in c02["checks"]
    )
    return checks


def test_c02_visit_metadata_reports_each_observed_missing_insert_field():
    checks = visit_write_specs()
    sut = snapshot(
        relations={
            table: relation(
                columns={
                    field: {"privileges": ["INSERT"], "grant_options": []}
                    for field in columns
                }
            )
            for table, columns in VISIT_INSERT_COLUMNS.items()
        }
    )
    for table, fields in VISIT_INSERT_COLUMNS.items():
        spec = checks[table]
        assert evaluate(spec, sut)[0] == CHECK.PASS
        for field in fields:
            missing = copy.deepcopy(sut)
            missing["relations"][table]["columns"][field]["privileges"] = []
            assert evaluate(spec, missing) == (CHECK.FAIL, "COLUMN_ACL_MISSING")
    report = CHECK.assess(CONTRACT, sut, ROLE, DB)
    assert op(report, "C02")["behavior"] == CHECK.UNPROVEN
    assert not report["release_ready"]


def test_actual_pg_c02_visit_insert_prerequisites(pg):
    from psycopg import sql

    admin, _ = pg
    checks = visit_write_specs()
    created = []
    try:
        for table, fields in VISIT_INSERT_COLUMNS.items():
            identifier = sql.Identifier("public", table)
            admin.execute(
                sql.SQL("CREATE TABLE {} (id serial PRIMARY KEY, {})").format(
                    identifier,
                    sql.SQL(", ").join(
                        sql.SQL("{} text").format(sql.Identifier(c))
                        for c in sorted(fields)
                    ),
                )
            )
            created.append(table)
            spec = checks[table]
            initial = snapshot_pg(pg)
            assert evaluate(spec, initial)[0] == CHECK.FAIL
            # Synthetic fixture only: one newly diagnosed field missing.
            absent = sorted(
                fields - {"patient_id", "encounter_id", "visit_id", "service_id"}
            )[0]
            admin.execute(
                sql.SQL("GRANT INSERT ({}) ON {} TO {}").format(
                    sql.SQL(", ").join(
                        sql.Identifier(c) for c in sorted(fields - {absent})
                    ),
                    identifier,
                    sql.Identifier(ROLE),
                )
            )
            assert evaluate(spec, snapshot_pg(pg)) == (CHECK.FAIL, "COLUMN_ACL_MISSING")
            admin.execute(
                sql.SQL("GRANT INSERT ({}) ON {} TO {}").format(
                    sql.Identifier(absent), identifier, sql.Identifier(ROLE)
                )
            )
            snap = snapshot_pg(pg)
            assert evaluate(spec, snap)[0] == CHECK.PASS
            assert "UPDATE" not in snap["relations"][table]["privileges"]
            assert not CHECK.assess(CONTRACT, snap, ROLE, DB)["release_ready"]
            assert (
                admin.execute(
                    sql.SQL("SELECT count(*) FROM {}").format(identifier)
                ).fetchone()[0]
                == 0
            )
            sequence = sql.Identifier("public", f"{table}_id_seq")
            assert (
                admin.execute(
                    sql.SQL("SELECT is_called FROM {}").format(sequence)
                ).fetchone()[0]
                is False
            )
    finally:
        for table in reversed(created):
            admin.execute(
                sql.SQL("DROP TABLE {}").format(sql.Identifier("public", table))
            )


# Metadata lower bounds from the isolated ordinary registrar cart observation.
# This deliberately does not approve row visibility, linkage or runtime grants.
TICKET_INSERT_COLUMNS = set(
    """
    address birth_year called_at called_by_user_id diagnostics_started_at
    discount_mode encounter_id incomplete_reason number patient_id patient_name
    phone priority queue_id queue_time served_at served_by_user_id service_codes
    services session_id source status telegram_id total_amount updated_at
    visit_id visit_type
    """.split()
)
TICKET_RETURN_COLUMNS = {"created_at", "id"}


def ticket_write_specs():
    q06 = next(row for row in CONTRACT["operations"] if row["id"] == "Q06")
    assert not q06["metadata_complete"]
    checks = {
        check["privilege"]: check
        for check in q06["checks"]
        if check["kind"] == "columns" and check["table"] == "queue_entries"
    }
    assert set(checks["INSERT"]["columns"]) == TICKET_INSERT_COLUMNS
    assert TICKET_RETURN_COLUMNS <= set(checks["SELECT"]["columns"])
    assert any(
        check.get("reason") == "TICKET_LINK_AND_ATOMICITY_UNPROVEN"
        for check in q06["checks"]
    )
    return checks


def test_q06_ticket_metadata_requires_observed_insert_and_return_fields():
    checks = ticket_write_specs()
    columns = {
        field: {
            "privileges": [privilege],
            "grant_options": [],
        }
        for privilege, fields in (
            ("INSERT", TICKET_INSERT_COLUMNS),
            ("SELECT", TICKET_RETURN_COLUMNS),
        )
        for field in fields
    }
    sut = snapshot(relations={"queue_entries": relation(columns=columns)})
    for spec in checks.values():
        assert evaluate(spec, sut)[0] == CHECK.PASS
        for field in spec["columns"]:
            missing = copy.deepcopy(sut)
            missing["relations"]["queue_entries"]["columns"][field]["privileges"] = []
            assert evaluate(spec, missing) == (CHECK.FAIL, "COLUMN_ACL_MISSING")
    report = CHECK.assess(CONTRACT, sut, ROLE, DB)
    assert op(report, "Q06")["behavior"] == CHECK.UNPROVEN
    assert not report["release_ready"]


def test_actual_pg_q06_ticket_insert_and_return_prerequisites(pg):
    from psycopg import sql

    checks = ticket_write_specs()
    admin, _ = pg
    table = sql.Identifier("public", "queue_entries")
    admin.execute(
        sql.SQL("CREATE TABLE {} (id serial PRIMARY KEY, {})").format(
            table,
            sql.SQL(", ").join(
                sql.SQL("{} text").format(sql.Identifier(c))
                for c in sorted(TICKET_INSERT_COLUMNS | {"created_at"})
            ),
        )
    )
    try:
        assert evaluate(checks["INSERT"], snapshot_pg(pg))[0] == CHECK.FAIL
        assert evaluate(checks["SELECT"], snapshot_pg(pg))[0] == CHECK.FAIL
        absent = "queue_time"
        admin.execute(
            sql.SQL("GRANT INSERT ({}) ON {} TO {}").format(
                sql.SQL(", ").join(
                    sql.Identifier(c) for c in sorted(TICKET_INSERT_COLUMNS - {absent})
                ),
                table,
                sql.Identifier(ROLE),
            )
        )
        assert evaluate(checks["INSERT"], snapshot_pg(pg)) == (
            CHECK.FAIL,
            "COLUMN_ACL_MISSING",
        )
        admin.execute(
            sql.SQL("GRANT INSERT ({}) ON {} TO {}").format(
                sql.Identifier(absent), table, sql.Identifier(ROLE)
            )
        )
        assert evaluate(checks["INSERT"], snapshot_pg(pg))[0] == CHECK.PASS
        admin.execute(
            sql.SQL("GRANT SELECT (id) ON {} TO {}").format(table, sql.Identifier(ROLE))
        )
        assert evaluate(checks["SELECT"], snapshot_pg(pg)) == (
            CHECK.FAIL,
            "COLUMN_ACL_MISSING",
        )
        admin.execute(
            sql.SQL("GRANT SELECT (created_at) ON {} TO {}").format(
                table, sql.Identifier(ROLE)
            )
        )
        snap = snapshot_pg(pg)
        assert evaluate(checks["SELECT"], snap)[0] == CHECK.PASS
        assert "SELECT" not in snap["relations"]["queue_entries"]["privileges"]
        assert "UPDATE" not in snap["relations"]["queue_entries"]["privileges"]
        assert (
            op(CHECK.assess(CONTRACT, snap, ROLE, DB), "Q06")["behavior"]
            == CHECK.UNPROVEN
        )
        assert not CHECK.assess(CONTRACT, snap, ROLE, DB)["release_ready"]
        assert (
            admin.execute("SELECT count(*) FROM public.queue_entries").fetchone()[0]
            == 0
        )
        assert (
            admin.execute(
                "SELECT is_called FROM public.queue_entries_id_seq"
            ).fetchone()[0]
            is False
        )
    finally:
        admin.execute(sql.SQL("DROP TABLE {}").format(table))

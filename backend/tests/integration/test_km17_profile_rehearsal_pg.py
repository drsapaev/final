"""Opt-in only. An empty pre-migration clone must be supplied by its operator."""

import os
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

from tests._pg_admin_guard import is_local_admin_dsn

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def restored_copy(monkeypatch):
    dsn = os.environ.get("KM17_REHEARSAL_TEST_DSN")
    if not dsn:
        pytest.skip("requires disposable synthetic 0177 restore")
    if not is_local_admin_dsn(dsn):
        pytest.fail("unexpected rehearsal endpoint")
    url = make_url(dsn)
    if (
        url.drivername != "postgresql+psycopg"
        or url.database != "clinic_test_cart"
        or url.username != "synthetic_admin"
        or url.host != "127.0.0.1"
        or not url.port
        or url.port <= 40000
        or url.query
    ):
        pytest.fail("invalid rehearsal target")
    monkeypatch.syspath_prepend(str(ROOT))
    from scripts import rehearse_km17_profile as profile

    options = {
        "data_dir": Path(os.environ["KM17_REHEARSAL_DATA"]),
        "system_id": os.environ["KM17_REHEARSAL_SYSTEM_ID"],
    }
    engine = create_engine(
        url,
        hide_parameters=True,
        poolclass=NullPool,
        connect_args={"hostaddr": "127.0.0.1", "connect_timeout": 5},
    )
    try:
        with engine.connect() as db:
            with db.begin():
                db.exec_driver_sql("SET LOCAL search_path=pg_catalog")
                profile._check_target(db, **options)
            yield profile, db, options
    finally:
        engine.dispose()


def test_rehearsal_and_rollback(restored_copy):
    profile, db, options = restored_copy
    with db.begin() as tx:
        gaps = profile.rehearse(db, **options)
        assert set(gaps) == {
            "km17_migrator:LOGIN",
            "km17_reader:LOGIN",
            "payments:INSERT:ACL",
            "payments:INSERT:RLS",
            "payment_client_requests:INSERT:ACL",
            "payment_client_requests:INSERT:RLS",
            "payments:UPDATE:RLS",
            "payment_invoices:UPDATE:RLS",
        }
        q = db.exec_driver_sql
        assert q(
            "SELECT current_user, version_num FROM public.alembic_version"
        ).all() == [("synthetic_admin", profile.CHAIN[-1])]
        assert (
            q(
                """SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace
               AND relname=ANY(%s) AND relrowsecurity AND relforcerowsecurity""",
                (list(profile.FINANCE),),
            ).scalar_one()
            == 4
        )
        assert (
            q(
                """SELECT count(*) FROM pg_constraint
               WHERE conrelid='public.visits'::regclass
               AND conname='fk_visits_started_appointment_patient'
               AND convalidated AND condeferrable AND condeferred"""
            ).scalar_one()
            == 1
        )
        with pytest.raises(RuntimeError, match="Expected 0177"):
            profile.rehearse(db, **options)
        tx.rollback()
    with db.begin():
        db.exec_driver_sql("SET LOCAL search_path=pg_catalog")
        profile._check_target(db, **options)


def test_late_error_is_atomic_even_when_caught(restored_copy, monkeypatch):
    profile, db, options = restored_copy
    original = profile._financial_contract

    def fail_after_grants(connection, owner):
        original(connection, owner)
        if connection.exec_driver_sql(
            "SELECT has_column_privilege('km17_app','public.payments','refunded_by','UPDATE')"
        ).scalar_one():
            raise RuntimeError("synthetic failure after last grant")

    monkeypatch.setattr(profile, "_financial_contract", fail_after_grants)
    with db.begin():
        with pytest.raises(RuntimeError, match="synthetic failure after last grant"):
            profile.rehearse(db, **options)
        assert (
            db.exec_driver_sql("SELECT current_user").scalar_one() == "synthetic_admin"
        )
        db.exec_driver_sql("SET LOCAL search_path=pg_catalog")
        profile._check_target(db, **options)


@pytest.mark.parametrize(
    "drift",
    [
        "ALTER POLICY financial_fence_read ON public.payment_invoices USING (false)",
        "GRANT UPDATE (status) ON public.payments TO km17_app",
        "ALTER TABLE public.invoices ENABLE ALWAYS TRIGGER trg_financial_billing_invoice",
    ],
)
def test_refuses_drift_before_owner_changes(restored_copy, drift):
    profile, db, options = restored_copy
    with db.begin() as tx:
        db.exec_driver_sql(drift)
        with pytest.raises(RuntimeError, match="Unexpected restored catalog"):
            profile.rehearse(db, **options)
        assert db.exec_driver_sql(
            "SELECT version_num FROM public.alembic_version"
        ).all() == [(profile.BASE,)]
        tx.rollback()


def test_refuses_wrong_identity_and_role(restored_copy):
    profile, db, options = restored_copy
    with pytest.raises(RuntimeError, match="Explicit PostgreSQL transaction"):
        profile.rehearse(db, **options)
    with db.begin():
        for change in ({"system_id": "0"}, {"data_dir": ROOT}):
            with pytest.raises(RuntimeError, match="Wrong restore identity"):
                profile.rehearse(db, **{**options, **change})
        db.exec_driver_sql("SET LOCAL ROLE km17_app")
        with pytest.raises(RuntimeError, match="exclusive disposable"):
            profile.rehearse(db, **options)


def test_cashier_profile_preserves_column_limits(restored_copy):
    profile, db, options = restored_copy
    from scripts import rehearse_km17_cashier as cashier

    with db.begin() as tx:
        q = db.exec_driver_sql
        cashier.prepare(db, **options)
        assert not profile.missing_prerequisites(db)
        assert {
            tuple(row) for row in cashier._updates(q) if row[0] in profile.FINANCE
        } == {
            ("payments", "refunded_amount"),
            ("payments", "refund_reason"),
            ("payments", "refunded_at"),
            ("payments", "refunded_by"),
            ("payment_invoices", "status"),
            ("payment_invoices", "payment_method"),
            ("payment_invoices", "paid_at"),
            ("payment_invoices", "updated_at"),
        }
        assert not q(
            "SELECT FROM pg_class WHERE relnamespace='public'::regnamespace "
            "AND relkind IN ('r','p') AND has_table_privilege('km17_app',oid,'UPDATE')"
        ).all()
        for role in cashier.LOGINS:
            assert q(
                """SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole
                       OR rolcreatedb OR rolinherit OR rolreplication)
                       AND NOT has_any_column_privilege(oid,'public.users','SELECT')
                       AND NOT has_any_column_privilege(oid,'public.patients','SELECT')
                       AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=pg_roles.oid)
                       FROM pg_roles WHERE rolname=%s""",
                (role,),
            ).scalar_one()
        q("SET LOCAL ROLE km17_app")
        assert (
            q(
                """SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace
             AND relname=ANY(%s) AND relforcerowsecurity AND row_security_active(oid)""",
                (list(profile.FINANCE),),
            ).scalar_one()
            == 4
        )
        assert not q(
            """SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
             AND relname=ANY(%s) AND has_column_privilege(oid,'id','INSERT')""",
            (["payments", "payment_client_requests"],),
        ).all()
        tx.rollback()
    with db.begin():
        db.exec_driver_sql("SET LOCAL search_path=pg_catalog")
        profile._check_target(db, **options)
        assert not db.exec_driver_sql(
            "SELECT FROM pg_roles WHERE rolname=ANY(%s)", (list(cashier.ROLES),)
        ).all()


def test_rejects_extra_update_policy_and_rolls_back_roles(restored_copy, monkeypatch):
    profile, db, options = restored_copy
    from scripts import rehearse_km17_cashier as cashier

    original = cashier._payments

    def extra_policy(q):
        original(q)
        q(
            "CREATE POLICY synthetic_drift ON public.payments "
            "FOR UPDATE TO PUBLIC USING (true) WITH CHECK (true)"
        )

    monkeypatch.setattr(cashier, "_payments", extra_policy)
    with db.begin():
        with pytest.raises(RuntimeError, match="Unexpected financial policies"):
            cashier.prepare(db, **options)
        assert (
            db.exec_driver_sql("SELECT current_user").scalar_one() == "synthetic_admin"
        )
        assert not db.exec_driver_sql(
            "SELECT FROM pg_roles WHERE rolname=ANY(%s)", (list(cashier.ROLES),)
        ).all()
        db.exec_driver_sql("SET LOCAL search_path=pg_catalog")
        profile._check_target(db, **options)


@pytest.fixture
def owner_case(restored_copy, tmp_path):
    import hashlib

    from scripts import apply_km17_profile as owner

    profile, db, options = restored_copy
    # Boundary tests only. Physical recovery is a separate operator check.
    archive = tmp_path / "synthetic.bin"
    archive.write_bytes(b"SYNTHETIC-archive-reference")
    with db.begin():
        digest = owner.restored_baseline(db, **options)
    proof = owner.RestoreProof(
        options["system_id"], hashlib.sha256(archive.read_bytes()).hexdigest(), digest
    )
    return (
        owner,
        db,
        {"archive": archive, "proof": proof, "data_dir": options["data_dir"]},
    )


def test_permanent_entry_rejects_synthetic_target(owner_case):
    owner, db, args = owner_case
    with db.begin():
        with pytest.raises(RuntimeError, match="Wrong recovery database"):
            owner.apply_recovery(db, proof=args["proof"], archive=args["archive"])
        assert (
            db.exec_driver_sql(
                "SELECT version_num FROM public.alembic_version"
            ).scalar_one()
            == owner.profile.BASE
        )


def test_owner_rejects_changed_archive(owner_case):
    owner, db, args = owner_case
    args["archive"].write_bytes(b"SYNTHETIC-changed")
    with db.begin():
        with pytest.raises(RuntimeError, match="Backup generation changed"):
            owner.rehearse(db, **args)


def test_owner_rejects_data_drift_with_unchanged_counts(owner_case):
    owner, db, args = owner_case
    with db.begin() as tx:
        db.exec_driver_sql(
            "UPDATE public.services SET price=price+1 WHERE id=(SELECT min(id) FROM public.services)"
        )
        with pytest.raises(RuntimeError, match="Restored generation mismatch"):
            owner.rehearse(db, **args)
        tx.rollback()


def test_owner_rolls_back_postcondition_failure(owner_case, monkeypatch):
    owner, db, args = owner_case
    original = owner.cash._complete

    def drift(connection, gaps, database):
        original(connection, gaps, database)
        connection.exec_driver_sql(
            "ALTER TABLE public.payments NO FORCE ROW LEVEL SECURITY"
        )

    monkeypatch.setattr(owner.cash, "_complete", drift)
    with db.begin():
        with pytest.raises(RuntimeError, match="Incomplete forced RLS"):
            owner.rehearse(db, **args)
        assert (
            db.exec_driver_sql("SELECT current_user").scalar_one() == "synthetic_admin"
        )
        assert not db.exec_driver_sql(
            "SELECT FROM pg_roles WHERE rolname=ANY(%s)", (list(owner.cash.ROLES),)
        ).all()
        assert (
            owner.restored_baseline(
                db, system_id=args["proof"].system_id, data_dir=args["data_dir"]
            )
            == args["proof"].baseline_sha256
        )

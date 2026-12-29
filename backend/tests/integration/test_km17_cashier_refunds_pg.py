"""Atomic privilege checks on the isolated 17.12 pre-grant restore only."""

import os
from pathlib import Path

import psycopg
import pytest
from sqlalchemy.engine import make_url

from tests._pg_admin_guard import is_local_admin_dsn
from tests.integration.test_km17_cashier_reads_pg import _snapshot, _tables_and_policies

SCRIPT = (
    Path(__file__).resolve().parents[3]
    / "scripts"
    / "provision_km17_cashier_refunds.psql"
).read_text(encoding="utf-8")
FIELDS = {
    "payments": {"refunded_amount", "refund_reason", "refunded_at", "refunded_by"},
    "payment_invoices": {"status", "payment_method", "paid_at", "updated_at"},
    "payment_invoice_visits": set(),
    "payment_client_requests": set(),
}


@pytest.fixture
def restored():
    dsn = os.environ.get("KM17_REFUND_TEST_DSN")
    if not dsn:
        pytest.skip("requires disposable pre-grant km17 restore")
    if not is_local_admin_dsn(dsn):
        pytest.fail("invalid isolated refund target")
    url = make_url(dsn)
    if (
        url.host != "127.0.0.1"
        or url.database != "clinic_test_cart"
        or url.username != "synthetic_admin"
        or not url.port
        or url.port <= 40000
        or url.query
    ):
        pytest.fail("unexpected synthetic target")
    with (
        psycopg.connect(
            **url.translate_connect_args(username="user", database="dbname")
        ) as conn,
        conn.transaction(force_rollback=True),
    ):
        assert (
            conn.execute(
                """SELECT current_database()='clinic_test_cart' AND session_user='synthetic_admin'
               AND current_setting('server_version_num')='170012'
               AND current_setting('cluster_name')='kosmed_recovery_1712'
               AND inet_server_addr()='127.0.0.1'::inet AND inet_server_port()=%s""",
                (url.port,),
            ).fetchone()
            == (True,)
        )
        conn.execute("SET LOCAL ROLE km17_owner")
        yield conn


def test_refund_grants_are_exact_and_reversible(restored):
    before = _snapshot(restored)
    tables = _tables_and_policies(restored)
    expected = {
        (table, col, "km17_app", "km17_owner", "UPDATE", False)
        for table, columns in FIELDS.items()
        for col in columns
    }
    assert not any(row in before for row in expected if row[0] == "payments")
    with restored.transaction(force_rollback=True):
        restored.execute(SCRIPT)
        restored.execute(SCRIPT)
        assert _snapshot(restored) == before | expected
        assert _tables_and_policies(restored) == tables
        restored.execute("RESET ROLE")
        restored.execute("SET LOCAL ROLE km17_app")
        for table, columns in FIELDS.items():
            name = f"public.{table}"
            assert (
                restored.execute(
                    """SELECT row_security_active(%s::regclass),
                       has_table_privilege(%s,'UPDATE,DELETE,TRUNCATE,TRIGGER')""",
                    (name, name),
                ).fetchone()
                == (True, False)
            )
            assert (
                {
                    col
                    for (col,) in restored.execute(
                        """SELECT attname FROM pg_attribute
                       WHERE attrelid=%s::regclass AND NOT attisdropped
                         AND has_column_privilege(attrelid,attnum,'UPDATE')""",
                        (name,),
                    )
                }
                == columns
            )
    assert _snapshot(restored) == before
    assert _tables_and_policies(restored) == tables


@pytest.mark.parametrize(
    "setup",
    [
        "RESET ROLE",
        "GRANT UPDATE (status) ON public.payments TO km17_app",
        "GRANT UPDATE (total_amount) ON public.payment_invoices TO km17_app",
        "GRANT UPDATE (visit_amount) ON public.payment_invoice_visits TO km17_app",
        "GRANT UPDATE (created_by) ON public.payment_client_requests TO km17_app",
        "GRANT UPDATE (refund_reason) ON public.payments TO km17_app WITH GRANT OPTION",
    ],
)
def test_refund_wrong_profile_fails_atomically(restored, setup):
    restored.execute(setup)
    before = _snapshot(restored)
    with (
        pytest.raises(psycopg.errors.RaiseException, match="Unexpected km17"),
        restored.transaction(),
    ):
        restored.execute(SCRIPT)
    assert _snapshot(restored) == before

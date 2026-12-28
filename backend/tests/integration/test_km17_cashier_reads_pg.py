"""Owner provisioning on the disposable pre-grant financial profile only."""

import os
from pathlib import Path

import psycopg
import pytest
from sqlalchemy.engine import make_url

from tests._pg_admin_guard import is_local_admin_dsn

SCRIPT = (
    Path(__file__).resolve().parents[3]
    / "scripts"
    / "provision_km17_cashier_reads.psql"
).read_text(encoding="utf-8")


def _snapshot(conn):
    # Include system columns (xmin has a negative attnum), grant options and
    # every grantee and grantor so a change leaking to another role is visible too.
    return set(
        conn.execute(
            """
            SELECT t.relname, a.attname, p.grantee::regrole::text, p.grantor::regrole::text,
                   p.privilege_type, p.is_grantable
              FROM pg_class t JOIN pg_attribute a ON a.attrelid=t.oid
              CROSS JOIN LATERAL aclexplode(a.attacl) p
             WHERE t.relnamespace='public'::regnamespace AND NOT a.attisdropped
            """
        ).fetchall()
    )


def _tables_and_policies(conn):
    return conn.execute(
        """
        SELECT t.oid, t.relowner, t.relacl::text, t.relrowsecurity, t.relforcerowsecurity,
               p.oid, p.polcmd, p.polroles::text, p.polpermissive,
               p.polqual::text, p.polwithcheck::text
        FROM pg_class t LEFT JOIN pg_policy p ON p.polrelid=t.oid
        WHERE t.relnamespace='public'::regnamespace ORDER BY t.oid, p.oid
        """
    ).fetchall()


def test_cashier_reads_are_atomic_and_column_only():
    dsn = os.environ.get("KM17_CASHIER_TEST_DSN")
    if not dsn:
        pytest.skip("requires isolated km17 pre-grant fixture")
    if not is_local_admin_dsn(dsn):
        pytest.fail("expected isolated loopback fixture")
    url = make_url(dsn)
    if (
        url.host != "127.0.0.1"
        or url.database != "clinic_test_cart"
        or url.username != "synthetic_admin"
        or not url.port
        or url.port <= 40000
        or url.query
    ):
        pytest.fail("unexpected synthetic checkout")
    with psycopg.connect(
        **url.translate_connect_args(username="user", database="dbname")
    ) as conn:
        assert (
            conn.execute(
                """SELECT current_database()='clinic_test_cart' AND session_user='synthetic_admin'
               AND current_setting('server_version_num')='170012'
               AND inet_server_addr()='127.0.0.1'::inet AND inet_server_port()=%s""",
                (url.port,),
            ).fetchone()
            == (True,)
        )
        before = _snapshot(conn)
        policies = _tables_and_policies(conn)
        with (
            pytest.raises(psycopg.errors.RaiseException, match="target or owner"),
            conn.transaction(),
        ):
            conn.execute("SET LOCAL ROLE km17_app")
            conn.execute(SCRIPT)
        assert _snapshot(conn) == before

        with conn.transaction(force_rollback=True):
            conn.execute("SET LOCAL ROLE km17_owner")
            conn.execute(SCRIPT)
            conn.execute(SCRIPT)
            assert _snapshot(conn) == before | {
                ("payments", "xmin", "km17_app", "km17_owner", "SELECT", False),
                (
                    "payment_visits",
                    "created_at",
                    "km17_app",
                    "km17_owner",
                    "SELECT",
                    False,
                ),
            }
            assert len(_snapshot(conn)) == len(before) + 2
            assert _tables_and_policies(conn) == policies
            conn.execute("SET LOCAL ROLE km17_app")
            assert (
                conn.execute(
                    """SELECT bool_and(row_security_active(oid) AND
                           NOT has_table_privilege(oid, 'SELECT')) AND count(*)=2
                   FROM pg_class WHERE relnamespace='public'::regnamespace
                   AND relname IN ('payments', 'payment_visits')"""
                ).fetchone()
                == (True,)
            )
            conn.execute("SELECT xmin FROM public.payments LIMIT 0")
            conn.execute("SELECT created_at FROM public.payment_visits LIMIT 0")
        assert _snapshot(conn) == before
        assert _tables_and_policies(conn) == policies
        conn.rollback()

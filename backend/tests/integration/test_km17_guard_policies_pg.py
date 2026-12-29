"""Post-owner-map checks on an explicitly provisioned, disposable pre-grant copy."""

import runpy
from pathlib import Path

import psycopg
import pytest
from psycopg import sql

from app.db.capability_namespace import capability_schema_name
from tests.integration.test_km17_cashier_reads_pg import _snapshot, _tables_and_policies
from tests.integration.test_km17_cashier_refunds_pg import restored  # noqa: F401

provision = runpy.run_path(
    str(
        Path(__file__).resolve().parents[3] / "scripts/provision_km17_guard_policies.py"
    )
)["provision"]
_CAP = capability_schema_name("public")
_PROBE = sql.SQL("SELECT {}.all_free_pending_exists(1)").format(sql.Identifier(_CAP))


def _state(db):
    return (
        _snapshot(db),
        _tables_and_policies(db),
        db.execute(
            """SELECT oid, proowner, proacl::text, prosrc FROM pg_proc
               WHERE oid=to_regprocedure(%s)""",
            (_CAP + ".all_free_pending_exists(integer)",),
        ).fetchone(),
    )


def test_canonical_restore_transition_is_reversible_and_repeatable(restored):
    before = _state(restored)
    with pytest.raises(psycopg.errors.RaiseException, match="policy templates changed"):
        with restored.transaction():
            restored.execute(_PROBE)
    with restored.transaction(force_rollback=True):
        provision(restored)
        after = _state(restored)
        assert before[0] == after[0]
        assert before[2][:3] == after[2][:3]
        assert before[2][3] != after[2][3]
        provision(restored)
        assert _state(restored) == after
        for table in ("payment_invoices", "payment_invoice_visits"):
            assert (
                restored.execute(
                    """SELECT row_security_active(polrelid), polroles=ARRAY[current_user::regrole::oid],
                       pg_get_expr(polqual,polrelid) FROM pg_policy
                   WHERE polname='financial_fence_read' AND polrelid=%s::regclass""",
                    (f"public.{table}",),
                ).fetchall()
                == [
                    (
                        True,
                        True,
                        "((CURRENT_USER = 'km17_owner'::name) AND (pg_trigger_depth() > 0))",
                    )
                ]
            )
        restored.execute("SET LOCAL ROLE km17_app")
        assert restored.execute(_PROBE).fetchone() == (False,)
    assert _state(restored) == before


@pytest.mark.parametrize(
    "drift",
    [
        "ALTER POLICY allfree_template_insert ON public.all_free_request_lines WITH CHECK (false)",
        "ALTER POLICY allfree_template_select ON public.all_free_requests USING (false)",
        "ALTER POLICY financial_fence_read ON public.payment_invoices USING (false)",
        "CREATE POLICY synthetic_hidden ON public.payment_invoice_visits "
        "AS RESTRICTIVE FOR SELECT TO km17_owner USING (false)",
        "ALTER POLICY allfree_template_insert ON public.all_free_request_events TO PUBLIC",
        sql.SQL(
            "REVOKE EXECUTE ON FUNCTION {}.all_free_pending_exists(integer) FROM km17_app"
        ).format(sql.Identifier(_CAP)),
    ],
)
def test_refuse_drift_without_partial_repair(restored, drift):
    restored.execute(drift)
    before = _state(restored)
    with pytest.raises(RuntimeError):
        provision(restored)
    assert _state(restored) == before


def test_runtime_cannot_provision(restored):
    restored.execute("SET LOCAL ROLE km17_app")
    with pytest.raises(RuntimeError, match="dedicated restore"):
        provision(restored)

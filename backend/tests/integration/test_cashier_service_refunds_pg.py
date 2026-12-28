"""Real PostgreSQL row locks, guarded receipt storage and a restricted web role."""
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from threading import Barrier

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.models.payment import Payment, PaymentClientRequest
from app.models.visit import VisitService
from tests.integration.test_cashier_daily_currency import _daily_pg_app
from tests.integration.test_cashier_refund_idempotency import _apply_receipt_guard
from tests.integration.test_cashier_service_refunds import _intent
from tests.integration.test_staff_confirmation_guard_pg import guarded_pg  # noqa: F401


def test_guarded_postgres_line_refund_race(guarded_pg, monkeypatch):
    owner, _, ids, app, headers, schema, role, _ = _daily_pg_app(guarded_pg, monkeypatch)
    assert schema.startswith("staff_guard_") and role.startswith("staff_runtime_")
    quote = owner.dialect.identifier_preparer.quote_identifier
    qs, qr = quote(schema), quote(role)
    with owner.begin() as conn:
        _apply_receipt_guard(conn, schema)
        conn.exec_driver_sql(
            f"GRANT SELECT, UPDATE (refunded_amount, refund_reason, refunded_at, refunded_by) "
            f"ON {qs}.payments TO {qr}"
        )
        conn.exec_driver_sql(
            f"CREATE POLICY synthetic_line_refunds ON {qs}.payments FOR UPDATE TO {qr} "
            "USING (status='paid') WITH CHECK (status='paid')"
        )
        conn.exec_driver_sql(
            f"GRANT SELECT, INSERT ON {qs}.payment_client_requests TO {qr}"
        )
        conn.exec_driver_sql(
            f"GRANT USAGE ON SEQUENCE {qs}.payment_client_requests_id_seq TO {qr}"
        )
        conn.exec_driver_sql(f"ALTER TABLE {qs}.payment_client_requests ENABLE ROW LEVEL SECURITY")
        conn.exec_driver_sql(
            f"CREATE POLICY line_receipt_read ON {qs}.payment_client_requests FOR SELECT TO {qr} USING (true)"
        )
        conn.exec_driver_sql(
            f"CREATE POLICY line_receipt_create ON {qs}.payment_client_requests FOR INSERT TO {qr} "
            "WITH CHECK (endpoint='refund')"
        )

    with Session(owner) as db:
        first = db.query(VisitService).filter_by(visit_id=ids["visit"]).one()
        second = VisitService(
            visit_id=ids["visit"], service_id=first.service_id, name="SYNTHETIC second",
            qty=1, price=Decimal("6.00"), currency="UZS",
        )
        db.add(second)
        payment = db.query(Payment).filter_by(visit_id=ids["visit"]).one()
        payment.amount = Decimal("16.00")
        db.commit()
        payment_id, selected, other = payment.id, second.id, first.id
    url = f"/api/v1/cashier/payments/{payment_id}/refund"
    requests = [_intent("5.00", visit_service_id=selected) for _ in range(2)]
    barrier = Barrier(2)
    with TestClient(app) as http:
        # Browsing refund options does not take the clinician's visit lock.
        # Release it before joining the thread, even on a regression timeout.
        with ThreadPoolExecutor(max_workers=1) as reader, owner.begin() as clinician:
            clinician.exec_driver_sql(
                f"SELECT id FROM {qs}.visits WHERE id = %s FOR UPDATE", (ids["visit"],)
            ).one()
            preview = reader.submit(http.get, url + "-options", headers=headers).result(timeout=10)
        assert preview.status_code == 200, preview.text

        def refund(body):
            barrier.wait(timeout=10)
            return http.post(url, headers=headers, json=body)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(refund, requests))
        assert sorted(r.status_code for r in results) == [200, 409], [r.text for r in results]
        winner = next(i for i, r in enumerate(results) if r.status_code == 200)
        assert http.post(url, headers=headers, json=requests[winner]).json() == results[winner].json()
        limits = http.get(url + "-options", headers=headers).json()["lines"]
        assert {row["visit_service_id"]: Decimal(row["refundable_amount"]) for row in limits} == {
            selected: Decimal("1.00"), other: Decimal("10.00"),
        }
    with Session(owner) as db:
        assert db.get(Payment, payment_id).refunded_amount == Decimal("5.00")
        assert db.query(PaymentClientRequest).filter_by(endpoint="refund").count() == 1

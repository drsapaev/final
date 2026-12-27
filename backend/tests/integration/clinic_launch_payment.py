"""Cashier leg of the disposable clinic launch. The HTTP request moves the money."""

from __future__ import annotations

import re
from decimal import Decimal
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from app.models.payment import Payment, PaymentClientRequest
from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit
from app.models.user import User
from app.models.visit import Visit
from tests._pg_admin_guard import is_local_admin_dsn


def provision_payment(engine: Engine, schema: str, runtime: Engine) -> None:
    """Extend the financial runtime *only* in the isolated, migrated test database.

    Run after provision_encounter_financial_role, which supplies the financial
    SELECT/UPDATE policies and evidence reads. Full Alembic already installed
    the receipt and deposit guards. No invoice INSERT grants are changed here.
    """
    database = engine.url.database or ""
    match = re.fullmatch(r"clinic_test_launch_([0-9a-f]{12})", database)
    if (
        not match
        or schema != "public"
        or runtime.url.database != database
        or runtime.url.username != f"clinic_launch_web_{match[1]}"
        or not all(is_local_admin_dsn(str(e.url)) for e in (engine, runtime))
    ):
        raise ValueError(
            "Cashier fixture requires the local disposable launch database"
        )

    role = runtime.url.username
    grantee = engine.dialect.identifier_preparer.quote_identifier(role)
    with engine.begin() as conn:
        safe = conn.execute(
            text("""
            SELECT current_database() = :database AND NOT r.rolsuper
                AND NOT r.rolbypassrls AND r.rolcanlogin
                AND (SELECT count(*) FROM pg_catalog.pg_class c
                     WHERE c.relnamespace = 'public'::regnamespace
                       AND c.relname IN ('payments', 'payment_invoices', 'payment_client_requests')
                       AND c.relrowsecurity AND c.relowner <> r.oid) = 3
            FROM pg_catalog.pg_roles r WHERE r.rolname = :role
        """),
            {"database": database, "role": role},
        ).scalar_one_or_none()
        if safe is not True:
            raise ValueError(
                "Expected isolated non-owner runtime and migrated RLS tables"
            )

        # SQLAlchemy sends mapped nullable fields on flush, then expires and
        # reloads the payment after commit. Keep future columns out of this grant.
        fields = (
            "visit_id, amount, currency, method, status, receipt_no, note, client_request_id, "
            "provider, provider_payment_id, provider_transaction_id, payment_url, provider_data, "
            "commission, created_at, updated_at, paid_at, refunded_amount, refund_reason, "
            "refunded_at, refunded_by"
        )
        conn.exec_driver_sql(
            f"GRANT SELECT (id, {fields}), INSERT ({fields}), UPDATE (client_request_id, updated_at) "
            f"ON public.payments TO {grantee}"
        )
        conn.exec_driver_sql(
            f"CREATE POLICY launch_cashier_insert ON public.payments FOR INSERT TO {grantee} "
            "WITH CHECK (method = 'cash' AND status = 'paid' AND currency = 'UZS' "
            "AND amount > 0 AND paid_at IS NOT NULL AND provider IS NULL "
            "AND provider_payment_id IS NULL AND provider_transaction_id IS NULL "
            "AND payment_url IS NULL AND coalesce(refunded_amount, 0) = 0 "
            "AND refunded_at IS NULL AND refunded_by IS NULL AND refund_reason IS NULL)"
        )
        conn.exec_driver_sql(
            f"GRANT UPDATE (status, payment_method, paid_at) ON public.payment_invoices TO {grantee}"
        )
        receipt_fields = "client_request_id, endpoint, response_payload, request_fingerprint, created_by, created_at"
        conn.exec_driver_sql(
            f"GRANT SELECT (id, {receipt_fields}), INSERT ({receipt_fields}) "
            f"ON public.payment_client_requests TO {grantee}"
        )
        conn.exec_driver_sql(
            "GRANT USAGE ON SEQUENCE public.payments_id_seq, public.payment_client_requests_id_seq "
            f"TO {grantee}"
        )
        conn.exec_driver_sql(
            f"CREATE POLICY launch_receipt_read ON public.payment_client_requests FOR SELECT TO {grantee} "
            "USING (true)"
        )
        conn.exec_driver_sql(
            f"CREATE POLICY launch_receipt_add ON public.payment_client_requests FOR INSERT TO {grantee} "
            "WITH CHECK (endpoint = 'single' AND created_by IS NOT NULL AND request_fingerprint IS NOT NULL)"
        )


def pay_cart(send, cashier: User, cart_response: dict) -> dict:
    """Pay one new visit, replay its receipt and reject a second collection."""
    assert cashier.role == "Cashier" and cashier.is_active and not cashier.is_superuser
    assert cart_response["success"] is True and cart_response["invoice_id"] > 0
    (visit_id,) = cart_response["visit_ids"]
    total = Decimal(str(cart_response["total_amount"]))
    assert total > 0 and total == total.quantize(Decimal("0.01"))
    path = "/api/v1/cashier/payments"
    body = {
        "visit_id": visit_id,
        "amount": format(total, ".2f"),
        "received_amount": format(total, ".2f"),
        "change_due": "0.00",
        "method": "cash",
        "client_request_id": str(uuid4()),
    }
    payment = send(cashier, "POST", path, body)
    assert payment["visit_id"] == visit_id and payment["id"] > 0
    assert payment["status"] == "paid" and payment["paid_at"]
    assert payment["method"] == "cash" and payment["currency"] == "UZS"
    assert Decimal(str(payment["amount"])) == total

    # Use the cashier's receipt key, not a cached middleware response.
    replay = send(cashier, "POST", path, body, expected=(200,))
    assert replay == payment
    duplicate = send(
        cashier,
        "POST",
        path,
        {**body, "client_request_id": str(uuid4())},
        expected=(400,),
    )
    assert duplicate["detail"].startswith("Все услуги уже оплачены")
    return payment


def check_cart_payment(db: Session, cart_response: dict, payment: dict) -> None:
    """Verify committed state from an independent reader after both retries."""
    (visit_id,) = cart_response["visit_ids"]
    invoice = db.get(PaymentInvoice, cart_response["invoice_id"])
    assert invoice is not None and invoice.status == "paid" and invoice.paid_at
    assert invoice.payment_method == "cash" and invoice.currency == "UZS"
    link = db.query(PaymentInvoiceVisit).filter_by(invoice_id=invoice.id).one()
    assert link.visit_id == visit_id == payment["visit_id"]
    visit = db.get(Visit, visit_id)
    assert (
        visit is not None
        and visit.patient_id == invoice.patient_id == payment["patient_id"]
    )
    row = db.query(Payment).filter_by(visit_id=visit_id).one()
    assert row.id == payment["id"] and row.status == "paid" and row.paid_at
    assert row.method == "cash" and row.currency == invoice.currency
    assert (
        row.amount
        == link.visit_amount
        == invoice.total_amount
        == Decimal(str(cart_response["total_amount"]))
    )
    assert row.client_request_id
    anchor = (
        db.query(PaymentClientRequest)
        .filter_by(client_request_id=row.client_request_id)
        .one()
    )
    assert anchor.endpoint == "single" and anchor.request_fingerprint
    assert anchor.response_payload == payment
    actor = db.get(User, anchor.created_by)
    assert actor is not None and actor.role == "Cashier" and not actor.is_superuser

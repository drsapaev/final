"""Admission to an explicitly paid referral. A queue number is not a receipt."""

from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.models.diagnostic_study import DiagnosticReferral
from app.models.payment import Payment
from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit
from app.models.visit import Visit
from app.services.encounter_financial_fence import FinancialFenceError
from app.services.payment_invariant_service import PaymentInvariantService
from app.services.payment_refund_guard import (
    _require_visible_current_schema,
    has_external_refund,
    lock_refund_evidence,
)

_UNPAID = "Сначала полностью оплатите направление в кассе"
_UNVERIFIED = "Не удалось проверить оплату направления. Обратитесь в кассу."


def require_paid_diagnostic_referral(
    db: Session, visit_id: int | None, *, visit_service_id: int | None = None
) -> None:
    """Check receipt-backed debt under the same visit/invoice locks as cashier writes.

    A confirmed referral owns a separate visit with one billable line. Ordinary
    orders have no matching referral. A terminal execution can be addressed by
    its immutable line even when the queue entry is no longer active.
    """
    if visit_id is None and visit_service_id is None:
        return
    try:
        # Hidden referrals must never be interpreted as ordinary orders.
        _require_visible_current_schema(
            db, {"diagnostic_referrals": ("visit_id", "visit_service_id")}, _UNVERIFIED
        )
        query = db.query(DiagnosticReferral).filter(
            DiagnosticReferral.visit_id.isnot(None)
        )
        if visit_service_id is not None:
            query = query.filter_by(visit_service_id=visit_service_id)
        else:
            query = query.filter_by(visit_id=visit_id)
        referrals = query.populate_existing().limit(2).all()
        if not referrals:
            return
        if len(referrals) != 1:
            raise HTTPException(409, _UNVERIFIED)
        referral = referrals[0]
        if visit_id is not None and referral.visit_id != visit_id:
            raise HTTPException(409, _UNVERIFIED)
        visit_id = referral.visit_id
        if visit_id is None or not referral.price or referral.price <= 0:
            raise HTTPException(409, _UNVERIFIED)

        lock_refund_evidence(db)
        ledger = PaymentInvariantService(db)
        ledger.preflight_payment_groups([visit_id])
        visit = db.get(Visit, visit_id, populate_existing=True)
        if visit is None or visit.patient_id != referral.patient_id:
            raise HTTPException(409, _UNVERIFIED)

        linked = (
            db.query(PaymentInvoice, PaymentInvoiceVisit.visit_amount)
            .join(
                PaymentInvoiceVisit, PaymentInvoiceVisit.invoice_id == PaymentInvoice.id
            )
            .filter(PaymentInvoiceVisit.visit_id == visit_id)
            .populate_existing()
            .limit(2)
            .all()
        )
        if len(linked) != 1:
            raise HTTPException(409, _UNVERIFIED)
        invoice, allocation = linked[0]
        if (
            invoice.patient_id != visit.patient_id
            or invoice.currency != referral.currency
            or allocation != referral.price
            or invoice.total_amount != referral.price
        ):
            raise HTTPException(409, _UNVERIFIED)
        if invoice.status != "paid" or invoice.paid_at is None:
            raise HTTPException(409, _UNPAID)

        # A paid invoice alone cannot prove the remaining balance after refunds.
        summary = ledger.summarize_visits([visit])
        if (
            summary["payment_status"] != "paid"
            or summary["currency"] != referral.currency
            or summary["total_amount"] != referral.price
        ):
            raise HTTPException(409, _UNPAID)
        payments = db.query(Payment.id).filter(
            Payment.visit_id == visit_id, Payment.status.in_(("paid", "completed"))
        )
        if any(has_external_refund(db, payment_id) for (payment_id,) in payments):
            raise HTTPException(409, _UNVERIFIED)
    except (FinancialFenceError, DBAPIError) as exc:
        raise HTTPException(409, _UNVERIFIED) from exc

"""Service attribution for cashier refunds, stored in immutable 0132 receipts.

A visit has no allocation while an initial payment is incomplete. Only a
fully settled quote or an exact receipt for the current ledger can establish
the balance of an individual line. Never match an old refund by its amount.
"""
from __future__ import annotations

from decimal import Decimal

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models.payment import Payment, PaymentClientRequest
from app.models.visit import Visit, VisitService
from app.services.encounter_benefit_net import (
    BenefitQuoteError,
    quote_from_financial_snapshot,
    registrar_financial_snapshots,
)
from app.services.encounter_financial_fence import FinancialFenceError
from app.services.money_input import MoneyInputError, parse_money
from app.services.payment_invariant_service import PaymentInvariantService
from app.services.payment_refund_guard import (
    _require_visible_current_schema,
    has_external_refund,
)

_UNVERIFIED = "Распределение возврата по услугам требует сверки"
_ZERO = Decimal("0.00")


def refund_lines(db: Session, visit_id: int) -> dict[int, str]:
    _require_visible_current_schema(
        db, {"visit_services": ("id", "visit_id", "name")}, _UNVERIFIED
    )
    rows = db.execute(
        select(VisitService.id, VisitService.name)
        .where(VisitService.visit_id == visit_id).order_by(VisitService.id)
    )
    return {row.id: row.name for row in rows}


def outstanding_by_service(
    db: Session, visit_id: int, summary: dict, line_totals: dict[int, Decimal],
) -> dict[int, Decimal] | None:
    """Read, never infer, the unpaid part of each line of the current quote."""
    if summary["paid_amount"] == summary["total_amount"]:
        return dict.fromkeys(line_totals, _ZERO)
    if summary["paid_amount"] > summary["total_amount"]:
        return None
    receipt = _latest_receipts(db, [visit_id]).get(visit_id)
    return _matched_debts(receipt, summary, line_totals)


def _latest_receipts(db: Session, visit_ids: list[int]) -> dict[int, dict]:
    _require_visible_current_schema(
        db, {"payment_client_requests": ("id", "endpoint", "response_payload")}, _UNVERIFIED
    )
    request = PaymentClientRequest
    key = request.response_payload["line_visit_id"].as_string()
    latest = select(func.max(request.id)).where(
        request.endpoint == "refund", key.in_([str(v) for v in visit_ids])
    ).group_by(key)
    rows = db.scalars(select(request.response_payload).where(request.id.in_(latest)))
    return {int(row["line_visit_id"]): row for row in rows}


def _matched_debts(receipt: dict | None, summary: dict, line_totals: dict[int, Decimal]):
    if not isinstance(receipt, dict) or receipt.get("line_snapshot") != summary["snapshot"]:
        return None
    balances = receipt.get("line_debt")
    if not isinstance(balances, dict) or set(balances) != {str(key) for key in line_totals}:
        return None
    try:
        debts = {key: parse_money(balances[str(key)]) for key in line_totals}
    except MoneyInputError:
        return None
    if (
        sum(debts.values(), _ZERO) != summary["remaining_amount"]
        or any(debts[key] > total for key, total in line_totals.items())
    ):
        return None
    return debts


def pending_refund_debts(
    db: Session, visits: list[Visit], paid: dict[int, Decimal],
) -> dict[int, Decimal]:
    """Batch enrichment only. Never replace a group's canonical amount due."""
    if not visits:
        return {}
    ledger = PaymentInvariantService(db)
    try:
        receipts = _latest_receipts(db, [v.id for v in visits])
        if not receipts:
            return {}
        payments, unresolved = ledger._read_payment_ledger(list(receipts), require_resolved=False)
        snapshots = registrar_financial_snapshots(db, list(receipts))
    except (FinancialFenceError, BenefitQuoteError):
        return {}
    except HTTPException as exc:
        if exc.status_code != 409:
            raise
        return {}
    grouped: dict[int, list] = {}
    for payment in payments:
        grouped.setdefault(payment.visit_id, []).append(payment)
    result = {}
    for visit in visits:
        if visit.id not in receipts or visit.id in unresolved:
            continue
        try:
            summary = ledger._summarize_visits(
                [visit], grouped.get(visit.id, []), snapshots=snapshots
            )
            if summary["paid_amount"] != paid.get(visit.id, _ZERO):
                continue
            quote = quote_from_financial_snapshot(snapshots[visit.id], visit_id=visit.id)
            debts = _matched_debts(receipts[visit.id], summary, quote.line_totals)
            if debts:
                result.update({key: value for key, value in debts.items() if value > 0})
        except HTTPException as exc:
            if exc.status_code != 409:
                raise
    return result


def service_balances(db: Session, visit: Visit, payment: Payment, names: dict[int, str]):
    ledger = PaymentInvariantService(db)
    quote = ledger.compute_visit_quote(visit)
    totals = dict(quote.line_totals)
    if totals.keys() != names.keys() or quote.currency != payment.currency:
        raise HTTPException(409, _UNVERIFIED)
    summary = ledger.summarize_visits([visit])
    payment_ids = db.scalars(select(Payment.id).where(Payment.visit_id == visit.id))
    if any(has_external_refund(db, key) for key in payment_ids if key != payment.id):
        raise HTTPException(409, _UNVERIFIED)
    return totals, outstanding_by_service(db, visit.id, summary, totals)


def refund_options(db: Session, visit: Visit, payment: Payment) -> dict:
    limit = payment.amount - (payment.refunded_amount or _ZERO)
    names = refund_lines(db, visit.id)
    items = []
    if len(names) > 1:
        totals, debts = service_balances(db, visit, payment, names)
        if debts is not None:
            items = [
                {
                    "visit_service_id": key,
                    "name": name,
                    "line_total": totals[key],
                    "refundable_amount": min(limit, totals[key] - debts[key]),
                }
                for key, name in names.items()
            ]
    return {
        "payment_id": payment.id, "remaining_amount": limit, "lines": items,
        "requires_selection": len(names) > 1,
    }


def prepare_refund(
    db: Session, visit: Visit, payment: Payment, amount: Decimal, *,
    visit_service_id: int | None, whole_remaining: bool,
) -> dict[int, Decimal] | None:
    """The caller holds the visit and payment locks through receipt commit."""
    if whole_remaining:
        if visit_service_id is not None or amount != payment.amount - (payment.refunded_amount or _ZERO):
            raise HTTPException(409, "Проверьте остаток платежа перед полным возвратом")
        return None
    names = refund_lines(db, visit.id)
    if visit_service_id is None:
        if len(names) > 1:
            raise HTTPException(409, "Выберите услугу или весь остаток платежа")
        return None
    if visit_service_id not in names:
        raise HTTPException(409, "Услуга не входит в этот визит")
    totals, debts = service_balances(db, visit, payment, names)
    if debts is None:
        raise HTTPException(409, _UNVERIFIED)
    debts[visit_service_id] += amount
    if debts[visit_service_id] > totals[visit_service_id]:
        raise HTTPException(409, "Сумма превышает остаток по выбранной услуге")
    return debts


def service_receipt(db: Session, visit: Visit, debts: dict[int, Decimal]) -> dict:
    """Bind the post-refund balances to the authoritative quote and all payments."""
    summary = PaymentInvariantService(db).summarize_visits([visit])
    if summary["remaining_amount"] != sum(debts.values(), _ZERO):
        raise HTTPException(409, _UNVERIFIED)
    return {
        "line_visit_id": str(visit.id),
        "line_snapshot": summary["snapshot"],
        "line_debt": {str(key): format(value, "f") for key, value in debts.items()},
    }

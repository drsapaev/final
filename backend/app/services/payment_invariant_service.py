"""PaymentInvariantService — single source of truth for payment creation.

Split from VisitLifecycleService (Issue #06 Phase 2) per reviewer
direction: the original 430-line service was becoming a god service
that owned both visit lifecycle transitions AND payment creation.
The two concerns have different invariants and should be separated.

This service owns:
- Payment row creation with race-condition protection.
- Visit total cost calculation.
- Paid amount aggregation.
- Pre-flight check: is a new payment allowed for this visit?

This service does NOT own:
- Visit status transitions → VisitLifecycleService.
- Refund logic → stays in cashier/_payments.py:refund_payment (has atomic SQL guard).
- Payment provider webhooks → ProviderWebhookService (already has with_for_update + state machine).
- Notifications → stays in _emit_payment_notification().
- Audit log → future AuditService (H-5).

Architecture::

    ┌─────────────────────────────┐
    │   PaymentInvariantService   │
    │   (single source of truth   │
    │    for payment creation)    │
    └──────────────┬──────────────┘
                   │
       ┌───────────┼───────────┐
       ↓           ↓           ↓
   create_payment  mark_paid  payment_create_service
       │           │           │
       └───────────┼───────────┘
                   ↓
        with_for_update() on Visit row
                   +
        paid_amount vs total_cost check
                   +
        overpayment-as-deposit policy
                   +
        IntegrityError defense-in-depth

Concurrency model
-----------------
All payment creation acquires ``SELECT ... FOR UPDATE`` on the parent
Visit row. This serializes concurrent payment attempts on the same
visit:

    Request A: lock Visit → paid_amount = 0 → create payment → commit
    Request B: blocks on lock → paid_amount = 10000 → reject (400)

This works across DIFFERENT endpoints (create_payment + mark_visit_as_paid)
because they both acquire the same row lock. See Issue #02 Level C
mixed-path concurrency tests.

Overpayment policy
------------------
The clinic allows overpayment as an "advance / deposit" — a patient
can pay 15000 for a 10000 visit, with the excess recorded for future
use. This is logged at WARNING level for audit.

P1-1 (post-merge stabilization): the overpayment/deposit policy is an
explicit business decision (Option A). ``Payment.amount`` MAY exceed
``Visit.total_cost``. The overpayment is treated as a patient
deposit/advance.

Business policy nuance (verified by regression tests):
- Overpayment IS allowed when ``remaining_debt > 0`` (a partial payment
  that exceeds the remaining debt is accepted as deposit).
- Overpayment is NOT allowed when ``remaining_debt <= 0`` (visit already
  fully paid → further payments rejected with 400 "Все услуги уже
  оплачены" to prevent accidental double-payment).

This means grouped payments use the same overpayment/deposit policy as
individual payments. A stale allocation (visit fully paid by a concurrent
transaction between allocation calculation and FOR UPDATE lock) is
rejected, not accepted as an additional deposit — the "already fully
paid" check fires before the overpayment-as-deposit policy.

See: tests/regression/test_p1_1_overpayment_policy.py

The ``allow_overpayment`` parameter (default True) can be set to False
by callers that want to reject overpayment (e.g. a strict mode where
only exact amounts are accepted).
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation, localcontext
from itertools import groupby
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import ColumnElement, Select, or_, select
from sqlalchemy.engine import Row
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.orm import Session

from app.models.payment import Payment, PaymentVisit
from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit
from app.models.provider_attempt import ProviderActiveVisitReservation
from app.models.refund_deposit import (
    DepositTransaction,
    DepositTransactionType,
    RefundRequest,
    RefundRequestStatus,
)
from app.models.visit import Visit
from app.services.all_free_approval import (
    ALL_FREE_DECISION_REQUIRED,
    awaits_all_free_decision,
)
from app.services.all_free_guard import AllFreeGuardError
from app.services.encounter_financial_fence import (
    FinancialFenceError,
    LockedPaymentRecord,
    _financial_schema,
    _verify_complete_backend_reads,
    load_payment_group,
    load_payment_visit,
    preflight_payment_groups,
    preflight_payment_record,
    require_preflighted_payment_visits,
)
from app.services.payment_refund_guard import (
    CASHIER_IMMEDIATE_PAID_METHODS,
    _require_clear_debit_history,
)

logger = logging.getLogger(__name__)
PAYMENT_RECONCILIATION_REQUIRED = "reconciliation_required"


class PaymentInvariantError(Exception):
    """Base exception for PaymentInvariantService domain errors."""


class PaymentCurrencyMismatch(HTTPException):
    """A proven visit currency differs from the requested currency."""


class PaymentInvariantService:
    """Single source of truth for cashier-initiated payment creation.

    All endpoints that create Payment rows must go through this service.
    This prevents the H-4 coverage gap from recurring — where
    ``create_payment`` was protected but ``mark_visit_as_paid`` created
    payments directly without a lock.
    """

    def __init__(self, db: Session) -> None:
        self.db = db

    def preflight_payment_groups(self, visit_ids: list[int]) -> tuple[int, ...]:
        """Check every affected group before payment writes or visit locks."""
        try:
            return preflight_payment_groups(self.db, visit_ids)
        except FinancialFenceError as exc:
            # A grouped caller may have already flushed earlier legs. Never
            # leave a partially guarded financial transaction commit-able.
            self.db.rollback()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except AllFreeGuardError:
            self.db.rollback()
            raise
        except DBAPIError as exc:
            sqlstate = getattr(exc.orig, "sqlstate", None) or getattr(
                exc.orig, "pgcode", None
            )
            if sqlstate != "55P03":
                raise
            self.db.rollback()
            raise HTTPException(
                status_code=409, detail="Обращение занято, повторите оплату"
            ) from exc

    def preflight_new_payment(self, visit_ids: list[int]) -> None:
        """Check settlement evidence before any new collection."""
        # Use the entire just-verified closure, not just the requested leg.
        # Re-entering preflight here would immediately repeat the same group
        # and mutex checks while every other cashier is waiting on that row.
        locked_ids = self.preflight_payment_groups(visit_ids)
        try:
            schema = (
                _financial_schema(self.db)
                if self.db.get_bind().dialect.name == "postgresql"
                else None
            )
            _require_clear_debit_history(self.db, locked_ids, schema)
        except FinancialFenceError as exc:
            self.db.rollback()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except DBAPIError as exc:
            self.db.rollback()
            sqlstate = getattr(exc.orig, "sqlstate", None) or getattr(
                exc.orig, "pgcode", None
            )
            if sqlstate not in {"42501", "55P03"}:
                raise
            raise HTTPException(
                status_code=409,
                detail="История списаний с депозита временно недоступна",
            ) from None

    def preflight_payment_record(self, payment_id: int) -> LockedPaymentRecord:
        """Acquire and verify all PaymentVisit links before staff mutation."""
        try:
            return preflight_payment_record(self.db, payment_id)
        except FinancialFenceError as exc:
            self.db.rollback()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except AllFreeGuardError:
            self.db.rollback()
            raise
        except DBAPIError as exc:
            sqlstate = getattr(exc.orig, "sqlstate", None) or getattr(
                exc.orig, "pgcode", None
            )
            if sqlstate != "55P03":
                raise
            self.db.rollback()
            raise HTTPException(
                status_code=409, detail="Обращение занято, повторите оплату"
            ) from exc

    # ─── Visit loading + locking ──────────────────────────────────────

    def _load_visit_for_update(self, visit_id: int) -> Visit:
        """Load a visit under the group lock or acquire its row lock.

        This serializes concurrent payment creation attempts on the
        same visit. The lock is held until the current transaction
        commits or rolls back.

        Raises:
            HTTPException: 404 if the visit does not exist.
        """
        visit = load_payment_visit(self.db, visit_id)
        if not visit:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Visit {visit_id} not found",
            )
        return visit

    def lock_visit_for_payment_change(self, visit_id: int) -> Visit:
        """Acquire the canonical visit lock before mutating its payment ledger."""
        visit = self._load_visit_for_update(visit_id)
        self.assert_no_processing_invoice_reservation([visit_id])
        return visit

    @staticmethod
    def assert_all_free_decided(visits: Iterable[Visit]) -> None:
        """Check approval while the payment caller holds the visit locks."""
        if any(awaits_all_free_decision(visit) for visit in visits):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=ALL_FREE_DECISION_REQUIRED,
            )

    def assert_no_processing_invoice_reservation(
        self,
        visit_ids: list[int],
        *,
        exclude_invoice_id: int | None = None,
    ) -> None:
        """Reject ledger changes reserved by an in-flight invoice checkout.

        Callers must lock the visits first. The additional invoice lock follows
        the shared visit -> invoice order used by cashier and registrar payment
        commands, so provider settlement and counter payments cannot cross.
        """
        query = (
            self.db.query(PaymentInvoice)
            .join(
                PaymentInvoiceVisit,
                PaymentInvoiceVisit.invoice_id == PaymentInvoice.id,
            )
            .filter(
                PaymentInvoiceVisit.visit_id.in_(set(visit_ids)),
                PaymentInvoice.status == "processing",
            )
        )
        if exclude_invoice_id is not None:
            query = query.filter(PaymentInvoice.id != exclude_invoice_id)
        reservation = (
            query.order_by(PaymentInvoice.id).with_for_update(of=PaymentInvoice).first()
        )
        if reservation is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "reason": "invoice_payment_in_progress",
                    "message": (
                        "По визиту уже обрабатывается онлайн-оплата. "
                        "Обновите данные платежа перед изменением расчёта."
                    ),
                },
            )

    # ─── Calculations (single source of truth — remove duplication) ───

    @staticmethod
    def _compute_unadjusted_total(
        visit: Visit, *, empty_services: bool = False
    ) -> Decimal:
        with localcontext() as context:
            context.prec = 40
            return PaymentInvariantService._compute_unadjusted_total_inner(
                visit, empty_services=empty_services
            )

    @staticmethod
    def _compute_unadjusted_total_inner(
        visit: Visit, *, empty_services: bool = False
    ) -> Decimal:
        """Validate a legacy, unadjusted in-memory amount.

        This is the canonical implementation — replaces the duplicated
        ``_cashier_visit_total_amount`` in ``cashier/_helpers.py`` and
        the duplicated ``_compute_visit_total_cost`` that was in
        ``VisitLifecycleService``.

        Logic:
        1. Sum ``price * qty`` for all VisitService rows attached to the visit.
        2. Only when no service rows exist, fall back to ``visit.total_price``.
        3. If that is also empty, fall back to ``visit.total_amount``.
        4. If all are empty, return Decimal("0").
        """

        def checked_money(value: Any) -> Decimal:
            try:
                if value is None or isinstance(value, bool):
                    raise ValueError
                amount = Decimal(str(value))
                if (
                    not amount.is_finite()
                    or amount < 0
                    or amount > Decimal("9999999999.99")
                    or amount != amount.quantize(Decimal("0.01"))
                ):
                    raise ValueError
                return amount
            except (ArithmeticError, ValueError, TypeError, InvalidOperation) as exc:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Стоимость услуг визита требует проверки",
                ) from exc

        services = None if empty_services else getattr(visit, "services", None)
        if services:
            total = Decimal("0.00")
            for line in services:
                price = checked_money(getattr(line, "price", None))
                qty = getattr(line, "qty", None)
                if type(qty) is not int or not 0 < qty <= 2147483647:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Количество услуг визита требует проверки",
                    )
                total += price * qty
                if total > Decimal("9999999999.99"):
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Стоимость услуг визита превышает допустимую сумму",
                    )
            return total

        # Legacy amount fields are consulted only when there are no lines.
        for attribute in ("total_price", "total_amount"):
            value = getattr(visit, attribute, None)
            if value is not None:
                amount = checked_money(value)
                if amount:
                    return amount
        return Decimal("0.00")

    def compute_visit_quote(self, visit: Visit):
        return self._visit_quote(visit)

    @staticmethod
    def _quote_context(visit: Visit):
        return (
            getattr(visit, "patient_id", None),
            getattr(visit, "encounter_id", None),
            getattr(visit, "confirmation_context_epoch", None),
        )

    def _visit_quote(self, visit: Visit, *, snapshots=None):
        """Read one complete benefit-aware snapshot with exact line totals.

        Each line total is an aggregate over quantity, so callers must not
        derive a rounded unit price from it. ``currency=None`` means unknown,
        not a default: currency-sensitive callers must refuse it or use an
        explicit audited reconciliation. Financial writes still require their
        separate group preflight and locks.
        """
        from app.services.encounter_benefit_net import (
            BenefitQuoteError,
            BenefitVisitQuote,
            visit_financial_quote,
        )

        visit_id = getattr(visit, "id", None)
        if self.db is None or type(visit_id) is not int or visit_id <= 0:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Стоимость визита требует проверки",
            )
        # SQLite refreshes objects in the identity map while building its
        # snapshot. Preserve the caller's context before that refresh.
        original_identity = self._quote_context(visit)
        try:
            if snapshots is None:
                quote = visit_financial_quote(self.db, visit_id)
            else:
                from app.services.encounter_benefit_net import (
                    quote_from_financial_snapshot,
                )

                quote = quote_from_financial_snapshot(
                    snapshots.get(visit_id), visit_id=visit_id
                )
        except BenefitQuoteError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Стоимость визита требует проверки",
            ) from exc
        if original_identity != (
            quote.patient_id,
            quote.encounter_id,
            quote.visit_context_epoch,
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="Контекст визита изменился"
            )
        if not quote.line_totals:
            # The canonical Visit model has no persisted total columns. Keep
            # the pre-existing legacy in-memory fallback only when the shared
            # snapshot proved there are no service rows for this visit.
            legacy_total = self._compute_unadjusted_total(visit, empty_services=True)
            if legacy_total:
                if quote.has_benefit:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Стоимость визита требует проверки",
                    )
                return BenefitVisitQuote(
                    legacy_total,
                    quote.line_totals,
                    patient_id=quote.patient_id,
                    encounter_id=quote.encounter_id,
                    visit_context_epoch=quote.visit_context_epoch,
                    snapshot_digest=quote.snapshot_digest,
                    currency=quote.currency,
                )
        return quote

    def compute_total_cost(self, visit: Visit) -> Decimal:
        """Return the exact total from the benefit-aware Visit quote."""
        return self.compute_visit_quote(visit).total

    def _batch_quote_snapshots(self, visits: list[Visit]) -> dict[int, dict]:
        from app.services.encounter_benefit_net import (
            BenefitQuoteError,
            registrar_financial_snapshots,
        )

        # SQLite can refresh the entire encounter while reading the first
        # snapshot. Verify every original context before using refreshed rows.
        contexts = [self._quote_context(visit) for visit in visits]
        try:
            snapshots = registrar_financial_snapshots(self.db, [v.id for v in visits])
        except BenefitQuoteError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Стоимость визита требует проверки",
            ) from exc
        if contexts != [self._quote_context(visit) for visit in visits]:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="Контекст визита изменился"
            )
        return snapshots

    def compute_visit_totals(self, visits: list[Visit]) -> dict[int, Decimal]:
        """Quote a worklist with the same validation as one authorized visit."""
        snapshots = self._batch_quote_snapshots(visits)
        return {v.id: self._visit_quote(v, snapshots=snapshots).total for v in visits}

    def _require_payment_currency(self, visit: Visit, currency: str):
        """Bind a payment to the proven quote and all linked ledger currencies.

        The caller must already hold the full payment-group preflight locks.
        Unknown historic currencies need audited reconciliation; no currency
        is inferred from today's catalog or silently converted.
        """
        quote = self.compute_visit_quote(visit)
        if type(currency) is not str or quote.currency is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Валюта визита требует сверки",
            )
        if currency != quote.currency:
            raise PaymentCurrencyMismatch(
                status_code=status.HTTP_409_CONFLICT,
                detail="Валюта визита требует сверки",
            )
        mismatch_invoice = (
            select(PaymentInvoice.id)
            .join(
                PaymentInvoiceVisit, PaymentInvoiceVisit.invoice_id == PaymentInvoice.id
            )
            .where(
                PaymentInvoiceVisit.visit_id == visit.id,
                or_(
                    PaymentInvoice.currency.is_(None),
                    PaymentInvoice.currency != currency,
                ),
            )
        )
        if self._has_payment_or_related_row(
            (visit.id,),
            or_(Payment.currency.is_(None), Payment.currency != currency),
            mismatch_invoice,
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Валюта платежной истории требует сверки",
            )
        return quote

    def _has_payment_or_related_row(
        self,
        visit_ids: Sequence[int],
        predicate: ColumnElement[bool],
        related: Select[tuple[int]],
    ) -> bool:
        # Separate indexable paths for direct and allocated payments. A receipt
        # can match both. We only need the first hit in this locked snapshot.
        matching = select(Payment.id).where(predicate)
        direct = matching.where(Payment.visit_id.in_(visit_ids))
        linked = matching.join(
            PaymentVisit, PaymentVisit.payment_id == Payment.id
        ).where(PaymentVisit.visit_id.in_(visit_ids))
        statement = related.union_all(direct, linked).limit(1)
        return self.db.execute(statement).first() is not None

    def _has_unresolved_payment_intent(self, visit_id: int) -> bool:
        return self._has_unresolved_payment_intents((visit_id,))

    def _has_unresolved_payment_intents(self, visit_ids: Sequence[int]) -> bool:
        # The caller owns the Visit locks and has verified full RLS visibility.
        # The reservation's non-deferrable Visit FK prevents a concurrent
        # insertion from passing those locks until this transaction finishes.
        reservations = select(ProviderActiveVisitReservation.visit_id).where(
            ProviderActiveVisitReservation.visit_id.in_(visit_ids)
        )
        return self._has_payment_or_related_row(
            visit_ids,
            or_(
                Payment.status.in_(["pending", "processing"]),
                (Payment.status == "failed") & Payment.provider_payment_id.is_not(None),
            ),
            reservations,
        )

    def assert_no_unresolved_payment_intent(self, visit_id: int) -> None:
        """Reject manual settlement while any locked closure Visit has an intent."""
        try:
            visit_ids = require_preflighted_payment_visits(self.db, visit_id)
            if self._has_unresolved_payment_intents(visit_ids):
                raise FinancialFenceError(
                    "Существующая попытка оплаты требует проверки"
                )
        except FinancialFenceError as exc:
            self.db.rollback()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except DBAPIError as exc:
            sqlstate = getattr(exc.orig, "sqlstate", None) or getattr(
                exc.orig, "pgcode", None
            )
            if sqlstate != "55P03":
                raise
            self.db.rollback()
            raise HTTPException(
                status_code=409, detail="Обращение занято, повторите оплату"
            ) from exc

    def compute_paid_amount(self, visit_id: int) -> Decimal:
        """Compute the total paid amount for a visit.

        Sums the unrefunded portion of all ``paid`` and ``completed``
        payments. This is the canonical implementation — replaces the duplicated
        ``_cashier_paid_amounts_by_visit_id`` in ``cashier/_helpers.py``.
        """
        return self.compute_net_paid_amounts_by_visit_id([visit_id])[visit_id]

    def compute_net_paid_amounts_by_visit_id(
        self, visit_ids: list[int]
    ) -> dict[int, Decimal]:
        """Compute net settled amounts for many visits in one query.

        Batch counterpart of ``compute_paid_amount``: sums the unrefunded
        portion (``max(amount - refunded_amount, 0)``) of ``paid`` and
        ``completed`` payments per visit. Readers that display outstanding
        debt for many visits (cashier pending list, cashier stats, grouped
        payment allocation) must use this method instead of re-implementing
        a gross ``Payment.amount`` sum that ignores refunds (CSH-FE-028).
        """
        if not visit_ids:
            return {}
        payments, _ = self._read_payment_ledger(visit_ids)
        net_by_visit: dict[int, Decimal] = dict.fromkeys(visit_ids, Decimal("0"))
        for payment in payments:
            if payment.status in {"paid", "completed"}:
                net_by_visit[payment.visit_id] += self._net_settled_amount(payment)
        return net_by_visit

    def compute_completed_refunds_by_payment_id(
        self, payment_ids: list[int]
    ) -> dict[int, Decimal]:
        """Completed refunds recorded OUTSIDE ``Payment.refunded_amount``.

        CSH-FE-036 (#3830 review follow-up): the force-majeure refund
        channels return money without ever touching the payment column —

        * a deposit credit inserts a ``DepositTransaction`` CREDIT row tied
          to the payment (the patient balance rises immediately, so the
          refund is completed by construction);
        * a bank claim is money-returned only at
          ``RefundRequest.status == 'completed'`` — ``pending`` / ``approved``
          / ``processing`` have not sent anything yet and must not reduce
          net receipts.

        The two force-majeure channels are mutually exclusive per payment
        (``payment_refund_claims``, migrations 0087/0088) and disjoint from
        direct cashier refunds, which only ever write
        ``Payment.refunded_amount`` — so per-channel sums cannot double count
        one money movement. Callers must still cap the result at
        ``amount - refunded_amount`` per payment: an over-refunded payment
        cannot produce negative net receipts (parity with
        ``_net_settled_amount``).
        """
        if not payment_ids:
            return {}
        completed: dict[int, Decimal] = {}

        deposit_credits = (
            self.db.query(DepositTransaction)
            .filter(
                DepositTransaction.payment_id.in_(list(payment_ids)),
                DepositTransaction.transaction_type
                == DepositTransactionType.CREDIT.value,
            )
            .all()
        )
        for credit in deposit_credits:
            if credit.payment_id is None:
                continue
            completed[credit.payment_id] = completed.get(
                credit.payment_id, Decimal("0")
            ) + Decimal(str(credit.amount or 0))

        completed_requests = (
            self.db.query(RefundRequest)
            .filter(
                RefundRequest.payment_id.in_(list(payment_ids)),
                RefundRequest.status == RefundRequestStatus.COMPLETED.value,
            )
            .all()
        )
        for request in completed_requests:
            if request.payment_id is None:
                continue
            completed[request.payment_id] = completed.get(
                request.payment_id, Decimal("0")
            ) + Decimal(str(request.refund_amount or 0))

        return completed

    @staticmethod
    def _net_settled_amount(payment: Row) -> Decimal:
        """Return money still settled after partial or full refunds."""
        amount = Decimal(str(payment.amount or 0))
        refunded = Decimal(str(payment.refunded_amount or 0))
        return max(amount - refunded, Decimal("0"))

    def _require_complete_payment_ledger(self) -> None:
        if self.db.get_bind().dialect.name == "postgresql":
            try:
                _verify_complete_backend_reads(self.db, _financial_schema(self.db))
            except FinancialFenceError as exc:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT, detail=str(exc)
                ) from exc

    def _read_payment_ledger(
        self,
        visit_ids: list[int],
        *,
        require_resolved: bool = True,
    ) -> tuple[list[Row], set[int]]:
        """Read receipts and their complete allocation links in one snapshot."""
        if not visit_ids:
            return [], set()
        self._require_complete_payment_ledger()
        requested = set(visit_ids)
        linked_payment_ids = select(PaymentVisit.payment_id).where(
            PaymentVisit.visit_id.in_(requested)
        )
        rows = (
            self.db.query(
                Payment.id,
                Payment.visit_id,
                Payment.amount,
                Payment.status,
                Payment.refunded_amount,
                Payment.currency,
                Payment.method,
                PaymentVisit.visit_id.label("linked_visit_id"),
                PaymentVisit.amount.label("linked_amount"),
            )
            .outerjoin(PaymentVisit, PaymentVisit.payment_id == Payment.id)
            .filter(
                or_(Payment.visit_id.in_(requested), Payment.id.in_(linked_payment_ids))
            )
            .order_by(Payment.id, PaymentVisit.id)
            .all()
        )
        direct_payments: list[Row] = []
        unresolved: set[int] = set()
        for _, entries in groupby(rows, key=lambda row: row.id):
            links = list(entries)
            payment = links[0]
            if payment.visit_id in requested:
                direct_payments.append(payment)
            # A complete same-visit mirror is equivalent to the direct row.
            # Other legacy allocations need reconciliation before they affect debt.
            if (
                payment.status in {"paid", "completed"}
                and payment.linked_visit_id is not None
                and (
                    len(links) != 1
                    or payment.linked_visit_id != payment.visit_id
                    or payment.linked_amount != payment.amount
                )
            ):
                unresolved.add(payment.visit_id)
                unresolved.update(link.linked_visit_id for link in links)
        unresolved.intersection_update(requested)
        if unresolved and require_resolved:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Распределение платежей требует сверки",
            )
        return direct_payments, unresolved

    def recorded_payment_states(
        self,
        visits: list[Visit],
        *,
        balances: dict | None = None,
        batch_receipts: bool = False,
    ) -> dict[int, tuple[str, str | None]]:
        """Project receipt states and optionally fill a fresh map of verified balances."""
        if balances is not None:
            balances.clear()
        reconciliation = (PAYMENT_RECONCILIATION_REQUIRED, None)
        try:
            payments, unresolved = self._read_payment_ledger(
                [visit.id for visit in visits],
                require_resolved=False,
            )
        except HTTPException as exc:
            if exc.status_code != status.HTTP_409_CONFLICT:
                raise
            return dict.fromkeys((visit.id for visit in visits), reconciliation)

        payments_by_visit: dict[int, list[Row]] = {}
        for payment in payments:
            payments_by_visit.setdefault(payment.visit_id, []).append(payment)

        from app.services.encounter_benefit_net import (
            BenefitQuoteError,
            registrar_financial_snapshots,
        )

        states = dict.fromkeys(unresolved, reconciliation)
        snapshots = None
        if balances is not None or batch_receipts:
            # A receipt-only page needs the same protected quote for paid
            # rows, but should neither fetch nor return unneeded balances.
            quote_ids = [
                visit.id
                for visit in visits
                if balances is not None
                or (visit.id in payments_by_visit and visit.id not in unresolved)
            ]
            try:
                snapshots = registrar_financial_snapshots(self.db, quote_ids)
            except BenefitQuoteError:
                return dict.fromkeys(set(quote_ids).union(unresolved), reconciliation)
        for visit in visits:
            visit_payments = payments_by_visit.get(visit.id)
            if visit.id in unresolved or (not visit_payments and balances is None):
                continue
            try:
                summary = self._summarize_visits(
                    [visit], visit_payments or [], snapshots=snapshots
                )
                row = summary["visits"][0]
                if balances is not None and summary["currency"]:
                    balances[visit.id] = {
                        "balance_visit_id": visit.id,
                        "currency": summary["currency"],
                        **{
                            key: str(row[key])
                            for key in (
                                "total_amount",
                                "paid_amount",
                                "remaining_amount",
                            )
                        },
                    }
                if visit_payments:
                    states[visit.id] = (row["payment_status"], row["payment_type"])
            except HTTPException as exc:
                if exc.status_code != status.HTTP_409_CONFLICT:
                    raise
                states[visit.id] = reconciliation
        return states

    def summarize_visits(self, visits: list[Visit]) -> dict[str, Any]:
        """Read receipt-backed balances using the same totals as payment creation.

        A snapshot identifies the displayed financial state. Submitting it
        while holding the visit locks detects changes since the preview.
        """
        ordered_visits = sorted(visits, key=lambda visit: visit.id)
        payments, _ = self._read_payment_ledger([visit.id for visit in ordered_visits])
        # Verify the quote capability once per group, never once per transaction.
        # A later invoice reconciliation must read fresh evidence after staging.
        snapshots = (
            self._batch_quote_snapshots(ordered_visits) if len(ordered_visits) > 1 else None
        )
        return self._summarize_visits(ordered_visits, payments, snapshots=snapshots)

    def _summarize_visits(
        self, visits: list[Visit], payments: Sequence[Row], *, snapshots=None
    ) -> dict[str, Any]:
        settled_by_visit: dict[int, list[Row]] = {}
        for payment in payments:
            if payment.status in {"paid", "completed"}:
                settled_by_visit.setdefault(payment.visit_id, []).append(payment)

        rows = []
        currencies: set[str] = set()
        quote_contexts = []
        for visit in visits:
            quote = (
                self.compute_visit_quote(visit)
                if snapshots is None
                else self._visit_quote(visit, snapshots=snapshots)
            )
            total = quote.total
            quote_contexts.append((visit.id, quote.snapshot_digest))
            settled = settled_by_visit.get(visit.id, [])
            if quote.currency is None and (quote.line_totals or total or settled):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Валюта визита требует сверки",
                )
            if quote.currency is not None:
                currencies.add(quote.currency)
                if any(payment.currency != quote.currency for payment in settled):
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Валюта платежа требует сверки",
                    )
            paid = sum(
                (self._net_settled_amount(payment) for payment in settled),
                Decimal("0"),
            )
            remaining = max(total - paid, Decimal("0"))
            rows.append(
                {
                    "visit_id": visit.id,
                    "total_amount": total,
                    "paid_amount": paid,
                    "remaining_amount": remaining,
                    "payment_status": (
                        "paid"
                        if (total > 0 or paid > 0) and remaining == 0
                        else ("partial" if paid > 0 else "pending")
                    ),
                    "payment_type": settled[-1].method if settled else None,
                }
            )
        if len(currencies) > 1:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Визиты в разных валютах требуют сверки",
            )
        total = sum((row["total_amount"] for row in rows), Decimal("0"))
        paid = sum((row["paid_amount"] for row in rows), Decimal("0"))
        remaining = sum((row["remaining_amount"] for row in rows), Decimal("0"))
        ledger = {
            "visits": rows,
            "quote_contexts": quote_contexts,
            "payments": [
                (
                    p.id,
                    p.visit_id,
                    p.amount,
                    p.status,
                    p.refunded_amount,
                    p.currency,
                    p.method,
                )
                for p in payments
            ],
        }
        snapshot = hashlib.sha256(
            json.dumps(ledger, sort_keys=True, default=str).encode()
        ).hexdigest()
        return {
            "total_amount": total,
            "paid_amount": paid,
            "remaining_amount": remaining,
            "currency": next(iter(currencies)) if currencies else None,
            "payment_status": (
                "paid"
                if (total > 0 or paid > 0) and remaining == 0
                else ("partial" if paid > 0 else "pending")
            ),
            "can_pay": remaining > 0,
            "snapshot": snapshot,
            "visits": rows,
        }

    def synchronize_linked_invoices(
        self,
        *,
        visit_id: int,
        payment_method: str | None = None,
    ) -> None:
        """Keep linked invoice status consistent with receipt-backed debt."""
        self.synchronize_invoices_for_visits(
            visit_ids=[visit_id], payment_method=payment_method
        )

    def synchronize_invoices_for_visits(
        self,
        *,
        visit_ids: Sequence[int],
        payment_method: str | None = None,
    ) -> None:
        """Lock each linked invoice once, in ID order, after staging all receipts."""
        if not visit_ids:
            return
        # The financial preflight verifies link visibility. An UPDATE policy
        # can still hide a readable invoice from the runtime role's row lock.
        invoice_ids = [
            invoice_id
            for (invoice_id,) in self.db.query(PaymentInvoiceVisit.invoice_id)
            .filter(PaymentInvoiceVisit.visit_id.in_(visit_ids))
            .distinct()
            .order_by(PaymentInvoiceVisit.invoice_id)
            .all()
        ]
        if not invoice_ids:
            return
        invoices = (
            self.db.query(PaymentInvoice)
            .filter(PaymentInvoice.id.in_(invoice_ids))
            .order_by(PaymentInvoice.id)
            .with_for_update(of=PaymentInvoice)
            .populate_existing()
            .all()
        )
        if [invoice.id for invoice in invoices] != invoice_ids:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Не удалось заблокировать все связанные счета",
            )
        for invoice in invoices:
            if invoice.status not in {"pending", "processing", "paid"}:
                continue

            visits = [item.visit for item in invoice.visits]
            if not visits:
                continue

            remaining = self.summarize_visits(visits)["remaining_amount"]
            if remaining == 0:
                if invoice.status in {"pending", "processing"}:
                    invoice.status = "paid"
                    invoice.payment_method = payment_method or invoice.payment_method
                    invoice.paid_at = datetime.now(UTC)
            elif invoice.status == "paid":
                invoice.status = "pending"
                invoice.paid_at = None

    def receive_grouped_payment(
        self,
        *,
        visit_ids: list[int],
        amount: Decimal | None,
        method: str,
        current_user: Any,
        snapshot: str | None = None,
    ) -> tuple[list[Visit], list[Payment], dict[str, Any]]:
        """Allocate one receipt amount to existing debt; caller owns commit.

        Lock the complete visit set in ID order before reading balances. The
        allocation order is oldest visit first, matching cashier group payments.
        """
        self.preflight_payment_groups(visit_ids)
        visits = load_payment_group(self.db, set(visit_ids))
        if not visits or len(visits) != len(set(visit_ids)):
            raise HTTPException(404, "Visits not found")
        if len({visit.patient_id for visit in visits}) != 1:
            raise HTTPException(400, "Payment requires visits from exactly one patient")
        self.assert_all_free_decided(visits)
        before = self.summarize_visits(visits)
        if snapshot is not None and snapshot != before["snapshot"]:
            raise HTTPException(
                409,
                "Суммы изменились. Обновите данные оплаты перед следующим платежом.",
            )
        amount = before["remaining_amount"] if amount is None else amount
        if amount < 0 or amount > before["remaining_amount"]:
            raise HTTPException(400, "Сумма превышает остаток долга")
        if amount == 0:
            return visits, [], before
        balances = {
            row["visit_id"]: row["remaining_amount"] for row in before["visits"]
        }
        payments = []
        remaining = amount
        for visit in sorted(
            visits,
            key=lambda v: (v.created_at.timestamp() if v.created_at else 0, v.id),
        ):
            allocation = min(remaining, balances[visit.id])
            if allocation <= 0:
                continue
            payments.append(
                self.create_payment_for_visit(
                    visit_id=visit.id,
                    amount=allocation,
                    method=method,
                    note="Registrar payment",
                    current_user=current_user,
                    allow_overpayment=False,
                    commit=False,
                )
            )
            remaining -= allocation
        return visits, payments, self.summarize_visits(visits)

    def check_payment_allowed(
        self,
        visit_id: int,
        amount: Decimal,
        *,
        allow_overpayment: bool = True,
    ) -> tuple[Decimal, Decimal, Decimal]:
        """Pre-flight check: is a new payment allowed for this visit?

        Acquires ``with_for_update()`` on the visit row, computes the
        current paid amount, and checks the overpayment policy.

        Returns:
            Tuple of ``(total_cost, paid_amount, remaining_debt)``.

        Raises:
            HTTPException: 400 if the payment is not allowed (e.g.
                visit already fully paid and overpayment not allowed).
        """
        visit = self._load_visit_for_update(visit_id)
        self.assert_all_free_decided((visit,))
        self.assert_no_processing_invoice_reservation([visit_id])
        total_cost = self.compute_total_cost(visit)
        paid_amount = self.compute_paid_amount(visit_id)
        remaining_debt = total_cost - paid_amount

        overpayment = amount - remaining_debt
        if overpayment > Decimal("0"):
            if not allow_overpayment:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail={
                        "reason": "overpayment_not_allowed",
                        "message": (
                            f"Сумма платежа ({amount}) превышает остаток долга "
                            f"({remaining_debt}). Авансы не разрешены."
                        ),
                    },
                )

        # Reject if visit is already fully paid and this is not an
        # advance/deposit.
        if remaining_debt <= Decimal("0") and amount > Decimal("0"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    "Все услуги уже оплачены. Приём дополнительного платежа "
                    "невозможен без авансового договора."
                ),
            )

        return total_cost, paid_amount, remaining_debt

    # ─── Payment creation ─────────────────────────────────────────────

    def create_payment_for_visit(
        self,
        visit_id: int,
        amount: Decimal,
        method: str,
        note: str | None,
        current_user: Any,
        *,
        currency: str = "UZS",
        provider: str | None = None,
        allow_overpayment: bool = True,
        settling_invoice_id: int | None = None,
        commit: bool = True,
        cash_tender: dict[str, str] | None = None,
        client_request_id: str | None = None,
        expected_patient_id: int | None = None,
    ) -> Payment:
        """Create a payment for a visit with race-condition protection.

        This is the single entry point for cashier-initiated payment
        creation. Both ``cashier/_payments.py:create_payment`` and
        ``cashier/_visits.py:mark_visit_as_paid`` call this method.

        Acquires ``with_for_update()`` on the visit row, checks
        ``paid_amount`` against ``total_cost``, and wraps the insert
        in ``IntegrityError`` defense-in-depth.

        Args:
            visit_id: The visit to create a payment for.
            amount: Payment amount (must be > 0).
            method: Payment method (``cash``, ``card``, etc.).
            note: Optional payment note.
            current_user: The user creating the payment (for audit).
            allow_overpayment: If True (default), allow ``amount >
                remaining_debt`` as an advance/deposit (logged at
                WARNING). If False, reject overpayment with 400.
            settling_invoice_id: Processing invoice allowed to settle its own
                reserved visits. Other processing invoices still block.
            commit: If True (default), commit the transaction before
                returning. If False, the caller is responsible for
                committing — the mutation is staged but NOT persisted.

                Use ``commit=False`` for grouped payments (multiple
                visits in one transaction) — call the service for each
                visit with ``commit=False``, then commit once at the end.
            cash_tender: CSH-FE-040 (follow-up audit 2026-11-02): кассовое
                подтверждение «внесено/сдача» для наличных. DTO уже проверил
                инвариант «внесено = сумма + сдача»; сюда попадает
                нормализованный словарь (``received_amount``/``change_due``),
                который сохраняется в ``provider_data`` строки платежа —
                документальное подтверждение кассира не теряется и попадает
                в выгрузку/чек. Не влияет на ``amount``: «внесено» — НЕ
                отдельная выручка, чистая сумма платежа остаётся ``amount``.
            client_request_id: Durable payment request key, when available.
            expected_patient_id: Optional cashier selection to compare against
                the locked visit before staging any payment.

        Returns:
            The created Payment object (after refresh if committed, or
            the staged object if ``commit=False``).

        Raises:
            HTTPException: 400 for invalid arguments or overpayment
                rejection, 409 for concurrent payment race
                (IntegrityError defense-in-depth).
        """
        if amount <= 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Payment amount must be positive",
            )

        if (
            method in CASHIER_IMMEDIATE_PAID_METHODS
            and provider is None
            and settling_invoice_id is None
        ):
            self.preflight_new_payment([visit_id])
        else:
            self.preflight_payment_groups([visit_id])
        # Acquire row lock — serializes concurrent payment attempts.
        # This is the critical concurrency control: any other endpoint
        # that calls create_payment_for_visit on the same visit will
        # block here until this transaction commits.
        visit = self._load_visit_for_update(visit_id)
        if expected_patient_id is not None and visit.patient_id != expected_patient_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Cashier payment patient_id does not match visit ownership",
            )
        if settling_invoice_id is None:
            self.assert_all_free_decided((visit,))
        self.assert_no_processing_invoice_reservation(
            [visit_id],
            exclude_invoice_id=settling_invoice_id,
        )

        total_cost = self._require_payment_currency(visit, currency).total
        if method in {"cash", "card"} and self._has_unresolved_payment_intent(visit_id):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Существующая попытка оплаты требует проверки до приёма платежа",
            )
        paid_amount = self.compute_paid_amount(visit_id)
        remaining_debt = total_cost - paid_amount

        # Overpayment check: allow as advance/deposit, but log it.
        overpayment = amount - remaining_debt
        if overpayment > 0 and not allow_overpayment:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "reason": "overpayment_not_allowed",
                    "message": (
                        f"Сумма платежа ({amount}) превышает остаток долга "
                        f"({remaining_debt}). Авансы не разрешены."
                    ),
                },
            )

        # Reject if visit is already fully paid and this is not an
        # advance/deposit.
        if remaining_debt <= Decimal("0") and amount > Decimal("0"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    "Все услуги уже оплачены. Приём дополнительного платежа "
                    "невозможен без авансового договора."
                ),
            )

        if overpayment > 0:
            # BUG 8 fix (CodeQL): redact patient_id from logs to prevent
            # clear-text logging of sensitive patient identifiers.
            logger.warning(
                "payment.overpayment_accepted visit_id=%s "
                "total_cost=%s paid_amount=%s remaining_debt=%s "
                "payment_amount=%s overpayment=%s cashier_id=%s",
                visit_id,
                str(total_cost),
                str(paid_amount),
                str(remaining_debt),
                str(amount),
                str(overpayment),
                getattr(current_user, "id", None),
            )

        # Create the payment.
        new_payment = Payment(
            visit_id=visit_id,
            amount=amount,
            currency=currency,
            method=method,
            status="paid",
            provider=provider,
            client_request_id=client_request_id,
            note=note,
            # CSH-FE-040: кассовое «внесено/сдача» (только cash) —
            # сохраняется как документальное подтверждение; amount
            # остаётся чистой суммой платежа (внесено ≠ выручка).
            provider_data={"cash_tender": cash_tender} if cash_tender else None,
            created_at=datetime.now(UTC),
            paid_at=datetime.now(UTC),
        )

        # Defense-in-depth: if a future schema change reintroduces a
        # unique constraint on payments(visit_id), or the bad index
        # from the original H-4 migration is still present, the
        # IntegrityError handler degrades gracefully to 409.
        try:
            self.db.add(new_payment)
            if commit:
                self.db.commit()
                self.db.refresh(new_payment)
            else:
                # Flush to send the INSERT to the DB (so IntegrityError
                # can fire), but do NOT commit — caller owns the transaction.
                self.db.flush()
        except IntegrityError as integrity_exc:
            self.db.rollback()
            logger.warning(
                "payment.create IntegrityError (defense-in-depth, "
                "expected row-lock to have prevented this): "
                "visit_id=%s amount=%s cashier_id=%s error_type=%s",
                visit_id,
                str(amount),
                getattr(current_user, "id", None),
                type(integrity_exc.orig).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "reason": "payment_already_in_progress",
                    "message": (
                        "Платёж по этому визиту уже обрабатывается. "
                        "Обновите список платежей."
                    ),
                },
            ) from integrity_exc

        logger.info(
            "%s payment_id=%s visit_id=%s amount=%s method=%s "
            "cashier_id=%s paid_amount_before=%s paid_amount_after=%s",
            "payment.created" if commit else "payment.staged",
            new_payment.id,
            visit_id,
            str(amount),
            method,
            getattr(current_user, "id", None),
            str(paid_amount),
            str(paid_amount + amount),
        )

        return new_payment

    # ─── Online payment initialization ────────────────────────────────

    def create_pending_payment(
        self,
        visit_id: int,
        amount: Decimal,
        currency: str,
        method: str,
        provider: str,
        note: str | None,
        current_user: Any,
        *,
        commit: bool = True,
    ) -> Payment:
        """Create a PENDING payment for online provider flow.

        Issue #06 Phase 4b B1: Online payment lifecycle is different
        from cashier payment:

        ```
        Cashier:     create Payment → paid (immediate)
        Online:      create Payment → pending → provider redirect →
                     webhook → verify → paid
        ```

        This method handles the FIRST step of the online flow — creating
        a PENDING payment that will be settled later via provider webhook.

        Key differences from ``create_payment_for_visit()``:
        - Does NOT apply ``paid_amount`` invariant — pending payments
          are not counted toward ``paid_amount`` (only ``paid``/
          ``completed`` are). A visit can have multiple pending payments
          (e.g. user starts PayMe, then switches to Click).
        - Does NOT apply overpayment check — the provider controls the
          amount, and the pending state is not a financial commitment.
        - DOES acquire ``with_for_update()`` on the visit row — serializes
          concurrent pending payment initializations.
        - DOES check for existing pending payments with the same provider
          (B1/B4 coordination) — prevents uncontrolled duplicates.

        Args:
            visit_id: The visit to create a pending payment for.
            amount: Payment amount (must be > 0).
            currency: ISO currency code (e.g. "UZS").
            method: Payment method (typically "online").
            provider: Provider identifier ("payme", "click", "kaspi").
            note: Optional payment note.
            current_user: The user initiating the payment (for audit).
            commit: If True (default), commit before returning. If False,
                the caller owns the transaction (same contract as
                ``create_payment_for_visit()``).

        Returns:
            The created Payment object with status='pending'.

        Raises:
            HTTPException: 400 for invalid arguments, 409 for duplicate
                pending payment with same provider.
        """
        if amount <= 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Payment amount must be positive",
            )

        if provider not in ("payme", "click", "kaspi"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unknown provider: {provider!r}",
            )

        # Preflight the full encounter before the Visit/payment mutation.
        # Post-debit settlement also requires a durable provider receipt.
        self.preflight_new_payment([visit_id])

        # Acquire row lock — serializes concurrent pending payment attempts.
        visit = self._load_visit_for_update(visit_id)
        self.assert_all_free_decided((visit,))
        self.assert_no_processing_invoice_reservation([visit_id])
        self._require_payment_currency(visit, currency)

        # B1/B4 coordination: check for existing pending payment with
        # the same provider. This prevents uncontrolled duplicates —
        # if the user already has a pending PayMe payment, don't create
        # another one for the same provider.
        if self._has_unresolved_payment_intent(visit_id):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Существующая попытка оплаты требует проверки до повторного запуска",
            )

        # Create the pending payment.
        new_payment = Payment(
            visit_id=visit_id,
            amount=amount,
            currency=currency,
            method=method,
            status="pending",
            provider=provider,
            note=note,
            created_at=datetime.now(UTC),
            # paid_at is NOT set — payment is not paid yet
        )

        try:
            self.db.add(new_payment)
            if commit:
                self.db.commit()
                self.db.refresh(new_payment)
            else:
                # Flush to send INSERT to DB (so payment.id is available
                # and IntegrityError can fire), but do NOT commit.
                self.db.flush()
        except IntegrityError as integrity_exc:
            self.db.rollback()
            logger.warning(
                "payment.create_pending IntegrityError (defense-in-depth): "
                "visit_id=%s provider=%s error_type=%s",
                visit_id,
                provider,
                type(integrity_exc.orig).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "reason": "pending_payment_already_in_progress",
                    "message": (
                        "Уже есть ожидающий платёж для этого визита. "
                        "Обновите страницу."
                    ),
                },
            ) from integrity_exc

        logger.info(
            "payment.pending_created payment_id=%s visit_id=%s amount=%s "
            "provider=%s user_id=%s",
            new_payment.id,
            visit_id,
            str(amount),
            provider,
            getattr(current_user, "id", None),
        )

        return new_payment

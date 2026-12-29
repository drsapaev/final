"""AUTO-GENERATED SPLIT MODULE — see _helpers.py for shared state.

Split from cashier.py (1787 LOC god file → modular).
"""

from __future__ import annotations

import hashlib
import json
import re

from anyio import from_thread, to_thread
from fastapi.responses import StreamingResponse
from sqlalchemy import false, func, or_
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Query as OrmQuery
from sqlalchemy.orm import lazyload

from app.api.v1.endpoints.cashier._helpers import *  # noqa: F401, F403
from app.api.v1.endpoints.cashier._helpers import (  # noqa: F401
    CancelPaymentRequest,
    CashierStatsResponse,
    CreateGroupedPaymentRequest,
    CreatePaymentRequest,
    GroupedPaymentAllocationItem,
    GroupedPaymentResponse,
    HourlyStatItem,
    PaginatedResponse,
    PaymentHistoryItem,
    PaymentResponse,
    PendingPaymentItem,
    RefundOptions,
    RefundRequest,
    RefundResponse,
    T,
    _cashier_paid_amounts_by_visit_id,
    _cashier_payment_action_contract,
    _cashier_payment_available_amount,
    _cashier_payment_currency,
    _cashier_payment_status,
    _cashier_refund_requires_reconciliation,
    _decimal_to_float,
    _emit_payment_notification,
    _preserve_cashier_visit_status,
    get_patient_name,
    router,
)
from app.models.visit import VisitService
from app.services.cashier_clinic_day import as_utc, cashier_bounds, cashier_timezone
from app.services.cashier_service_refunds import (
    pending_refund_debts,
    prepare_refund,
    refund_options,
    service_receipt,
)
from app.services.encounter_financial_fence import (
    FinancialFenceError,
    load_payment_visit,
)
from app.services.money_input import MoneyInputError, parse_money
from app.services.payment_client_requests import (
    commit_with_client_request,
    replay_payment_client_request,
)
from app.services.payment_refund_guard import has_external_refund, lock_refund_evidence


def _payment_intent_fingerprint(
    *,
    endpoint: str,
    patient_id: int | None,
    visit_ids: tuple[int, ...],
    amount: Any,
    method: str,
) -> str:
    """RETRO-FIN-001: canonical SHA-256 over the SEMANTIC payment intent.

    The fingerprint binds an idempotency key to WHAT is being charged:
    endpoint + patient/visit allocation + amount + method. A key reused
    for a different intent must NOT replay the original success — the
    stored anchor's fingerprint is compared before replay and a mismatch
    is refused with 409. Canonicalization rules:

    * ``visit_ids`` are deduplicated and sorted (allocation order is
      backend-owned, so [3, 1] and [1, 3] are the same intent);
    * ``amount`` is normalized through ``Decimal.normalize()`` so equal
      values produce equal strings (``100`` == ``100.00``);
    * JSON keys are sorted and separators are compact — byte-stable hash
      input regardless of Python version or field order at the call site.

    Receipt-provenance fields (``received_amount``/``change_due``/``note``)
    are deliberately NOT part of the intent: they do not change what is
    charged, only how the receipt is rendered.
    """
    import hashlib
    import json
    from decimal import Decimal

    canonical = {
        "endpoint": endpoint,
        "patient_id": patient_id,
        "visit_ids": sorted(set(visit_ids)),
        "amount": str(Decimal(str(amount)).normalize()),
        "method": method,
    }
    encoded = json.dumps(
        canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    )
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _filter_by_patient_id(query: OrmQuery[Any], search: str) -> OrmQuery[Any]:
    """Resolve the documented patient:ID token against the visit's patient."""
    raw = search.removeprefix("patient:")
    # Never turn malformed IDs into wildcard/name searches or overflow PostgreSQL INTEGER.
    if not (0 < len(raw) <= 10 and raw.isascii() and raw.isdecimal() and raw[0] != "0"):
        return query.filter(false())
    patient_id = int(raw)
    if patient_id > 2_147_483_647:
        return query.filter(false())
    return query.filter(Patient.id == patient_id)


def _filter_patient(query: OrmQuery[Any], search: str) -> OrmQuery[Any]:
    """All three reads join Patient before matching. Phone is never added to the DTO."""
    term = search.strip()
    if term.startswith("patient:"):
        return _filter_by_patient_id(query, term)
    if re.fullmatch(r"[+0-9() .-]+", term):
        digits = re.sub(r"[^0-9]", "", term)
        if not digits:
            return query.filter(false())
        phone = Patient.phone
        for separator in ("+", " ", "-", "(", ")", ".", "\u00a0"):
            phone = func.replace(phone, separator, "")
        return query.filter(phone.contains(digits))
    words = term.split()
    if not words or len(words) > 16:
        return query.filter(false())
    for word in words:
        query = query.filter(or_(*(
            field.icontains(word, autoescape=True)
            for field in (Patient.last_name, Patient.first_name, Patient.middle_name)
        )))
    return query


@router.get("/pending-payments", response_model=dict[str, Any])
async def get_pending_payments(
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
    date_from: date | None = Query(None, description="Дата начала"),
    date_to: date | None = Query(None, description="Дата окончания"),
    search: str | None = Query(None, description="Поиск по ФИО пациента"),
    page: int = Query(1, ge=1, description="Номер страницы"),
    size: int = Query(20, ge=1, le=100, description="Размер страницы"),
):
    """
    Получить список ожидающих оплаты записей/визитов.

    ВАЖНО: Группировка по пациенту!
    - Один пациент = одна строка (карточка) со ВСЕМИ его неоплаченными услугами
    - Полностью оплаченные пациенты НЕ показываются (они в истории платежей)
    - Если у пациента есть неоплаченные услуги - все объединяются в один блок
    """
    try:
        import math
        from collections import defaultdict

        # Базовый запрос - получаем все визиты (не отменённые и не оплаченные)
        # Исключаем визиты со статусами: canceled, paid, completed, done, closed
        excluded_statuses = CASHIER_PENDING_EXCLUDED_VISIT_STATUSES

        # ✅ ОПТИМИЗАЦИЯ: Используем joinedload для eager loading services
        # Примечание: Visit.patient relationship не существует, поэтому используем batch loading
        query = (
            db.query(Visit)
            .options(joinedload(Visit.services))
            .filter(~Visit.status.in_(excluded_statuses))
        )

        # Фильтр по датам
        start, end = cashier_bounds(db, date_from, date_to)
        if start is not None:
            query = query.filter(Visit.created_at >= start)
        if end is not None:
            query = query.filter(Visit.created_at < end)

        if search:
            query = _filter_patient(query.join(Patient, Visit.patient_id == Patient.id), search)

        # ✅ ОПТИМИЗАЦИЯ: Загружаем все визиты с eager loading для services
        all_visits = query.order_by(Visit.created_at.desc()).all()

        if not all_visits:
            return {"items": [], "total": 0, "page": page, "size": size, "pages": 0}

        # Batch Loading: Пациенты (Visit.patient relationship не существует)
        patient_ids = list({v.patient_id for v in all_visits if v.patient_id})
        patients_map = {}
        if patient_ids:
            patients = db.query(Patient).filter(Patient.id.in_(patient_ids)).all()
            patients_map = {p.id: p for p in patients}

        # CSH-FE-028: net settled (unrefunded) paid amounts via the canonical
        # invariant service — gross sums understate remaining debt after
        # partial refunds.
        visit_ids = [v.id for v in all_visits]
        net_paid_by_visit = _cashier_paid_amounts_by_visit_id(db, visit_ids)
        from app.services.payment_invariant_service import PaymentInvariantService

        payment_service = PaymentInvariantService(db)

        # =====================================================
        # ГРУППИРОВКА ПО ПАЦИЕНТУ
        # =====================================================
        # Структура: patient_id -> {services: [], visits: [], total, paid, remaining, ...}
        patient_groups = defaultdict(
            lambda: {
                "patient_id": None,
                "patient": None,
                "patient_name": "",
                "patient_iin": None,
                "visit_ids": [],
                "services": [],
                "total_amount": Decimal("0"),
                "paid_amount": Decimal("0"),
                "remaining_amount": Decimal("0"),
                "created_at": None,  # Самая ранняя дата
                "department": None,
                "queue_number": None,
            }
        )

        for visit in all_visits:
            if not visit.patient_id:
                continue

            patient_id = visit.patient_id
            group = patient_groups[patient_id]

            # Устанавливаем данные пациента (один раз)
            if group["patient_id"] is None:
                patient = patients_map.get(patient_id)
                group["patient_id"] = patient_id
                group["patient"] = patient
                group["patient_name"] = get_patient_name(patient, patient_id)
                group["patient_iin"] = (
                    getattr(patient, "doc_number", None) if patient else None
                )

            # Добавляем visit_id
            group["visit_ids"].append(visit.id)

            # Самая ранняя дата создания
            if group["created_at"] is None or (
                visit.created_at and visit.created_at < group["created_at"]
            ):
                group["created_at"] = visit.created_at

            # Департамент (берём первый непустой)
            if (
                not group["department"]
                and hasattr(visit, "department")
                and visit.department
            ):
                group["department"] = visit.department

            # Обработка услуг визита
            if hasattr(visit, "services") and visit.services:
                # Validate and sum as Decimal before rendering prices as floats.
                group["total_amount"] += payment_service.compute_total_cost(visit)
                for vs in visit.services:
                    service_name = (
                        vs.name if hasattr(vs, "name") and vs.name else "Услуга"
                    )
                    service_price = float(vs.price)
                    service_qty = vs.qty

                    group["services"].append(
                        {
                            "id": vs.service_id if hasattr(vs, "service_id") else vs.id,
                            "visit_id": visit.id,
                            "visit_service_id": vs.id,
                            "name": service_name,
                            "price": service_price,
                            "quantity": service_qty,
                        }
                    )

            # Оплаченная сумма для этого визита — net of refunds (CSH-FE-028)
            group["paid_amount"] += net_paid_by_visit.get(visit.id, Decimal("0"))

        # Считаем remaining и фильтруем оплаченных
        pending_groups = []
        # manual-review: loop var unused but kept for API contract
        for patient_id, group in patient_groups.items():  # noqa: B007
            group["remaining_amount"] = group["total_amount"] - group["paid_amount"]

            # =====================================================
            # ФИЛЬТРАЦИЯ: Исключаем полностью оплаченных
            # =====================================================

            # 1. Если нет услуг - пропускаем
            if not group["services"]:
                continue

            # 2. Если total_amount = 0 (нет цены у услуг) - считаем бесплатным, пропускаем
            if group["total_amount"] <= 0:
                continue

            # 3. Если remaining_amount <= 0 - полностью оплачено, пропускаем
            if group["remaining_amount"] <= 0:
                continue

            # 4. Если paid >= total - полностью оплачено, пропускаем
            if group["paid_amount"] >= group["total_amount"]:
                continue

            # Определяем статус для неоплаченных
            if group["paid_amount"] > 0:
                group["status"] = "partial"  # Частично оплачено
            else:
                group["status"] = "pending"  # Ожидает оплаты

            pending_groups.append(group)

        # Сортируем группы по дате создания (новые сверху)
        pending_groups.sort(key=lambda x: x["created_at"] or datetime.min, reverse=True)

        # Подсчёт общего количества (до пагинации)
        total_count = len(pending_groups)

        # Пагинация
        offset = (page - 1) * size
        paginated_groups = pending_groups[offset : offset + size]

        page_visit_ids = {key for group in paginated_groups for key in group["visit_ids"]}
        line_debts = pending_refund_debts(
            db, [v for v in all_visits if v.id in page_visit_ids and len(v.services) > 1],
            net_paid_by_visit,
        )

        # Формируем результат
        result = []
        for group in paginated_groups:
            for service in group["services"]:
                due = line_debts.get(service["visit_service_id"])
                if due is not None:
                    service["refund_due"] = format(due, "f")
            group_visit_ids = group["visit_ids"]
            direct_payment_allowed = len(group_visit_ids) == 1
            result.append(
                PendingPaymentItem(
                    id=(
                        group["visit_ids"][0] if group["visit_ids"] else 0
                    ),  # Первый visit_id для совместимости
                    patient_id=group["patient_id"],
                    patient_name=group["patient_name"],
                    patient_iin=group["patient_iin"],
                    visit_id=group["visit_ids"][0] if group["visit_ids"] else None,
                    visit_ids=group["visit_ids"],  # Все visit_id пациента
                    appointment_id=None,
                    services=group["services"],
                    total_amount=group["total_amount"],
                    paid_amount=group["paid_amount"],
                    remaining_amount=group["remaining_amount"],
                    status=group["status"],
                    created_at=group["created_at"],
                    queue_number=group["queue_number"],
                    department=group["department"],
                    payment_contract=(
                        "single_visit" if direct_payment_allowed else "grouped_visits"
                    ),
                    payment_visit_id=(
                        group_visit_ids[0] if direct_payment_allowed else None
                    ),
                    payment_visit_ids=group_visit_ids,
                    can_create_direct_payment=direct_payment_allowed,
                    can_create_grouped_payment=not direct_payment_allowed,
                )
            )

        return {
            "items": result,
            "total": total_count,
            "page": page,
            "size": size,
            "pages": math.ceil(total_count / size) if size > 0 else 0,
        }

    except HTTPException:
        raise
    except Exception:
        logger.exception("Unhandled cashier endpoint error")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


@router.get("/payments", response_model=PaginatedResponse[PaymentHistoryItem])
async def get_payments(
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
    date_from: date | None = Query(None, description="Дата начала"),
    date_to: date | None = Query(None, description="Дата окончания"),
    search: str | None = Query(None, description="Поиск по пациенту"),
    status_filter: str | None = Query(
        None, alias="status", description="Фильтр по статусу (paid/pending/cancelled)"
    ),
    method: str | None = Query(None, description="Фильтр по методу оплаты (cash/card)"),
    page: int = Query(1, ge=1, description="Номер страницы"),
    size: int = Query(20, ge=1, le=100, description="Размер страницы"),
):
    """
    Получить историю платежей с пагинацией и поиском.
    """
    try:
        query = db.query(Payment)

        # Фильтр по статусу
        if status_filter:
            query = query.filter(Payment.status == status_filter)

        # Фильтр по методу оплаты
        if method:
            query = query.filter(Payment.method == method)

        if search:
            query = _filter_patient(
                query.join(Visit, Payment.visit_id == Visit.id).join(Patient, Visit.patient_id == Patient.id),
                search,
            )

        # Фильтр по датам
        start, end = cashier_bounds(db, date_from, date_to)
        if start is not None:
            query = query.filter(Payment.created_at >= start)
        if end is not None:
            query = query.filter(Payment.created_at < end)

        # Получаем общее количество ДО пагинации
        total_count = query.count()

        # Пагинация и Сортировка
        offset = (page - 1) * size
        query = query.order_by(Payment.created_at.desc(), Payment.id.desc()).offset(offset).limit(size)

        payments = query.all()

        # === Batch Loading Optimization ===
        visit_ids = [p.visit_id for p in payments if p.visit_id]
        visits_map = {}
        patients_map = {}
        service_names: dict[int, list[str]] = {}
        line_counts: dict[int, int] = {}

        if visit_ids:
            visits = db.query(Visit).filter(Visit.id.in_(visit_ids)).all()
            visits_map = {v.id: v for v in visits}

            # Load only the current page's visit snapshots. The live catalog can
            # change after registration, and a visit can have several payments.
            for visit_id, name in (
                db.query(VisitService.visit_id, VisitService.name)
                .filter(VisitService.visit_id.in_(visits_map.keys()))
                .order_by(VisitService.visit_id, VisitService.id)
            ):
                line_counts[visit_id] = line_counts.get(visit_id, 0) + 1
                if name and name.strip():
                    service_names.setdefault(visit_id, []).append(name.strip())

            patient_ids = [v.patient_id for v in visits if v.patient_id]
            if patient_ids:
                patients = db.query(Patient).filter(Patient.id.in_(patient_ids)).all()
                patients_map = {p.id: p for p in patients}

        items = []
        for payment in payments:
            patient_id = 0
            patient_name = "Неизвестно"

            if payment.visit_id:
                visit = visits_map.get(payment.visit_id)
                if visit:
                    patient_id = visit.patient_id
                    patient = patients_map.get(visit.patient_id)
                    patient_name = get_patient_name(patient, visit.patient_id)

            items.append(
                PaymentHistoryItem(
                    id=payment.id,
                    patient_id=patient_id,
                    patient_name=patient_name,
                    visit_id=payment.visit_id,
                    refund_requires_selection=line_counts.get(payment.visit_id, 0) > 1,
                    services_names=service_names.get(payment.visit_id, []) if payment.visit_id else [],
                    amount=payment.amount,
                    refunded_amount=payment.refunded_amount or Decimal("0"),
                    refundable_amount=max(Decimal("0"), _cashier_payment_available_amount(payment)),
                    currency=_cashier_payment_currency(payment.currency),
                    method=payment.method if hasattr(payment, "method") else "cash",
                    status=payment.status,
                    created_at=payment.created_at,
                    paid_at=payment.paid_at if hasattr(payment, "paid_at") else None,
                    note=payment.note if hasattr(payment, "note") else None,
                    cashier_name=None,
                    **_cashier_payment_action_contract(payment),
                )
            )

        import math

        return PaginatedResponse(
            items=items,
            total=total_count,
            page=page,
            size=size,
            pages=math.ceil(total_count / size) if size > 0 else 0,
        )

    except HTTPException:
        raise
    except Exception:
        logger.exception("Unhandled cashier endpoint error")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


async def _publish_created_payments(
    db: Session, current_user: User, patient_id: int, pairs: list[tuple[Payment, Visit]]
) -> None:
    """Run notifications and websocket tasks on the request's event loop."""
    import asyncio

    for payment, visit in pairs:
        await _emit_payment_notification(
            db=db,
            payment=payment,
            current_user=current_user,
            change_type="paid",
            patient_id=patient_id,
            visit=visit,
        )

    try:
        from app.ws.cashier_ws import broadcast_cashier_update

        for payment, _ in pairs:
            asyncio.create_task(
                broadcast_cashier_update(
                    "payment_created",
                    {
                        "payment_id": payment.id,
                        "visit_id": payment.visit_id,
                        "patient_id": patient_id,
                        "amount": float(payment.amount),
                        "method": payment.method,
                        "status": payment.status,
                    },
                )
            )
    except Exception as ws_error:
        logger.warning("WebSocket broadcast failed: %s", type(ws_error).__name__)


@router.post("/payments/grouped", response_model=GroupedPaymentResponse)
async def create_grouped_payment(
    payment_data: CreateGroupedPaymentRequest,
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
):
    """
    Create cashier payments for a grouped pending-payment row.

    Allocation is backend-owned: visits must belong to one patient, amount is
    allocated oldest visit first by remaining backend-calculated debt, and
    overpay is rejected instead of being assigned to an arbitrary visit.

    Idempotency (issue 3859): a request carrying ``client_request_id`` is
    deduplicated server-side — a repeat with the same key replays the
    stored response of the original allocation (200) instead of
    allocating a second time. Keys are optional, so key-less callers keep
    the legacy behavior.
    """
    # Keep the transaction on one worker. Wait for it even on cancellation
    # so the dependency cannot close the request's session during a write.
    return await to_thread.run_sync(_create_grouped_payment, payment_data, db, current_user)


def _create_grouped_payment(
    payment_data: CreateGroupedPaymentRequest, db: Session, current_user: User
):
    # Idempotency replay FIRST, before any validation: the original
    # operation already succeeded; re-running today's checks against a
    # since-settled debt would wrongly 400 a legitimate retry.
    # RETRO-FIN-001: the key is bound to the request's SEMANTIC intent —
    # a same-key/different-intent repeat is refused with 409 before the
    # stored success can be falsely replayed.
    intent_fingerprint = _payment_intent_fingerprint(
        endpoint="grouped",
        patient_id=payment_data.patient_id,
        visit_ids=tuple(payment_data.visit_ids),
        amount=payment_data.amount,
        method=payment_data.method,
    )
    if payment_data.client_request_id is not None:
        replayed = replay_payment_client_request(
            db,
            str(payment_data.client_request_id),
            "grouped",
            request_fingerprint=intent_fingerprint,
            current_user_id=current_user.id,
        )
        if replayed is not None:
            return GroupedPaymentResponse.model_validate(replayed)

    normalized_visit_ids = list(dict.fromkeys(payment_data.visit_ids))
    if not normalized_visit_ids:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="visit_ids is required",
        )

    # Lock the complete union of groups before balance reads or any payment
    # leg. One request may span several encounters; do not extend this batch
    # after acquiring its locks.
    from app.services.payment_invariant_service import PaymentInvariantService

    payment_service = PaymentInvariantService(db)
    payment_service.preflight_payment_groups(normalized_visit_ids)

    visits = (
        db.query(Visit)
        .options(joinedload(Visit.services))
        .filter(Visit.id.in_(normalized_visit_ids))
        .all()
    )
    visits_by_id = {visit.id: visit for visit in visits}
    missing_visit_ids = [
        visit_id for visit_id in normalized_visit_ids if visit_id not in visits_by_id
    ]
    if missing_visit_ids:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Visits not found: {missing_visit_ids}",
        )

    patient_ids = {visit.patient_id for visit in visits if visit.patient_id is not None}
    if len(patient_ids) != 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Grouped cashier payment requires visits from exactly one patient",
        )

    patient_id = next(iter(patient_ids))
    if payment_data.patient_id is not None and payment_data.patient_id != patient_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Grouped cashier payment patient_id does not match visit ownership",
        )

    try:
        quote_summary = payment_service.summarize_visits(visits)
        payment_currency = quote_summary["currency"]
        if payment_currency is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Валюта визитов требует сверки",
            )
        if payment_currency != "UZS":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Эта валюта пока недоступна в интерфейсе кассы",
            )
    except HTTPException:
        db.rollback()
        raise
    summary_by_visit = {row["visit_id"]: row for row in quote_summary["visits"]}
    allocation_candidates = []
    for visit in visits:
        total_amount = summary_by_visit[visit.id]["total_amount"]
        paid_amount = summary_by_visit[visit.id]["paid_amount"]
        remaining_amount = total_amount - paid_amount
        if remaining_amount > 0:
            allocation_candidates.append(
                {
                    "visit": visit,
                    "remaining_amount": remaining_amount,
                }
            )

    allocation_candidates.sort(
        key=lambda item: (
            item["visit"].created_at or datetime.min,
            item["visit"].id,
        )
    )

    total_remaining = sum(
        (item["remaining_amount"] for item in allocation_candidates),
        Decimal("0"),
    )
    if total_remaining <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Grouped cashier payment has no remaining backend-calculated debt",
        )
    if payment_data.amount > total_remaining:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Grouped cashier payment amount exceeds backend-calculated remaining debt",
        )

    remaining_to_allocate = payment_data.amount
    created_at = datetime.now(UTC)
    created_payments: list[Payment] = []
    allocation_rows: list[tuple[Payment, Visit, Decimal, Decimal, Decimal]] = []

    try:
        for candidate in allocation_candidates:
            if remaining_to_allocate <= 0:
                break

            visit = candidate["visit"]
            remaining_before = candidate["remaining_amount"]
            allocation_amount = min(remaining_to_allocate, remaining_before)
            if allocation_amount <= 0:
                continue

            # Issue #06 Phase 4b Fix #3: Replaced direct Payment() +
            # db.add/flush with PaymentInvariantService.create_payment_for_visit(commit=False).
            #
            # This provides per-visit with_for_update() lock + paid_amount
            # check + IntegrityError handler, while preserving the caller-
            # owned transaction (single commit at the end of the loop).
            payment = payment_service.create_payment_for_visit(
                visit_id=visit.id,
                amount=allocation_amount,
                currency=payment_currency,
                method=payment_data.method,
                note=payment_data.note,
                current_user=current_user,
                # CSH-FE-040: общая для всей группы квитанция «внесено/сдача»
                # (валидировано на DTO) — каждая нога групповой аллокации
                # несёт то же подтверждение, что и client_request_id.
                cash_tender=(
                    {
                        "received_amount": str(payment_data.received_amount),
                        "change_due": str(payment_data.change_due),
                    }
                    if payment_data.received_amount is not None
                    and payment_data.change_due is not None
                    else None
                ),
                commit=False,  # CRITICAL: grouped payment owns the transaction
            )

            remaining_after = remaining_before - allocation_amount
            created_payments.append(payment)
            allocation_rows.append(
                (
                    payment,
                    visit,
                    allocation_amount,
                    remaining_before,
                    remaining_after,
                )
            )
            remaining_to_allocate -= allocation_amount

        if remaining_to_allocate != Decimal("0"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Grouped cashier payment could not allocate full amount",
            )

        payment_service.synchronize_invoices_for_visits(
            visit_ids=[payment.visit_id for payment in created_payments],
            payment_method=payment_data.method,
        )

        if payment_data.client_request_id is not None:
            # Issue 3859: the caller owns the transaction — stage the anchor
            # and commit payments + anchor atomically. The snapshot is built
            # from the staged rows (ids assigned at flush; every other field
            # is Python-set), which is byte-identical to the response below.
            client_request_key = str(payment_data.client_request_id)
            for staged_payment in created_payments:
                staged_payment.client_request_id = client_request_key
            staged_response = GroupedPaymentResponse(
                patient_id=patient_id,
                amount=payment_data.amount,
                currency=payment_currency,
                method=payment_data.method,
                status="paid",
                created_at=created_at,
                payments=[
                    PaymentResponse(
                        id=staged_payment.id,
                        visit_id=staged_payment.visit_id,
                        patient_id=patient_id,
                        amount=staged_payment.amount,
                        currency=_cashier_payment_currency(staged_payment.currency),
                        method=staged_payment.method,
                        status=staged_payment.status,
                        created_at=staged_payment.created_at,
                        paid_at=staged_payment.paid_at,
                        note=staged_payment.note,
                    )
                    for staged_payment in created_payments
                ],
                allocations=[
                    GroupedPaymentAllocationItem(
                        visit_id=visit.id,
                        payment_id=payment.id,
                        amount=allocation_amount,
                        remaining_before=remaining_before,
                        remaining_after=remaining_after,
                    )
                    for payment, visit, allocation_amount, remaining_before, remaining_after in allocation_rows
                ],
            )
            race_replay = commit_with_client_request(
                db,
                client_request_id=client_request_key,
                endpoint="grouped",
                response_payload=staged_response.model_dump(mode="json"),
                created_by=getattr(current_user, "id", None),
                request_fingerprint=intent_fingerprint,
            )
            if race_replay is not None:
                # This request lost the concurrent race: the winner's
                # allocation stands, replay its stored response.
                return GroupedPaymentResponse.model_validate(race_replay)
        else:
            # Single commit for the whole grouped payment (caller-owned transaction)
            db.commit()
        for payment in created_payments:
            db.refresh(payment)

        # from_thread.run waits for completion: only one caller uses db.
        from_thread.run(
            _publish_created_payments,
            db,
            current_user,
            patient_id,
            [(payment, visit) for payment, visit, *_ in allocation_rows],
        )

        if payment_data.client_request_id is not None:
            return staged_response

        return GroupedPaymentResponse(
            patient_id=patient_id,
            amount=payment_data.amount,
            currency=payment_currency,
            method=payment_data.method,
            status="paid",
            created_at=created_at,
            payments=[
                PaymentResponse(
                    id=payment.id,
                    visit_id=payment.visit_id,
                    patient_id=patient_id,
                    amount=payment.amount,
                    currency=_cashier_payment_currency(payment.currency),
                    method=payment.method,
                    status=payment.status,
                    created_at=payment.created_at,
                    paid_at=payment.paid_at,
                    note=payment.note,
                )
                for payment in created_payments
            ],
            allocations=[
                GroupedPaymentAllocationItem(
                    visit_id=visit.id,
                    payment_id=payment.id,
                    amount=allocation_amount,
                    remaining_before=remaining_before,
                    remaining_after=remaining_after,
                )
                for payment, visit, allocation_amount, remaining_before, remaining_after in allocation_rows
            ],
        )

    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.error(
            "Grouped cashier payment allocation failed error_type=%s",
            type(exc).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Grouped cashier payment allocation failed",
        ) from None


@router.post("/payments", response_model=PaymentResponse)
async def create_payment(
    payment_data: CreatePaymentRequest,
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
):
    """
    Создать новый платеж.

    Idempotency (issue 3859): a request carrying ``client_request_id`` is
    deduplicated server-side — a repeat with the same key replays the
    stored response of the original payment (200) instead of creating a
    second payment row. Keys are optional, so key-less callers keep the
    legacy behavior.
    """
    # Keep the transaction on one worker. Wait for it even on cancellation
    # so the dependency cannot close the request's session during a write.
    return await to_thread.run_sync(_create_payment, payment_data, db, current_user)


def _create_payment(
    payment_data: CreatePaymentRequest, db: Session, current_user: User
):
    # Idempotency replay FIRST, before any validation: the original
    # operation already succeeded; re-running today's checks against a
    # since-settled visit would wrongly 400 a legitimate retry (e.g. after
    # the rest of the debt was paid with a different key).
    # RETRO-FIN-001: the key is bound to the request's SEMANTIC intent —
    # a same-key/different-intent repeat is refused with 409 before the
    # stored success can be falsely replayed.
    intent_fingerprint = _payment_intent_fingerprint(
        endpoint="single",
        patient_id=payment_data.patient_id,
        visit_ids=(
            (payment_data.visit_id,) if payment_data.visit_id is not None else ()
        ),
        amount=payment_data.amount,
        method=payment_data.method,
    )
    if payment_data.client_request_id is not None:
        replayed = replay_payment_client_request(
            db,
            str(payment_data.client_request_id),
            "single",
            request_fingerprint=intent_fingerprint,
            current_user_id=current_user.id,
        )
        if replayed is not None:
            return PaymentResponse.model_validate(replayed)

    try:
        # Определяем patient_id
        patient_id = payment_data.patient_id
        visit = None

        if payment_data.visit_id:
            from app.services.payment_invariant_service import PaymentInvariantService

            payment_service = PaymentInvariantService(db)
            payment_service.preflight_payment_groups([payment_data.visit_id])

            def _ensure_appointment_matches_visit() -> None:
                if not payment_data.appointment_id:
                    return
                if not visit:
                    return
                try:
                    resolved_visit_id = CanonicalVisitService(
                        db
                    ).resolve_canonical_visit(
                        payment_data.appointment_id,
                        create_if_missing=False,
                        expected_visit_id=visit.id,
                        require_payment_preflight=True,
                    )
                except CanonicalVisitResolutionError as exc:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="appointment_id does not match visit_id",
                    ) from exc
                if resolved_visit_id != visit.id:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="appointment_id does not match visit_id",
                    )

            # The preflight locked the complete financial group in ID order.
            visit = load_payment_visit(db, payment_data.visit_id)
            _ensure_appointment_matches_visit()
            if not visit:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND, detail="Визит не найден"
                )
            if (
                payment_data.patient_id is not None
                and visit.patient_id != payment_data.patient_id
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Cashier payment patient_id does not match visit ownership",
                )
            patient_id = visit.patient_id

            # Use the same validated service sum as the locked invariant.
            quote_summary = payment_service.summarize_visits([visit])
            payment_currency = quote_summary["currency"]
            if payment_currency is None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Валюта визита требует сверки",
                )
            if payment_currency != "UZS":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Эта валюта пока недоступна в интерфейсе кассы",
                )
            total_cost = quote_summary["total_amount"]

            # 2. Считаем уже оплаченное — net of refunds via the canonical
            # invariant service (CSH-FE-028): a partially refunded payment
            # re-opens debt that the cashier must be able to accept here,
            # matching what the service check below computes.
            paid_amount = quote_summary["paid_amount"]

            # 3. Проверяем остаток
            remaining_debt = total_cost - paid_amount

            try:
                payment_amount_decimal = Decimal(str(payment_data.amount))
            except (ArithmeticError, ValueError):
                payment_amount_decimal = Decimal("0")

            # Запрещаем приём платежа, когда услуги уже полностью оплачены
            # и кассир пытается принять ещё один (без явного намерения аванса).
            if remaining_debt <= Decimal("0") and payment_amount_decimal > Decimal("0"):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        "Все услуги уже оплачены. "
                        "Приём дополнительного платежа невозможен без авансового договора."
                    ),
                )

        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Для создания платежа необходимо указать visit_id",
            )

        # Issue #06 Phase 4b Fix #2: Replaced direct Payment() construction
        # + inline with_for_update()/IntegrityError handler with a call to
        # PaymentInvariantService.create_payment_for_visit().
        #
        # Previously (H-4 fix), the lock and handler were added inline in
        # the endpoint, but the Payment() construction was NOT delegated
        # to the service. This made PaymentInvariantService declarative
        # but not the actual source of truth.
        #
        # Now the endpoint delegates to the service, which provides:
        #   1. with_for_update() row lock on the visit
        #   2. paid_amount vs total_cost check
        #   3. overpayment-as-deposit policy (logged at WARNING)
        #   4. IntegrityError defense-in-depth (409, not 500)
        #
        # The early settled-visit check supplies the cashier-facing error.
        # The service rechecks the debt under lock before recording the payment.
        new_payment = payment_service.create_payment_for_visit(
            visit_id=payment_data.visit_id,
            amount=payment_data.amount,
            currency=payment_currency,
            method=payment_data.method,
            note=payment_data.note,
            current_user=current_user,
            # CSH-FE-040: кассовое «внесено/сдача» (валидировано на DTO:
            # только cash, внесено = сумма + сдача) — сохраняется в
            # provider_data строки платежа как документальное подтверждение.
            cash_tender=(
                {
                    "received_amount": str(payment_data.received_amount),
                    "change_due": str(payment_data.change_due),
                }
                if payment_data.received_amount is not None
                and payment_data.change_due is not None
                else None
            ),
            # Commit the receipt, linked invoices and optional retry key together.
            commit=False,
        )
        payment_service.synchronize_linked_invoices(
            visit_id=new_payment.visit_id, payment_method=new_payment.method
        )

        staged_keyed_response: PaymentResponse | None = None
        if payment_data.client_request_id is not None:
            client_request_key = str(payment_data.client_request_id)
            new_payment.client_request_id = client_request_key
            # Snapshot built from the staged row (id assigned at flush;
            # every other field is Python-set) — identical to the response
            # returned below on the legacy path.
            staged_keyed_response = PaymentResponse(
                id=new_payment.id,
                visit_id=new_payment.visit_id,
                patient_id=patient_id,
                amount=new_payment.amount,
                currency=_cashier_payment_currency(new_payment.currency),
                method=new_payment.method,
                status=new_payment.status,
                created_at=new_payment.created_at,
                paid_at=new_payment.paid_at,
                note=new_payment.note,
            )
            race_replay = commit_with_client_request(
                db,
                client_request_id=client_request_key,
                endpoint="single",
                response_payload=staged_keyed_response.model_dump(mode="json"),
                created_by=getattr(current_user, "id", None),
                request_fingerprint=intent_fingerprint,
            )
            if race_replay is not None:
                # This request lost the concurrent race: the winner's
                # payment stands, replay its stored response.
                return PaymentResponse.model_validate(race_replay)
        else:
            db.commit()
            db.refresh(new_payment)

        from_thread.run(
            _publish_created_payments, db, current_user, patient_id, [(new_payment, visit)]
        )

        if staged_keyed_response is not None:
            return staged_keyed_response

        return PaymentResponse(
            id=new_payment.id,
            visit_id=new_payment.visit_id,
            patient_id=patient_id,
            amount=new_payment.amount,
            currency=_cashier_payment_currency(new_payment.currency),
            method=new_payment.method,
            status=new_payment.status,
            created_at=new_payment.created_at,
            paid_at=new_payment.paid_at,
            note=new_payment.note,
        )

    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        logger.exception("Unhandled cashier endpoint error")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


@router.get(
    "/payments/export",
    response_class=StreamingResponse,
    responses={200: {"content": {"text/csv": {"schema": {"type": "string"}}}}},
)
def export_payments(
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
    date_from: date | None = Query(None, description="Дата начала"),
    date_to: date | None = Query(None, description="Дата окончания"),
    search: str | None = Query(None, description="Пациент"),
    status_filter: str | None = Query(None, alias="status"),
    method: str | None = Query(None),
):
    """Export the entire matching history with bounded memory, before /payments/{payment_id}."""
    import csv
    import io

    try:
        zone = cashier_timezone(db)
        start, end = cashier_bounds(db, date_from, date_to, zone=zone)
        query = (
            db.query(Payment, Visit.patient_id, Patient)
            .select_from(Payment)
            .outerjoin(Visit, Payment.visit_id == Visit.id)
            .outerjoin(Patient, Visit.patient_id == Patient.id)
            .options(lazyload("*"))
        )
        if search:
            query = _filter_patient(query, search)
        if status_filter:
            query = query.filter(Payment.status == status_filter)
        if method:
            query = query.filter(Payment.method == method)
        if start is not None:
            query = query.filter(Payment.created_at >= start)
        if end is not None:
            query = query.filter(Payment.created_at < end)
        query = query.order_by(Payment.created_at.desc(), Payment.id.desc()).yield_per(500)

        def generate():
            output = io.StringIO()
            writer = csv.writer(output, delimiter=";")
            output.write("\ufeff")
            writer.writerow(["Дата", "Время", "Пациент", "Способ оплаты", "Сумма", "Статус",
                             "Примечание", "Платёж", "Валюта", "Возвращено"])
            statuses = {"paid": "Оплачено", "completed": "Оплачено", "cancelled": "Отменён",
                        "refunded": "Возвращено", "pending": "Ожидает"}
            for payment, patient_id, patient in query:
                local = as_utc(payment.created_at).astimezone(zone) if payment.created_at else None
                writer.writerow([
                    local.strftime("%d.%m.%Y") if local else "",
                    local.strftime("%H:%M") if local else "",
                    get_patient_name(patient, patient_id) if patient_id else "Неизвестно",
                    {"cash": "Наличные", "card": "Карта"}.get(payment.method, payment.method),
                    str(payment.amount), statuses.get(payment.status, payment.status), payment.note or "",
                    payment.id, payment.currency, payment.refunded_amount or 0,
                ])
                if output.tell() >= 64 * 1024:
                    yield output.getvalue()
                    output.seek(0)
                    output.truncate()
            if output.tell():
                yield output.getvalue()

        filename = f"payments_{date_from or 'all'}_{date_to or 'all'}.csv"
        return StreamingResponse(
            generate(), media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f"attachment; filename={filename}"},
        )

    except HTTPException:
        raise
    except Exception:
        logger.exception("Unhandled cashier endpoint error")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


@router.get("/payments/{payment_id}", response_model=PaymentResponse)
async def get_payment_by_id(
    payment_id: int,
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
):
    """
    Получить платеж по ID.
    """
    payment = db.query(Payment).filter(Payment.id == payment_id).first()

    if not payment:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Платеж не найден"
        )

    # Определяем patient_id через visit
    patient_id = None
    if payment.visit_id:
        visit = db.query(Visit).filter(Visit.id == payment.visit_id).first()
        if visit:
            patient_id = visit.patient_id

    return PaymentResponse(
        id=payment.id,
        visit_id=payment.visit_id,
        patient_id=patient_id,
        amount=payment.amount,
        currency=_cashier_payment_currency(payment.currency),
        method=payment.method if hasattr(payment, "method") else "cash",
        status=payment.status,
        created_at=payment.created_at,
        paid_at=payment.paid_at if hasattr(payment, "paid_at") else None,
        note=payment.note if hasattr(payment, "note") else None,
    )


@router.post("/payments/{payment_id}/cancel", response_model=dict[str, Any])
async def cancel_payment(
    payment_id: int,
    cancel_data: CancelPaymentRequest,
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
):
    """
    Отменить платеж.
    """
    try:
        from app.services.payment_cancel_service import (
            PaymentCancelDomainError,
            PaymentCancelService,
        )
        from app.services.payment_provider_manager_factory import get_payment_manager

        try:
            PaymentCancelService(db, get_payment_manager()).cancel_payment(
                payment_id=payment_id,
                reason=cancel_data.reason,
                actor=current_user,
            )
        except PaymentCancelDomainError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

        payment = db.query(Payment).filter(Payment.id == payment_id).first()
        if not payment:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Платеж не найден после отмены",
            )
        visit = (
            db.query(Visit).filter(Visit.id == payment.visit_id).first()
            if payment.visit_id
            else None
        )

        await _emit_payment_notification(
            db=db,
            payment=payment,
            current_user=current_user,
            change_type="cancelled",
            patient_id=visit.patient_id if visit else None,
            visit=visit,
            reason=cancel_data.reason,
        )

        return {
            "success": True,
            "message": "Платеж успешно отменен",
            "payment_id": payment_id,
        }

    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        logger.exception("Unhandled cashier endpoint error")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


@router.post("/payments/{payment_id}/confirm", response_model=dict[str, Any])
async def confirm_payment(
    payment_id: int,
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
):
    """
    Вручную подтвердить платеж.
    """
    from app.services.payment_invariant_service import PaymentInvariantService

    invariant_service = PaymentInvariantService(db)
    payment_reference = db.query(Payment).filter(Payment.id == payment_id).first()
    if not payment_reference:
        raise HTTPException(status_code=404, detail="Платеж не найден")

    expected_visit_id = payment_reference.visit_id
    # This payment can contain additional Visit links in other encounters.
    # Lock/recheck their complete union before the Payment row or any status
    # change; provider callbacks follow their separate receipt-first path.
    locked_record = invariant_service.preflight_payment_record(payment_id)
    if (
        locked_record.payment_id != payment_id
        or locked_record.primary_visit_id != expected_visit_id
    ):
        db.rollback()
        raise HTTPException(
            status_code=409, detail="Связи платежа изменились; повторите операцию"
        )
    visit = None
    if expected_visit_id is not None:
        visit = invariant_service.lock_visit_for_payment_change(expected_visit_id)

    payment = (
        db.query(Payment)
        .filter(Payment.id == payment_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if not payment:
        raise HTTPException(status_code=404, detail="Платеж не найден")
    if payment.visit_id != expected_visit_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Визит платежа изменился; повторите операцию",
        )

    payment_status = _cashier_payment_status(payment)
    already_paid = payment_status in {"paid", "completed"}

    if payment_status in {"cancelled", "refunded", "void"}:
        raise HTTPException(
            status_code=400,
            detail="Нельзя подтвердить отмененный платеж",
        )

    # Issue #06 Phase 4b B2: Replaced direct payment.status = 'paid'
    # with billing_service.update_payment_status() to enforce payment
    # state machine validation.
    from app.services.billing_service import BillingService

    if not already_paid:
        payment = BillingService(db).update_payment_status(
            payment_id=payment.id,
            new_status="paid",
            commit=False,
        )
        if not payment.provider_transaction_id:
            from datetime import datetime

            payment.provider_transaction_id = (
                f"MANUAL-{payment_id}-{int(datetime.now(UTC).timestamp())}"
            )

    # Issue #06 Phase 3: delegate visit status normalization to
    # VisitLifecycleService (replaces _preserve_cashier_visit_status).
    if payment.visit_id:
        from app.services.visit_lifecycle_service import VisitLifecycleService

        visit = VisitLifecycleService(
            db
        ).restore_operational_status_after_payment_change(
            visit_id=payment.visit_id,
            commit=False,
        )
        invariant_service.synchronize_linked_invoices(
            visit_id=payment.visit_id,
            payment_method=payment.method,
        )

    db.commit()
    if already_paid:
        return {"success": True, "message": "Платеж уже оплачен"}

    await _emit_payment_notification(
        db=db,
        payment=payment,
        current_user=current_user,
        change_type="paid_manual",
        patient_id=visit.patient_id if visit else None,
        visit=visit,
        extra_metadata={"confirmation_mode": "manual"},
    )
    return {"success": True, "status": "paid"}


@router.get("/payments/{payment_id}/refund-options", response_model=RefundOptions)
def get_refund_options(
    payment_id: int,
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
):
    """Preview the payment and service limits. The write verifies them again."""
    from app.services.payment_invariant_service import PaymentInvariantService

    try:
        lock_refund_evidence(db)
        visit_id = db.query(Payment.visit_id).filter_by(id=payment_id).scalar()
        if not visit_id:
            raise HTTPException(404, "Платёж не найден")
        # A preview must not make the clinician's NOWAIT admission fail.
        # POST locks and revalidates the visit, payment and every line limit.
        visit = db.get(Visit, visit_id, populate_existing=True)
        if visit is None:
            raise HTTPException(404, "Визит не найден")
        PaymentInvariantService(db).assert_no_processing_invoice_reservation([visit_id])
        payment = db.get(Payment, payment_id, options=[lazyload(Payment.payment_visits)], populate_existing=True)
        if (
            not payment or payment.visit_id != visit_id
            or payment.status not in {"paid", "completed"}
            or _cashier_refund_requires_reconciliation(payment)
            or _cashier_payment_available_amount(payment) <= 0
            or has_external_refund(db, payment_id)
        ):
            raise HTTPException(409, "Проверьте доступность возврата")
        return refund_options(db, visit, payment)
    except (FinancialFenceError, DBAPIError) as exc:
        db.rollback()
        raise HTTPException(503, "История возвратов временно недоступна") from exc


@router.post("/payments/{payment_id}/refund", response_model=RefundResponse)
async def refund_payment(
    payment_id: int,
    refund_data: RefundRequest,
    db: Session = Depends(deps.get_db),
    current_user=Depends(deps.require_roles("Admin", "Cashier")),
):
    """
    Частичный или полный возврат кассового платежа с постоянным ключом операции.
    """
    try:
        from sqlalchemy import DateTime, Numeric, bindparam
        from sqlalchemy import text as sql_text

        try:
            refund_amount_decimal = parse_money(refund_data.amount)
        except MoneyInputError as exc:
            raise HTTPException(
                status_code=422, detail="Некорректная сумма возврата"
            ) from exc
        client_request_id = str(refund_data.client_request_id)
        actor_id = current_user.id
        intent = json.dumps(
            [
                payment_id,
                format(refund_amount_decimal, "f"),
                refund_data.reason,
                actor_id,
                # Preserve the original single-service replay fingerprint.
                *([refund_data.visit_service_id, refund_data.whole_remaining]
                  if refund_data.visit_service_id is not None or refund_data.whole_remaining else []),
            ],
            ensure_ascii=True,
            separators=(",", ":"),
        )
        fingerprint = hashlib.sha256(intent.encode("utf-8")).hexdigest()
        replay_options = {
            "request_fingerprint": fingerprint,
            "current_user_id": actor_id,
        }

        lock_refund_evidence(db)
        replay = replay_payment_client_request(
            db, client_request_id, "refund", **replay_options
        )
        if replay is not None:
            return RefundResponse(**replay, reason=refund_data.reason)

        reference = db.query(Payment.visit_id).filter(Payment.id == payment_id).first()
        if reference is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Платеж не найден"
            )

        from app.services.payment_invariant_service import PaymentInvariantService

        invariant_service = PaymentInvariantService(db)
        visit_id = reference.visit_id
        if not visit_id:
            raise HTTPException(409, "Платёж без визита требует сверки")
        visit = invariant_service.lock_visit_for_payment_change(visit_id)
        payment = (
            db.query(Payment)
            .options(lazyload(Payment.payment_visits))
            .filter(Payment.id == payment_id)
            .populate_existing()
            .with_for_update(nowait=True, key_share=True)
            .first()
        )
        if payment is None or payment.visit_id != visit_id:
            raise HTTPException(
                status_code=409, detail="Платёж изменился. Повторите операцию"
            )
        replay = replay_payment_client_request(
            db, client_request_id, "refund", **replay_options
        )
        if replay is not None:
            return RefundResponse(**replay, reason=refund_data.reason)
        if payment.status not in {"paid", "completed"}:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Невозможно выполнить возврат для платежа со статусом '{payment.status}'",
            )
        if _cashier_refund_requires_reconciliation(payment):
            raise HTTPException(
                status_code=409, detail="Для возврата требуется сверка платежа"
            )

        # These writers hold the same Payment lock until their evidence commits.
        # A live external request or credit requires reconciliation before a
        # cashier may spend any of the same payment's balance.
        if has_external_refund(db, payment_id):
            raise HTTPException(
                status_code=409,
                detail="По платежу есть возврат другим способом. Требуется сверка",
            )

        debts = prepare_refund(
            db, visit, payment, refund_amount_decimal,
            visit_service_id=refund_data.visit_service_id,
            whole_remaining=refund_data.whole_remaining,
        )
        # Atomic refund: use SQL UPDATE with WHERE guard to prevent race condition.
        # Two concurrent requests could both read refunded_amount=0 and both pass
        # the available_for_refund check. This atomic UPDATE ensures only one wins.
        atomic_update = sql_text(
            """
                UPDATE payments
                SET refunded_amount = COALESCE(refunded_amount, 0) + :refund_amount,
                    refund_reason = :reason,
                    refunded_at = :now,
                    refunded_by = :user_id
                WHERE id = :payment_id
                  AND status IN ('paid', 'completed')
                  AND COALESCE(refunded_amount, 0) + :refund_amount <= amount
            """
        ).bindparams(
            bindparam("refund_amount", type_=Numeric(12, 2)),
            bindparam("now", type_=DateTime(timezone=True)),
        )
        result = db.execute(
            atomic_update,
            {
                "refund_amount": refund_amount_decimal,
                "reason": refund_data.reason,
                "now": datetime.now(UTC),
                "user_id": actor_id,
                "payment_id": payment_id,
            },
        )

        if result.rowcount == 0:
            # The payment status or refundable balance changed while waiting.
            db.rollback()
            db.refresh(payment)
            if payment.status not in ["paid", "completed"]:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Невозможно выполнить возврат для платежа со статусом '{payment.status}'",
                )
            already_refunded = payment.refunded_amount or Decimal("0")
            available = payment.amount - already_refunded
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Сумма возврата ({refund_data.amount}) превышает доступную ({available}). Возможно, возврат уже был выполнен.",
            )

        db.flush()
        db.refresh(payment)

        new_refunded_amount = payment.refunded_amount or Decimal("0")

        # Если возвращена вся сумма — статус "refunded"
        if new_refunded_amount >= payment.amount:
            # Issue #06 Phase 4b B3: Replaced direct payment.status = "refunded"
            # with billing_service.update_payment_status() to enforce payment
            # state machine validation. The atomic SQL guard above already
            # protected the refund_amount update; this ensures the status
            # transition is also validated.
            #
            # commit=False because we're inside the refund transaction —
            # the caller commits after this.
            from app.services.billing_service import BillingService

            payment = BillingService(db).update_payment_status(
                payment_id=payment.id,
                new_status="refunded",
                commit=False,
            )

            # Issue #06 Phase 3: delegate visit status normalization to
            # VisitLifecycleService (replaces _preserve_cashier_visit_status).
            if payment.visit_id:
                from app.services.visit_lifecycle_service import VisitLifecycleService

                VisitLifecycleService(
                    db
                ).restore_operational_status_after_payment_change(
                    visit_id=payment.visit_id,
                    commit=False,
                )

        if payment.visit_id:
            invariant_service.synchronize_linked_invoices(
                visit_id=payment.visit_id,
            )

        receipt = RefundResponse(
            visit_service_id=refund_data.visit_service_id,
            whole_remaining=refund_data.whole_remaining,
            id=payment.id,
            original_amount=payment.amount,
            currency=_cashier_payment_currency(payment.currency),
            refunded_amount=new_refunded_amount,
            remaining_amount=payment.amount - new_refunded_amount,
            reason=refund_data.reason,
            refunded_at=payment.refunded_at,
            status=payment.status,
        )
        snapshot = receipt.model_dump(mode="json", exclude={"reason"})
        snapshot["operation_amount"] = format(refund_amount_decimal, "f")
        if debts is not None:
            snapshot.update(service_receipt(db, visit, debts))
        replay = commit_with_client_request(
            db,
            client_request_id=client_request_id,
            endpoint="refund",
            response_payload=snapshot,
            created_by=actor_id,
            request_fingerprint=fingerprint,
        )
        if replay is not None:
            return RefundResponse(**replay, reason=refund_data.reason)

        refund_change_type = (
            "full_refund" if payment.status == "refunded" else "partial_refund"
        )
        refund_visit = (
            db.query(Visit).filter(Visit.id == payment.visit_id).first()
            if payment.visit_id
            else None
        )
        await _emit_payment_notification(
            db=db,
            payment=payment,
            current_user=current_user,
            change_type=refund_change_type,
            patient_id=refund_visit.patient_id if refund_visit else None,
            visit=refund_visit,
            reason=refund_data.reason,
            extra_metadata={
                "refund_amount": _decimal_to_float(refund_amount_decimal),
                "remaining_amount": _decimal_to_float(receipt.remaining_amount),
            },
        )

        return receipt

    except FinancialFenceError:
        db.rollback()
        raise HTTPException(
            status_code=503, detail="История возвратов временно недоступна"
        ) from None
    except DBAPIError as exc:
        db.rollback()
        code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)
        if code in {"55P03", "40001"}:
            raise HTTPException(
                status_code=409, detail="Платёж изменяется. Повторите операцию"
            ) from None
        if code == "42501":
            raise HTTPException(
                status_code=503, detail="История возвратов временно недоступна"
            ) from None
        raise
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        logger.exception("Unhandled cashier endpoint error")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


# ===================== ПЕЧАТЬ ЧЕКА =====================

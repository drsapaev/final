"""
API endpoints для кассира
Специальный модуль для работы с платежами и оплатами через CashierPanel
"""

import logging  # noqa: F401
from datetime import UTC, date, datetime  # noqa: F401
from decimal import Decimal  # noqa: F401
from typing import Any, Generic, Literal, TypeVar  # noqa: F401
from uuid import UUID  # noqa: F401

from fastapi import APIRouter, Depends, HTTPException, Query, status  # noqa: F401
from fastapi.responses import Response  # noqa: F401
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator  # noqa: F401
from sqlalchemy import or_  # noqa: F401
from sqlalchemy.exc import IntegrityError  # noqa: F401  # H-4: catch double-payment race
from sqlalchemy.orm import Session, joinedload  # noqa: F401

from app.api import deps  # noqa: F401
from app.models.patient import Patient  # noqa: F401
from app.models.payment import Payment  # noqa: F401
from app.models.user import User  # noqa: F401
from app.models.visit import Visit  # noqa: F401
from app.services.canonical_visit_service import (  # noqa: F401
    CanonicalVisitResolutionError,
    CanonicalVisitService,
)
from app.services.notifications import notification_sender_service  # noqa: F401
from app.services.payment_read_service import PaymentReadService  # noqa: F401
from app.services.payment_refund_guard import CASHIER_IMMEDIATE_PAID_METHODS
from app.services.payment_refund_guard import (
    local_refund_requires_reconciliation as _cashier_refund_requires_reconciliation,
)
from app.services.payment_refund_guard import (
    recorded_payment_currency as _cashier_payment_currency,  # noqa: F401
)

logger = logging.getLogger(__name__)

class CashierStatsResponse(BaseModel):
    """Агрегированная статистика для кассира.

    CSH-FE-036 (#3813 follow-up, 2026-11-02) — контракт сумм зафиксирован:
    ``total_amount``/``cash_amount``/``card_amount`` остаются ВАЛОВЫМИ
    поступлениями (исходные суммы платежей ``paid``/``completed`` без вычета
    возвратов; полностью возвращённые платежи покидают набор при переходе
    статуса в ``refunded`` и в валовые суммы не входят). Значение существующих
    полей НЕ меняется молча: интерфейс и отчётность продолжают читать те же
    величины. Дополнительно экспонируются поступления за вычетом возвратов
    (``refunded_amount`` + ``net_*``); ``pending_amount`` с CSH-FE-028
    (#3814) также считается за вычетом возвратов.
    """
    total_amount: Decimal = Field(
        ..., description="Валовые поступления: исходные суммы paid/completed, БЕЗ вычета возвратов"
    )
    cash_amount: Decimal = Field(
        ..., description="Валовые поступления наличными (gross, без вычета возвратов)"
    )
    card_amount: Decimal = Field(
        ..., description="Валовые поступления картой (gross, без вычета возвратов)"
    )
    refunded_amount: Decimal = Field(
        ..., description="Сумма возвратов по платежам, входящим в gross (частичные возвраты при статусе paid/completed)"
    )
    net_total_amount: Decimal = Field(
        ..., description="Поступления за вычетом возвратов: total_amount − refunded_amount"
    )
    net_cash_amount: Decimal = Field(
        ..., description="Наличные за вычетом возвратов"
    )
    net_card_amount: Decimal = Field(
        ..., description="Карта за вычетом возвратов"
    )
    pending_count: int
    pending_amount: Decimal = Field(
        ..., description="Ожидаемая задолженность; с CSH-FE-028 (#3814) считается за вычетом возвратов"
    )
    paid_count: int
    cancelled_count: int


class HourlyStatItem(BaseModel):
    hour: int
    count: int
    amount: Decimal


router = APIRouter()


CASHIER_PENDING_EXCLUDED_VISIT_STATUSES = (
    "canceled",
    "cancelled",
    "paid",
    "completed",
    "done",
    "closed",
)


def _preserve_cashier_visit_status(raw_status: str | None) -> str:
    """Payment belongs to Payment/discount_mode; legacy visit.status='paid' becomes operational waiting."""
    if not raw_status or raw_status == "paid":
        return "waiting"
    return raw_status


def _cashier_payment_status(payment: Payment) -> str:
    return str(payment.status or "").strip().lower()


def _cashier_payment_available_amount(payment: Payment) -> Decimal:
    return Decimal(str(payment.amount or 0)) - Decimal(str(payment.refunded_amount or 0))


def _cashier_payment_action_contract(payment: Payment) -> dict[str, Any]:
    payment_status = _cashier_payment_status(payment)
    can_confirm = payment_status not in {"paid", "completed", "cancelled", "refunded", "void"}
    can_cancel = payment_status in {"pending", "processing"}
    can_refund = (payment_status in {"paid", "completed"} and _cashier_payment_available_amount(payment) > 0
                  and not _cashier_refund_requires_reconciliation(payment))
    can_print_receipt = True

    action_flags = {
        "confirm": can_confirm,
        "cancel": can_cancel,
        "refund": can_refund,
        "print_receipt": can_print_receipt,
    }
    return {
        "available_actions": [
            action for action, allowed in action_flags.items() if allowed
        ],
        "can_confirm": can_confirm,
        "can_cancel": can_cancel,
        "can_refund": can_refund,
        "can_print_receipt": can_print_receipt,
    }


# ===================== МОДЕЛИ ДЛЯ КАССИРА =====================

class PendingPaymentItem(BaseModel):
    """Элемент ожидающий оплаты (сгруппированный по пациенту)"""
    id: int
    patient_id: int
    patient_name: str
    patient_iin: str | None = None
    visit_id: int | None = None  # Первый visit_id (для совместимости)
    visit_ids: list[int] = []  # Все visit_id этого пациента
    appointment_id: int | None = None
    services: list[dict[str, Any]] = []
    total_amount: Decimal
    paid_amount: Decimal = Decimal("0")
    remaining_amount: Decimal
    status: str
    created_at: datetime
    queue_number: str | None = None
    department: str | None = None
    payment_contract: str = "single_visit"
    payment_visit_id: int | None = None
    payment_visit_ids: list[int] = Field(default_factory=list)
    can_create_direct_payment: bool = True
    can_create_grouped_payment: bool = False

    model_config = ConfigDict(from_attributes=True)


class PaymentHistoryItem(BaseModel):
    """Элемент истории платежей"""
    refund_requires_selection: bool = False
    id: int
    patient_id: int
    patient_name: str
    visit_id: int | None = None
    services_names: list[str] = Field(
        default_factory=list,
        description="Наименования услуг визита в порядке добавления, без распределения суммы платежа.",
    )
    amount: Decimal
    refunded_amount: Decimal = Decimal("0")
    refundable_amount: Decimal = Decimal("0")
    currency: str | None = None
    method: str
    status: str
    created_at: datetime
    paid_at: datetime | None = None
    note: str | None = None
    cashier_name: str | None = None
    available_actions: list[str] = Field(default_factory=list)
    can_confirm: bool = False
    can_cancel: bool = False
    can_refund: bool = False
    can_print_receipt: bool = False

    model_config = ConfigDict(from_attributes=True)


T = TypeVar("T")

class PaginatedResponse(BaseModel, Generic[T]):
    items: list[T]
    total: int
    page: int
    size: int
    pages: int



# CSH-FE-039 (P1, follow-up audit 2026-11-02): прямая кассовая команда
# платежа закрывает его НЕМЕДЛЕННО (PaymentInvariantService создаёт
# Payment(status='paid', paid_at=now) без подтверждения провайдером).
# Через неё разрешены ТОЛЬКО методы с ручным документальным подтверждением
# кассира (cash — наличные, card — ручной терминал). Провайдерские методы
# (click/payme/kaspi) обязаны идти через payment_init_service
# (pending → провайдер → webhook → paid): кассир не может «провести» их
# одним POST без доказательства списания провайдером.
CASHIER_HOSTED_PROVIDER_METHODS = frozenset({"click", "payme", "kaspi"})


def _validate_immediate_paid_method(value: str) -> str:
    """Нормализует и проверяет метод прямой кассовой оплаты (CSH-FE-039).

    Возвращает каноническое значение метода; для провайдерских/неизвестных
    методов бросает ValueError (pydantic переводит его в 422).
    """
    normalized = str(value or "").strip().lower()
    if normalized in CASHIER_IMMEDIATE_PAID_METHODS:
        return normalized
    if normalized in CASHIER_HOSTED_PROVIDER_METHODS:
        raise ValueError(
            f"Метод «{normalized}» — провайдерская оплата: прямая кассовая "
            "команда не подтверждает списание провайдером и не может "
            "провести её как paid. Инициируйте оплату через провайдера "
            "(pending → webhook → paid)."
        )
    raise ValueError(
        f"Неизвестный метод оплаты: {value!r}. Разрешены: cash, card."
    )


def _validate_cash_tender(
    method: str, amount: Decimal, received: Decimal | None, change: Decimal | None
) -> tuple[Decimal | None, Decimal | None]:
    """CSH-FE-040 (follow-up audit 2026-11-02): кассовое «внесено/сдача».

    Модалка кассы считает сдачу локально, но прежний контракт сужал
    payload до visit_id/amount/method/note — документальное подтверждение
    (сколько получено, сколько сдано) терялось ДО записи. Инвариант:
    для cash «внесено = сумма + сдача» (и внесено ≥ суммы); поля либо
    оба, либо ни одного; для не-наличных методов полей быть не должно
    (там «внесено» бессмысленно). ValueError → 422.
    """
    if received is None and change is None:
        return None, None
    if method != "cash":
        raise ValueError(
            "Поля received_amount/change_due допустимы только для метода "
            "cash: для card/provider оплата проходит суммой платежа без "
            "наличной сдачи."
        )
    if received is None or change is None:
        raise ValueError(
            "Поля received_amount и change_due передаются вместе: "
            "внесённая сумма и сдача — одна запись кассира."
        )
    if received < amount:
        raise ValueError(
            f"Внесённая сумма ({received}) меньше суммы платежа ({amount})."
        )
    if received - amount != change:
        raise ValueError(
            f"Несходство сдачи: внесено {received}, платёж {amount}, "
            f"сдача должна быть {received - amount}, получено {change}."
        )
    return received, change

class CreatePaymentRequest(BaseModel):
    """Запрос на создание платежа"""
    visit_id: int | None = Field(None, description="ID визита")
    appointment_id: int | None = Field(None, description="ID записи")
    patient_id: int | None = Field(None, description="ID пациента")
    amount: Decimal = Field(..., gt=0, description="Сумма платежа")
    method: str = Field(default="cash", description="Метод оплаты (cash, card)")
    note: str | None = Field(None, description="Примечание")
    # CSH-FE-040: кассовое подтверждение «внесено/сдача» (только cash).
    received_amount: Decimal | None = Field(
        None, ge=0, description="Внесённая кассиром сумма (наличные, для чека)"
    )
    change_due: Decimal | None = Field(
        None, ge=0, description="Сдача: received_amount - amount (для чека)"
    )
    client_request_id: UUID | None = Field(
        None,
        description=(
            "Ключ идемпотентности (UUID), генерируется клиентом один раз "
            "на платёжный intent; повторный запрос с тем же ключом получает "
            "сохранённый ответ исходной операции вместо второго платежа"
        ),
    )

    # CSH-FE-039: немедленный paid допустим только для методов с ручным
    # подтверждением кассира; провайдерские методы требуют провайдер-флоу.
    @field_validator("method")
    @classmethod
    def _method_is_manually_receipted(cls, value: str) -> str:
        return _validate_immediate_paid_method(value)

    # CSH-FE-040: инвариант кассовой сдачи «внесено = сумма + сдача».
    @model_validator(mode="after")
    def _cash_tender_is_coherent(self) -> "CreatePaymentRequest":
        _validate_cash_tender(self.method, self.amount, self.received_amount, self.change_due)
        return self


class PaymentResponse(BaseModel):
    """Ответ при создании/получении платежа"""
    id: int
    visit_id: int | None = None
    patient_id: int | None = None
    amount: Decimal
    currency: str | None = None
    method: str
    status: str
    created_at: datetime
    paid_at: datetime | None = None
    note: str | None = None

    model_config = ConfigDict(from_attributes=True)


class CreateGroupedPaymentRequest(BaseModel):
    """Backend-owned allocation request for grouped cashier payment rows."""
    visit_ids: list[int] = Field(..., min_length=1, description="Visit ids from a cashier grouped pending-payment row")
    patient_id: int | None = Field(None, description="Expected patient id for all grouped visits")
    amount: Decimal = Field(..., gt=0, description="Total payment amount to allocate")
    method: str = Field(default="cash", description="Payment method (cash, card)")
    note: str | None = Field(None, description="Payment note")
    # CSH-FE-040: кассовое подтверждение «внесено/сдача» (только cash).
    received_amount: Decimal | None = Field(
        None, ge=0, description="Cash tendered by the cashier (receipt provenance)"
    )
    change_due: Decimal | None = Field(
        None, ge=0, description="Change due: received_amount - amount (receipt provenance)"
    )
    client_request_id: UUID | None = Field(
        None,
        description=(
            "Ключ идемпотентности (UUID), генерируется клиентом один раз "
            "на платёжный intent; повторный запрос с тем же ключом получает "
            "сохранённый ответ исходной аллокации вместо повторного списания"
        ),
    )

    # CSH-FE-039: сгруппированный путь делит тот же немедленный paid-контракт
    # — те же ограничения провенанса метода, что и у одиночного платежа.
    @field_validator("method")
    @classmethod
    def _method_is_manually_receipted(cls, value: str) -> str:
        return _validate_immediate_paid_method(value)

    # CSH-FE-040: инвариант кассовой сдачи «внесено = сумма + сдача».
    @model_validator(mode="after")
    def _cash_tender_is_coherent(self) -> "CreateGroupedPaymentRequest":
        _validate_cash_tender(self.method, self.amount, self.received_amount, self.change_due)
        return self


class GroupedPaymentAllocationItem(BaseModel):
    """One backend-owned payment allocation leg."""
    visit_id: int
    payment_id: int
    amount: Decimal
    remaining_before: Decimal
    remaining_after: Decimal


class GroupedPaymentResponse(BaseModel):
    """Response for backend-owned grouped cashier payment allocation."""
    patient_id: int
    amount: Decimal
    currency: str | None = None
    method: str
    status: str
    created_at: datetime
    payments: list[PaymentResponse]
    allocations: list[GroupedPaymentAllocationItem]


class CashierReceiptCheck(BaseModel):
    """The exact original payment intent, with no receipt or patient details."""

    model_config = ConfigDict(extra="forbid")
    client_request_id: UUID
    endpoint: Literal["single", "grouped"]
    patient_id: int = Field(gt=0)
    visit_ids: list[int] = Field(min_length=1)
    amount: Decimal = Field(gt=0)
    method: Literal["cash", "card"]

    @model_validator(mode="after")
    def _check_visits(self) -> "CashierReceiptCheck":
        if any(key <= 0 for key in self.visit_ids) or (
            self.endpoint == "single" and len(self.visit_ids) != 1
        ):
            raise ValueError("Invalid cashier visit allocation")
        return self


class CashierReceiptStatus(BaseModel):
    """False means no matching committed receipt is visible yet."""

    confirmed: bool


class CancelPaymentRequest(BaseModel):
    """Запрос на отмену платежа"""
    reason: str | None = None


class RefundLine(BaseModel):
    visit_service_id: int
    name: str
    line_total: Decimal
    refundable_amount: Decimal


class RefundOptions(BaseModel):
    payment_id: int
    remaining_amount: Decimal
    requires_selection: bool
    lines: list[RefundLine]


class RefundRequest(BaseModel):
    """Запрос на возврат средств"""
    visit_service_id: int | None = Field(None, gt=0, strict=True)
    whole_remaining: bool = Field(False, strict=True)
    amount: Decimal = Field(..., gt=0, description="Сумма возврата")
    reason: str = Field(..., min_length=3, description="Причина возврата")
    client_request_id: UUID = Field(..., description="Постоянный ключ одной операции возврата")


class RefundResponse(BaseModel):
    """Ответ на запрос возврата"""
    visit_service_id: int | None = None
    whole_remaining: bool = False
    id: int
    original_amount: Decimal
    currency: str | None = None
    refunded_amount: Decimal
    remaining_amount: Decimal
    reason: str
    refunded_at: datetime
    status: str


# ===================== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ =====================

def get_patient_name(patient: Patient | None, patient_id: int) -> str:
    """Получить имя пациента"""
    if patient:
        if hasattr(patient, 'short_name') and callable(patient.short_name):
            return patient.short_name()
        elif hasattr(patient, 'fio') and patient.fio:
            return patient.fio
        else:
            # Собираем из полей
            parts = []
            if hasattr(patient, 'last_name') and patient.last_name:
                parts.append(patient.last_name)
            if hasattr(patient, 'first_name') and patient.first_name:
                parts.append(patient.first_name)
            if hasattr(patient, 'middle_name') and patient.middle_name:
                parts.append(patient.middle_name)
            if parts:
                return " ".join(parts)
    return f"Пациент #{patient_id}"


def _decimal_to_float(value: Any) -> float | None:
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _cashier_visit_total_amount(visit: Visit) -> Decimal:
    total_cost = Decimal("0")
    if hasattr(visit, "services") and visit.services:
        for visit_service in visit.services:
            price = (
                Decimal(str(visit_service.price))
                if hasattr(visit_service, "price") and visit_service.price
                else Decimal("0")
            )
            quantity = (
                Decimal(str(visit_service.qty))
                if hasattr(visit_service, "qty") and visit_service.qty
                else Decimal("1")
            )
            total_cost += price * quantity

    if total_cost == Decimal("0"):
        if hasattr(visit, "total_price") and visit.total_price:
            total_cost = Decimal(str(visit.total_price))
        elif hasattr(visit, "total_amount") and visit.total_amount:
            total_cost = Decimal(str(visit.total_amount))

    return total_cost


def _cashier_paid_amounts_by_visit_id(db: Session, visit_ids: list[int]) -> dict[int, Decimal]:
    """Net settled (unrefunded) paid amounts per visit — canonical SSOT delegate.

    CSH-FE-028: this helper used to sum gross ``Payment.amount`` and diverged
    from ``PaymentInvariantService.compute_paid_amount`` after partial refunds
    (a 70 000 refund from a paid 100 000 visit still counted as 100 000 paid,
    hiding the re-opened debt). It is now a thin delegate over the canonical
    batch netting so the pending list, stats, grouped allocation and the
    direct-payment pre-check all agree with the invariant service.
    """
    from app.services.payment_invariant_service import PaymentInvariantService

    return PaymentInvariantService(db).compute_net_paid_amounts_by_visit_id(visit_ids)


def _cashier_external_refunds_by_payment_id(
    db: Session, payment_ids: list[int]
) -> dict[int, Decimal]:
    """Completed refunds recorded OUTSIDE ``Payment.refunded_amount`` — SSOT delegate.

    CSH-FE-036 (#3830 review follow-up): the force-majeure legs return money
    without touching the payment column — a deposit credit rows a
    ``DepositTransaction`` CREDIT (completed by construction, the patient
    balance already rose) and a bank claim is money-returned only at
    ``RefundRequest.status == 'completed'``. Thin delegate over the canonical
    invariant so the stats endpoint and the invariant service agree.
    """
    from app.services.payment_invariant_service import PaymentInvariantService

    return PaymentInvariantService(db).compute_completed_refunds_by_payment_id(
        payment_ids
    )


async def _emit_payment_notification(
    *,
    db: Session,
    payment: Payment,
    current_user: Any,
    change_type: str,
    patient_id: int | None = None,
    visit: Visit | None = None,
    reason: str | None = None,
    extra_metadata: dict[str, Any] | None = None,
) -> None:
    """Emit canonical payment_notification for patient inbox without breaking cashier flow."""
    try:
        resolved_visit = visit
        if resolved_visit is None and payment.visit_id:
            resolved_visit = db.query(Visit).filter(Visit.id == payment.visit_id).first()

        resolved_patient_id = patient_id or (resolved_visit.patient_id if resolved_visit else None)
        if not resolved_patient_id:
            return

        patient = db.query(Patient).filter(Patient.id == resolved_patient_id).first()
        if not patient or not patient.user_id:
            return

        recipient = (
            db.query(User)
            .filter(User.id == patient.user_id, User.is_active.is_(True))
            .first()
        )
        if not recipient:
            return

        currency = _cashier_payment_currency(getattr(payment, "currency", None))
        # A final refund may itself return just the balance after earlier
        # partial refunds. Never describe the original charge as this refund.
        refund = change_type in {"partial_refund", "full_refund"}
        amount_value = _decimal_to_float(
            (extra_metadata or {}).get("refund_amount") if refund else payment.amount
        )
        metadata: dict[str, Any] = {
            "payment_id": payment.id,
            "visit_id": payment.visit_id,
            "patient_id": resolved_patient_id,
            "payment_status": payment.status,
            "payment_method": getattr(payment, "method", None),
            "change_type": change_type,
        }
        if currency is not None:
            metadata["currency"] = currency
        if amount_value is not None:
            metadata["amount"] = amount_value
        if reason:
            metadata["reason"] = reason
        if extra_metadata:
            metadata.update(extra_metadata)

        title_map = {
            "paid": "Оплата подтверждена",
            "paid_manual": "Оплата подтверждена",
            "cancelled": "Платеж отменен",
            "partial_refund": "Частичный возврат выполнен",
            "full_refund": "Возврат выполнен",
            "failed": "Платеж не выполнен",
        }
        message_map = {
            "paid": "Ваш платеж успешно проведен.",
            "paid_manual": "Ваш платеж подтвержден кассиром.",
            "cancelled": "Платеж был отменен.",
            "partial_refund": "Выполнен частичный возврат по вашему платежу.",
            "full_refund": "Средства по вашему платежу полностью возвращены.",
            "failed": "Не удалось завершить платеж.",
        }
        title = title_map.get(change_type, "Обновление статуса платежа")
        message = message_map.get(change_type, "Статус платежа обновлен.")
        if amount_value is not None and currency is not None:
            message = f"{message} Сумма: {amount_value:,.2f} {currency}."

        await notification_sender_service.send_canonical_notification_to_user(
            db=db,
            recipient=recipient,
            event_type="payment_notification",
            title=title,
            message=message,
            source_module="cashier",
            metadata=metadata,
            deep_link="/patient",
            severity="warning" if change_type in {"cancelled", "failed", "full_refund"} else "info",
            priority="high" if change_type in {"cancelled", "failed", "full_refund"} else "normal",
            actor_id=getattr(current_user, "id", None),
            actor_role=getattr(current_user, "role", None),
            entity_type="payment",
            entity_id=str(payment.id),
        )
    except Exception as notify_error:
        logger.warning(
            "[FIX:NOTIFICATIONS] failed to emit payment_notification",
            extra={
                "payment_id": getattr(payment, "id", None),
                "visit_id": getattr(payment, "visit_id", None),
                "change_type": change_type,
                "error": str(notify_error),
            },
        )


# ===================== API ENDPOINTS =====================


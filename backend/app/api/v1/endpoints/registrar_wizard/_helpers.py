"""Registrar wizard helpers, schemas, and utilities.

Split from registrar_wizard.py (3533 LOC → modular).
"""

from __future__ import annotations

"""
API endpoints для мастера регистрации с поддержкой корзины
Расширение существующего registrar_integration.py
"""

import asyncio  # noqa: F401
import logging  # noqa: F401
from datetime import UTC, date, datetime, timedelta  # noqa: F401
from decimal import Decimal  # noqa: F401
from typing import Any  # noqa: F401

from fastapi import (  # noqa: F401
    APIRouter,
    Body,
    Depends,
    HTTPException,
    Query,
    Response,
    status,
)
from pydantic import BaseModel, Field, PositiveInt, model_validator  # noqa: F401
from sqlalchemy import String, literal  # noqa: F401
from sqlalchemy.orm import Session, joinedload

from app.api.deps import get_db, require_roles  # noqa: F401
from app.crud import clinic as crud_clinic  # noqa: F401
from app.crud import online_queue as crud_queue  # noqa: F401
from app.crud.appointment import appointment as crud_appointment  # noqa: F401
from app.crud.queue_resource_routing import resolve_tag_resource  # noqa: F401
from app.models.clinic import ClinicSettings, Doctor  # noqa: F401
from app.models.doctor_price_override import DoctorPriceOverride  # noqa: F401
from app.models.patient import Patient  # noqa: F401
from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit  # noqa: F401
from app.models.service import Service  # noqa: F401
from app.models.user import User  # noqa: F401
from app.models.visit import Visit, VisitService  # noqa: F401
from app.services.notifications import notification_sender_service  # noqa: F401
from app.services.online_queue_new_service import (  # noqa: F401
    OnlineQueueNewDomainError,
    OnlineQueueNewService,
)
from app.services.payment_provider_manager_factory import (
    get_payment_manager,  # noqa: F401
)
from app.services.queue_service import queue_service  # noqa: F401
from app.services.registrar_doctor_eligibility import (  # noqa: F401
    accepted_specialty_variants_for_department_key as _accepted_specialty_variants_for_department_key,
)
from app.services.registrar_doctor_eligibility import (
    assert_doctor_eligible_for_service,
    resource_routed_tags_for_day,
    service_has_explicit_doctor_assignment,
    service_requires_doctor_selection,
)
from app.services.registrar_edit_delta_service import (  # noqa: F401
    RegistrarEditDeltaItem,
    RegistrarEditDeltaService,
)
from app.services.registrar_wizard_queue_assignment_service import (  # noqa: F401
    RegistrarWizardQueueAssignmentService,
)
from app.services.service_mapping import (  # noqa: F401
    get_service_code,
    normalize_service_code,
)
from app.services.visits_api_service import VisitsApiService  # noqa: F401

logger = logging.getLogger(__name__)

router = APIRouter()


def _ensure_visit_doctor_access(db: Session, visit: Visit, current_user: User) -> None:
    if current_user.role == "Admin" or current_user.is_superuser:
        return
    if current_user.role != "Doctor":
        return

    doctor = (
        db.query(Doctor)
        .filter(Doctor.user_id == current_user.id, Doctor.active.is_(True))
        .first()
    )
    if not doctor:
        raise HTTPException(status_code=403, detail="Access denied")
    if visit.doctor_id == doctor.id:
        return

    assigned_doctor = db.query(Doctor).filter(Doctor.id == visit.doctor_id).first()
    # Legacy writers sometimes stored User.id in Visit.doctor_id. Keep that
    # compatibility only when the value is not another real Doctor row.
    if not assigned_doctor and visit.doctor_id == current_user.id:
        return
    if assigned_doctor and assigned_doctor.user_id == current_user.id:
        return

    raise HTTPException(status_code=403, detail="Access denied")


# ===================== СХЕМЫ ДЛЯ КОРЗИНЫ =====================


class ServiceItemRequest(BaseModel):
    service_id: int
    quantity: int = Field(default=1, ge=1)
    # Codex R8 #3095 (P2): 2 десятичных знака — та же точность, что и у
    # PostgreSQL Numeric(12,2) при сохранении. Раньше quote округлял строку
    # до 2dp ПЕРЕД токеном, а путь сохранения аккумулировал сырое значение
    # (1.005 → подтверждено 1.00, счёт 1.01); ограничение DTO делает обе
    # стороны согласованными на единой точности.
    custom_price: Decimal | None = Field(default=None, max_digits=12, decimal_places=2)


class VisitRequest(BaseModel):
    doctor_id: int | None = None  # Может быть None для лабораторных услуг
    services: list[ServiceItemRequest]
    visit_date: date
    visit_time: str | None = None  # HH:MM
    department: str | None = None
    notes: str | None = None


class CartRequest(BaseModel):
    diagnostic_referral_id: int | None = Field(default=None, gt=0)
    additional_diagnostic_referral_ids: list[PositiveInt] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_referral_group(self):
        extra = self.additional_diagnostic_referral_ids
        if extra and (
            self.diagnostic_referral_id is None
            or self.diagnostic_referral_id in extra
            or len(extra) != len(set(extra))
        ):
            raise ValueError("A unique primary referral and distinct additions are required")
        return self

    patient_id: int
    visits: list[VisitRequest]
    today_only: bool = Field(
        default=False,
        description="Require a ticket in today's clinic queue for each visit and an Idempotency-Key header.",
    )
    discount_mode: str = Field(default="none")  # none|repeat|benefit|all_free
    payment_method: str = Field(default="cash")  # cash|card|online|click|payme
    all_free: bool = Field(default=False)  # Чекбокс "All Free"
    notes: str | None = None
    # Codex R3 #3095 (P1): токен подтверждённой квоты. Если передан — save
    # перепроверяет цены/настройки на момент подтверждения; расхождение =
    # 409 (прайс изменился после подтверждения). None = обратная
    # совместимость для внешних API-вызовов (мастер всегда передаёт токен).
    quote_token: str | None = None


class CartResponse(BaseModel):
    success: bool
    message: str
    invoice_id: int
    visit_ids: list[int]
    total_amount: Decimal
    queue_numbers: dict[
        int, list[dict]
    ]  # visit_id -> [{"queue_tag": str, "number": int, "queue_id": int}]
    print_tickets: list[dict[str, Any]]
    created_visits: list[dict[str, Any]] | None = None  # Информация о созданных визитах


class EditDeltaPatientData(BaseModel):
    full_name: str | None = None
    phone: str | None = None
    birth_date: date | None = None
    sex: str | None = None
    address: str | None = None


class EditDeltaServiceItem(BaseModel):
    service_id: int
    quantity: int = Field(default=1, ge=0)
    # Codex R11 #3095 (P2): the edit-delta QUOTE must mirror the command's
    # create-path gate — an item that would create a new queue entry needs a
    # resolvable specialist when no active queue exists for the tag/date.
    # Without the specialist context on the quote item the gate cannot
    # distinguish a command the save accepts from one it rejects with 400
    # AFTER the registrar confirmed the price.
    # Codex R13 #3095 (P2): the save-time token revalidation mirrors this
    # specialist too — see apply_registrar_cart_edit_delta.
    specialist_id: int | None = None
    # Codex R8 #3115 (P1): идентичность исходной записи позиции — при одном
    # service_id под разными врачами/записями правится ИМЕННО названная
    # запись, а не ближайшая по глобальному preferred-набору.
    queue_entry_id: int | None = None


class EditDeltaRequest(BaseModel):
    patient_id: int
    target_date: date = Field(default_factory=date.today)
    payment_method: str = Field(default="cash")
    discount_mode: str = Field(default="none")
    all_free: bool = Field(default=False)
    patient_data: EditDeltaPatientData | None = None
    services: list[EditDeltaServiceItem] = Field(default_factory=list)
    existing_queue_entry_ids: list[int] = Field(default_factory=list)
    # R-08 fix: optimistic locking — map of entry_id → ISO updated_at string.
    # Frontend передаёт updated_at каждой existing entry при последнем чтении.
    # Если какая-либо entry была изменена другим пользователем — 409 Conflict.
    expected_entry_updated_at: dict[int, str] = Field(default_factory=dict)
    # Codex R4 #3095 (P1): привязка подтверждённой edit-квоты к команде.
    # apply_registrar_cart_edit_delta пересчитывает цены на текущем каталоге
    # (правила edit_delta) и отклоняет устаревший токен с 409 — подтверждённая
    # сумма не может «тихо» разойтись с фактическим начислением.
    quote_token: str | None = None


class EditDeltaResponse(BaseModel):
    success: bool
    message: str
    invoice_id: int | None = None
    visit_ids: list[int] = Field(default_factory=list)
    total_amount: Decimal = Decimal("0")
    queue_numbers: dict[int, list[dict[str, Any]]] = Field(default_factory=dict)
    print_tickets: list[dict[str, Any]] = Field(default_factory=list)
    created_visits: list[dict[str, Any]] = Field(default_factory=list)
    updated_queue_entries: list[dict[str, Any]] = Field(default_factory=list)
    # W2-PR2: фактическая (каноническая) дата, в которую легли правки —
    # день редактируемых записей; может отличаться от запрошенной.
    target_date: str | None = None


class MarkPaidRequest(BaseModel):
    # REG-AUDIT-28 P0-2: validate amount is positive and reasonable
    amount: Decimal | None = Field(
        None, gt=0, le=Decimal("1000000000"), decimal_places=2
    )
    method: str | None = Field(default="cash")
    payment_snapshot: str | None = Field(default=None, max_length=64)


class RegistrarRecordRef(BaseModel):
    record_kind: str
    record_id: int


class RegistrarRecordActionRequest(BaseModel):
    action: str
    record_kind: str | None = None
    record_id: int | None = None
    records: list[RegistrarRecordRef] | None = None
    reason: str | None = None
    # REG-AUDIT-28 P0-2: validate amount is positive and reasonable
    amount: Decimal | None = Field(
        None, gt=0, le=Decimal("1000000000"), decimal_places=2
    )
    method: str | None = Field(default="cash")
    payment_snapshot: str | None = Field(default=None, max_length=64)


class RegistrarPaymentSummaryRequest(BaseModel):
    records: list[RegistrarRecordRef] = Field(min_length=1, max_length=100)


class RegistrarVisitPaymentSummary(BaseModel):
    visit_id: int
    total_amount: Decimal
    paid_amount: Decimal
    remaining_amount: Decimal
    payment_status: str
    payment_type: str | None = None


class RegistrarPaymentSummary(BaseModel):
    total_amount: Decimal
    paid_amount: Decimal
    remaining_amount: Decimal
    payment_status: str
    can_pay: bool
    snapshot: str
    visits: list[RegistrarVisitPaymentSummary]


class RegistrarRecordActionItemResponse(BaseModel):
    record_kind: str
    record_id: int
    success: bool
    skipped: bool = False
    status: str | None = None
    payment_status: str | None = None
    error: str | None = None
    result: dict[str, Any] | None = None


class RegistrarRecordActionResponse(BaseModel):
    action: str
    success: bool
    success_count: int
    skipped_count: int
    failed_count: int
    results: list[RegistrarRecordActionItemResponse]
    payment_summary: RegistrarPaymentSummary | None = None


class RepeatEligibilityCandidate(BaseModel):
    service_id: int
    doctor_id: int | None = None
    visit_date: date
    candidate_key: str | None = None


class RepeatEligibilityPreviewRequest(BaseModel):
    patient_id: int
    candidates: list[RepeatEligibilityCandidate] = Field(default_factory=list)


class RepeatEligibilityPreviewItem(BaseModel):
    candidate_key: str | None = None
    service_id: int
    doctor_id: int | None = None
    visit_date: date
    eligible: bool
    reason: str
    repeat_window_days: int
    repeat_discount_percent: int


class RepeatEligibilityPreviewResponse(BaseModel):
    patient_id: int
    items: list[RepeatEligibilityPreviewItem]


# ===================== FIX D: КВОТА ЦЕН КОРЗИНЫ (read-only preview) =====================


class CartQuoteItemRequest(BaseModel):
    service_id: int
    quantity: int = Field(default=1, ge=0)
    # Codex R1 #3095 (P2): зеркало ServiceItemRequest.custom_price — иначе
    # квота считала каталоговую цену, а /registrar/cart считал инвойс по
    # врачебной переопределённой цене, и подтверждение расходилось со счётом.
    # Codex R8 #3095 (P2): та же точность 2dp (см. ServiceItemRequest).
    custom_price: Decimal | None = Field(default=None, max_digits=12, decimal_places=2)
    # W2-PR1: маршрутизация edit-дельты учитывает врача (ADR-001: явный
    # specialist_id не сливается в чужую очередь того же queue_tag) — квота
    # маршрутизирует позицию ИДЕНТИЧНО команде; None = «врач не указан».
    # Codex R11 #3095 (P2): тот же контекст зеркалит гейт создания команды —
    # позиция без активной записи того же дня требует резолвимого
    # специалиста, когда для queue_tag/даты нет активной очереди; без него
    # квота подтверждала цену команды, возвращавшей на сохранении 400.
    specialist_id: int | None = None
    # Codex R8 #3115 (P1): зеркало EditDeltaServiceItem.queue_entry_id —
    # квота маршрутизирует позицию по ТЕМ ЖЕ правилам, что и команда.
    queue_entry_id: int | None = None


class CartQuoteRequest(BaseModel):
    items: list[CartQuoteItemRequest] = Field(default_factory=list)
    discount_mode: str = Field(default="none")  # none|repeat|benefit
    all_free: bool = Field(default=False)
    # Codex R1 #3095 (P1): 'cart' — правила пути сохранения /registrar/cart
    # (_apply_service_discount), 'edit_delta' — точные правила
    # /registrar/cart/edit-delta (каталог и сохранённые цены строк).
    # All Free и льготы требуют отдельного согласования.
    # Codex R2 #3095 (P1): 'full_update' — правила
    # /queue/online-entry/{id}/full-update
    # (_full_update_create_single_independent_entry: консультация при
    # repeat → 0, All Free сохраняет обычную цену до решения;
    # custom_price в контракте маршрута не участвует). Квота обязана
    # выбирать контракт по фактическому маршруту команды, а не по editMode.
    pricing_mode: str = Field(default="cart", pattern="^(cart|edit_delta|full_update)$")
    # Codex R6 #3095 (P2): контекст edit-delta — квота обязана биллить ту же
    # дельту, что и команда: если добавляемая услуга направляется в активную
    # запись того же дня, УЖЕ содержащую услугу,
    # RegistrarEditDeltaService._append_to_existing_entry биллит только
    # max(запрошено − уже есть, 0), а не полное количество. cart/full_update
    # и legacy-вызовы оставляют поля пустыми — квота считается по полному
    # количеству, как раньше.
    patient_id: int | None = None
    target_date: date | None = None
    preferred_entry_ids: list[int] = Field(default_factory=list)


class CartQuoteItemResponse(BaseModel):
    service_id: int
    service_name: str
    unit_price: Decimal  # базовая цена услуги (до скидки)
    quantity: int
    discount_percent: int  # применённая скидка (для отображения)
    final_price: Decimal  # unit_price × quantity со скидкой


class CartQuoteResponse(BaseModel):
    items: list[CartQuoteItemResponse]
    total_amount: Decimal
    currency: str | None  # null when the route cannot yet establish one
    approval_status: str  # "approved" | "pending" (all_free без автоодобрения)
    # Codex R3 #3095 (P1): привязка подтверждённой квоты к команде сохранения.
    # /registrar/cart пересчитывает квоту на текущих ценах/настройках и
    # отклоняет устаревший токен с 409 — подтверждённая сумма не может
    # «тихо» разойтись с invoice после изменения цены администратором.
    quote_token: str = ""


# ===================== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ =====================


def _assert_cart_doctor_eligibility(
    db: Session,
    visits: list[Any],
    *,
    doctor_map: dict[int, Doctor] | None = None,
    service_map: dict[int, Service] | None = None,
) -> None:
    """RQ-05.a: серверная валидация допустимости врача при записи в корзину.

    E-023 трассировка: requires_doctor на пути сохранения корзины не
    проверялся НИГДЕ — визит с requires_doctor=true услугой сохранялся без
    врача (DTO делает doctor_id опциональным «для лабораторных»), с
    неактивным врачом, с врачом чужой специальности; несуществующий врач
    падал 500-й по FK IntegrityError. Гейт вызывается ДО prelock
    advisory-замков и первой записи корзины: отклонённая корзина не
    оставляет частичного состояния и не участвует в lock-ordering.

    Семантика зеркалирует каталог регистратуры:
    - услуга с requires_doctor=true или is_consultation=true требует врача;
    - врач обязан существовать и быть активным;
    - при наличии у услуги department_key специальность врача сверяется
      с SSOT-таблицей вариантов; услуги без department_key специальность
      не проверяют (существующие тесты/данные key не заполняют).

    ``doctor_map`` — внешний снапшот докторов (используется locked-
    ревалидацией P1-2 ниже); отсутствие id в мапе трактуется как 404 —
    между первой проверкой и ревалидацией строка могла быть удалена.
    """
    if service_map is None:
        # The intermediate recheck follows acquisition of the doctor locks.
        # Refresh instead of consulting the earlier routing snapshot.
        service_ids = sorted(
            {item.service_id for visit in visits for item in visit.services}
        )
        services = (
            db.query(Service).filter(Service.id.in_(service_ids)).populate_existing().all()
        )
        service_map = {service.id: service for service in services}
    if not service_map:
        return

    doctor_ids = sorted({visit.doctor_id for visit in visits if visit.doctor_id})
    resolved_map: dict[int, Doctor] = doctor_map or {}
    if doctor_ids and doctor_map is None:
        doctors = (
            db.query(Doctor)
            .options(joinedload(Doctor.user))
            .filter(Doctor.id.in_(doctor_ids))
            .all()
        )
        resolved_map = {doctor.id: doctor for doctor in doctors}

    # Batch only WITHIN this check. After prelocks or a catalog refresh,
    # a new check must see freshly committed routing and registry changes.
    tags_by_day: dict[date, set[str]] = {}
    checks: list[tuple[VisitRequest, Service]] = []
    for visit in visits:
        # PR #3511 review P1 (round 5): the pre-filter feeds the canonical
        # guard, so it must mirror the guard's own entry condition — a
        # service explicitly pinned via ``Service.doctor_id`` (flags unset)
        # used to be dropped HERE and never reached the exact-doctor check.
        required = [
            service
            for item in visit.services
            if (service := service_map.get(item.service_id)) is not None
            and (
                service_requires_doctor_selection(service)
                or service_has_explicit_doctor_assignment(service)
            )
        ]
        for service in required:
            checks.append((visit, service))
            tag = service.queue_tag or ""
            if not service.is_consultation:
                tag = tag.strip()
            if tag:
                tags_by_day.setdefault(visit.visit_date, set()).add(tag)

    routed = {
        day: resource_routed_tags_for_day(db, day, queue_tags=tags)
        for day, tags in tags_by_day.items()
    }
    for visit, service in checks:
        assert_doctor_eligible_for_service(
            db,
            service,
            visit.doctor_id,
            doctor_map=resolved_map,
            target_date=visit.visit_date,
            resource_routed_tags=routed.get(visit.visit_date),
        )


def _revalidate_cart_doctor_eligibility_locked(
    db: Session, visits: list[Any], *, max_attempts: int = 3
) -> dict[int, Doctor]:
    """PR #3438 review P1-2 (+ round-2 P1): атомарная eligibility врача.

    Первый вызов ``_assert_cart_doctor_eligibility`` читает Doctor/User
    обычным SELECT — между проверкой и единственным коммитом корзины
    успевает закоммититься деактивация/понижение врача (admin), и корзина
    создаёт Visit/QueueEntry уже неактивному или переведённому врачу.

    Фикс — перечитывание под row-lock'ами ПОСЛЕ (day, tag) prelock-ов и ДО
    первого INSERT, в ГЛОБАЛЬНОМ порядке ``User → Doctor``:

    1. pre-read связки ``Doctor.id → Doctor.user_id`` (без локов — набор
       владельцев для User-лока можно вычислить только по текущей карте);
    2. ``User FOR SHARE`` (sorted user_id);
    3. ``Doctor FOR SHARE`` (sorted doctor_id);
    4. re-check связки под Doctor-локом.

    Round-2 P1 (AB-BA): порядок обязан совпадать с каноническим
    ``UserManagementService.update_user`` — ``lock_user_candidate_state``
    берёт ``users FOR UPDATE``, затем деактивация/понижение зеркалируется
    ``_sync_doctor_active`` в ``UPDATE doctors``. Прежний порядок
    ``Doctor → User`` давал живой deadlock: корзина держит Doctor FOR
    SHARE и ждёт User FOR SHARE, admin держит User FOR UPDATE и ждёт
    UPDATE doctors → SQLSTATE 40P01. Порядок ``users → user_profiles →
    phone advisory`` из patient_phone_scope остаётся префиксом: наш User
    FOR SHARE следует тому же users-первым правилу.

    Re-check связки: re-link владельца (``doctors.user_id`` сменился
    между pre-read и Doctor-локом, напр. detach_owner при удалении
    аккаунта) оставил бы НОВОГО владельца незаблокированным — даём
    ограниченное число повторов на свежей карте; при исчерпании — 409
    (регистратор просто повторяет сохранение).

    - concurrent eligibility-changing UPDATE (Doctor.active/specialty,
      User.is_active/role) блокируется до коммита корзины;
    - уже закоммиченное изменение ВИДИМО ревалидации → корзина
      отклонена, ни одного Visit/Invoice/QueueEntry;
    - FOR SHARE совместим с FK KEY-SHARE визитов; advisory (day, tag)
      prelock'и остаются ПЕРВЫМИ — инверсии против GraphQL joinQueue нет.

    SQLite (тесты): with_for_update — no-op, семантика sequential.
    """
    doctor_ids = sorted({visit.doctor_id for visit in visits if visit.doctor_id})
    if not doctor_ids:
        return {}

    for attempt in range(1, max_attempts + 1):
        # Phase 1 — unlocked pre-read of the owner linkage (tuple columns:
        # no identity-map pollution, always a fresh READ COMMITTED
        # snapshot on retry).
        linkage: dict[int, int | None] = dict(
            db.query(Doctor.id, Doctor.user_id).filter(Doctor.id.in_(doctor_ids)).all()
        )
        owner_ids = sorted({uid for uid in linkage.values() if uid is not None})

        # Phase 2 — owner User rows FOR SHARE FIRST (sorted user_id): the
        # users -> doctors order of the canonical update_user(); locking
        # doctors first deadlocks against a concurrent deactivate/demote.
        owners: dict[int, User] = {}
        if owner_ids:
            locked_users = (
                db.query(User)
                .filter(User.id.in_(owner_ids))
                .order_by(User.id)
                .with_for_update(read=True)
                .populate_existing()
                .all()
            )
            owners = {user.id: user for user in locked_users}

        # Phase 3 — Doctor rows FOR SHARE (sorted doctor_id).
        doctors = (
            db.query(Doctor)
            .filter(Doctor.id.in_(doctor_ids))
            .order_by(Doctor.id)
            .with_for_update(read=True)
            .populate_existing()
            .all()
        )

        # Phase 4 — linkage re-check under the Doctor lock: a relink
        # committed between phases 1 and 3 leaves the NEW owner unlocked.
        if any(doctor.user_id != linkage.get(doctor.id) for doctor in doctors):
            if attempt < max_attempts:
                continue
            raise HTTPException(
                status_code=409,
                detail=(
                    "Связка врача с учётной записью изменилась во время "
                    "сохранения: обновите страницу и повторите запись"
                ),
            )

        # FORCE RLS can make a row visible to a plain SELECT but hide it
        # from FOR SHARE. Never fall back to an unlocked relationship
        # read when the required owner row is missing from the lock result.
        if any(
            doctor.user_id is not None and doctor.user_id not in owners
            for doctor in doctors
        ):
            raise HTTPException(
                status_code=409,
                detail=(
                    "Не удалось подтвердить блокировку учётной записи врача: "
                    "повторите оформление"
                ),
            )

        # Pin the relationship to the locked instances so the
        # revalidation below reads exactly the locked snapshot, not a
        # lazy re-load.
        for doctor in doctors:
            if doctor.user_id in owners:
                doctor.user = owners[doctor.user_id]
        locked_map = {doctor.id: doctor for doctor in doctors}
        _assert_cart_doctor_eligibility(db, visits, doctor_map=locked_map)
        # Hold strong references through the final catalog check. Re-querying
        # here could admit a doctor that was absent from the lock result.
        return locked_map
    raise ValueError("At least one doctor lock attempt is required")


def _check_repeat_visit_eligibility(
    db: Session,
    patient_id: int,
    doctor_id: int,
    service_ids: list[int],
    days_window: int = 21,
) -> bool:
    """
    Проверка права на повторный визит (≤N дней у того же специалиста)
    """
    # Получаем консультации этого врача за последние N дней
    cutoff_date = date.today() - timedelta(days=days_window)

    recent_visits = (
        db.query(Visit)
        .filter(
            Visit.patient_id == patient_id,
            Visit.doctor_id == doctor_id,
            Visit.visit_date >= cutoff_date,
            Visit.status != "cancelled",
        )
        .all()
    )

    if not recent_visits:
        return False

    # Проверяем, есть ли среди выбранных услуг консультации
    consultation_services = (
        db.query(Service)
        .filter(Service.id.in_(service_ids), Service.is_consultation == True)
        .all()
    )

    return len(consultation_services) > 0


def _resolve_effective_discount_mode(cart_data: Any) -> str:
    """All Free checkbox wins over the legacy discount_mode radio.

    Codex R7 #3095 (P1): единый SSOT-резолв и для CartRequest, и для
    EditDeltaRequest/full-update-запроса — оба несут пару
    (all_free: bool, discount_mode: str). Команды сохранения обязаны
    получать РЕЗОЛВНУТЫЙ режим, а не голый булеан: агрегированная запись
    мастера несёт discount_mode="all_free" без булева флага.
    """
    if cart_data.all_free or cart_data.discount_mode == "all_free":
        return "all_free"
    return cart_data.discount_mode or "none"


def _load_registration_discount_settings(
    db: Session, lock_rows: bool = False
) -> dict[str, Any]:
    """Load repeat/benefit settings with safe defaults.

    Codex R4 #3095 (P1): lock_rows=True (save-time revalidation) takes row
    locks on the settings so a concurrent admin change cannot land between
    the quote revalidation and the invoice calculation under READ COMMITTED.
    (FOR UPDATE is a no-op on SQLite — test harness unaffected.)
    """
    defaults = {
        "repeat_visit_days": 21,
        "repeat_visit_discount": 0,
        "benefit_consultation_free": True,
        "all_free_auto_approve": False,
    }
    settings = defaults.copy()

    settings_query = db.query(ClinicSettings).filter(
        ClinicSettings.key.in_(
            [
                "repeat_visit_days",
                "repeat_visit_discount",
                "benefit_consultation_free",
                "all_free_auto_approve",
            ]
        )
    )
    if lock_rows:
        settings_query = settings_query.with_for_update()
    rows = settings_query.all()

    for row in rows:
        if row.key in {"repeat_visit_days", "repeat_visit_discount"}:
            try:
                settings[row.key] = int(row.value)
            except (TypeError, ValueError):
                pass
        elif row.key in {"benefit_consultation_free", "all_free_auto_approve"}:
            # Codex R2 #3095 (P2): значения настроек приходят строками, а
            # bool("False")/bool("0") в Python — True: любая непустая строка
            # молча включала настройку (например, all_free_auto_approve),
            # и квота/invoice расходились в approval-статусе. Детерминированный
            # список truthy-значений.
            settings[row.key] = str(row.value).strip().lower() in {
                "1",
                "true",
                "yes",
                "on",
            }

    return settings


def _apply_service_discount(
    base_price: Decimal,
    discount_mode: str,
    settings: dict[str, Any],
    is_consultation: bool,
) -> Decimal:
    """Apply deterministic service pricing rules for the registrar cart."""
    if discount_mode == "all_free":
        return Decimal("0")

    if discount_mode == "repeat" and is_consultation:
        from app.services.doctor_repeat_discount import RepeatDiscountSnapshot

        repeat_discount = Decimal(str(settings.get("repeat_visit_discount", 0) or 0))
        repeat_discount = max(Decimal("0"), min(repeat_discount, Decimal("100")))
        return RepeatDiscountSnapshot(repeat_discount, (), ()).price(base_price, True)

    if discount_mode == "benefit" and is_consultation:
        if settings.get("benefit_consultation_free", True):
            return Decimal("0")

    return base_price


def _visit_has_paid_payment(db: Session, visit_id: int) -> bool:
    """Payment truth comes from the payments table, not from discount_mode."""
    try:
        from app.models.payment import Payment

        payment_row = (
            db.query(Payment)
            .filter(Payment.visit_id == visit_id)
            .order_by(Payment.created_at.desc())
            .first()
        )
        return bool(
            payment_row
            and (str(payment_row.status).lower() == "paid" or payment_row.paid_at)
        )
    except Exception:
        return False


REGISTRATION_DISCOUNT_MODES = {"none", "repeat", "benefit", "all_free"}


def _normalize_registration_discount_mode(raw_value: str | None) -> str:
    normalized = str(raw_value or "none").strip().lower()
    if normalized in REGISTRATION_DISCOUNT_MODES:
        return normalized
    return "none"


def _resolve_payment_truth(
    db: Session,
    *,
    visit_id: int | None = None,
    legacy_paid_at: datetime | None = None,
) -> tuple[str, str | None]:
    if visit_id:
        from app.models.visit import Visit
        from app.services.payment_invariant_service import PaymentInvariantService

        visit = db.get(Visit, visit_id)
        if visit:
            state = (
                PaymentInvariantService(db)
                .recorded_payment_states([visit])
                .get(visit_id)
            )
            if state is not None:
                return state
    return ("paid", None) if legacy_paid_at else ("pending", None)


def _build_repeat_eligibility_preview_item(
    db: Session,
    *,
    patient_id: int,
    candidate: RepeatEligibilityCandidate,
    repeat_visit_days: int,
    repeat_discount_percent: int,
) -> RepeatEligibilityPreviewItem:
    service = db.query(Service).filter(Service.id == candidate.service_id).first()

    if not service:
        return RepeatEligibilityPreviewItem(
            candidate_key=candidate.candidate_key,
            service_id=candidate.service_id,
            doctor_id=candidate.doctor_id,
            visit_date=candidate.visit_date,
            eligible=False,
            reason="Услуга не найдена",
            repeat_window_days=repeat_visit_days,
            repeat_discount_percent=repeat_discount_percent,
        )

    if not service.active or not service.is_consultation:
        return RepeatEligibilityPreviewItem(
            candidate_key=candidate.candidate_key,
            service_id=candidate.service_id,
            doctor_id=candidate.doctor_id,
            visit_date=candidate.visit_date,
            eligible=False,
            reason="Повторная скидка доступна только для консультаций",
            repeat_window_days=repeat_visit_days,
            repeat_discount_percent=repeat_discount_percent,
        )

    if not candidate.doctor_id:
        return RepeatEligibilityPreviewItem(
            candidate_key=candidate.candidate_key,
            service_id=candidate.service_id,
            doctor_id=candidate.doctor_id,
            visit_date=candidate.visit_date,
            eligible=False,
            reason="Выберите врача для проверки повторной скидки",
            repeat_window_days=repeat_visit_days,
            repeat_discount_percent=repeat_discount_percent,
        )

    # This read-only preview is advisory. A save must independently lock and
    # revalidate the same evidence; a preview is never authorization to price.
    from app.services.doctor_repeat_discount import repeat_candidate_ids

    doctor = (
        db.query(Doctor)
        .join(User, User.id == Doctor.user_id)
        .filter(
            Doctor.id == candidate.doctor_id,
            Doctor.active.is_(True),
            User.is_active.is_(True),
        )
        .first()
    )
    eligible = bool(
        doctor
        and doctor.user_id
        and 1 <= repeat_visit_days <= 365
        and repeat_candidate_ids(
            db,
            patient_id=patient_id,
            doctor_id=doctor.id,
            doctor_user_id=doctor.user_id,
            earliest=candidate.visit_date - timedelta(days=repeat_visit_days),
            latest=min(candidate.visit_date, crud_clinic.clinic_today(db)),
        )
    )

    reason = (
        f"Доступна повторная скидка {repeat_discount_percent}%"
        if eligible
        else f"Нет консультации у этого врача за последние {repeat_visit_days} дней"
    )

    return RepeatEligibilityPreviewItem(
        candidate_key=candidate.candidate_key,
        service_id=candidate.service_id,
        doctor_id=candidate.doctor_id,
        visit_date=candidate.visit_date,
        eligible=eligible,
        reason=reason,
        repeat_window_days=repeat_visit_days,
        repeat_discount_percent=repeat_discount_percent,
    )


# _calculate_visit_price() удалена - используйте billing_service.calculate_total() (SSOT)


# _create_queue_entries() удалена (QD-2E / RQ-15.b): мёртвый код без
# вызовов, нёсший удалённый словарь моста — 'general'-дефолт для
# услуг без тега и резолв ecg_resource/lab_resource-синтетиков.
# Живой путь создания записей — RegistrarWizardQueueAssignmentService
# (SSOT) и create_queue_entries_batch (явный specialist_id в запросе).


# ===================== CLICK ИНТЕГРАЦИЯ =====================


class InvoicePaymentRequest(BaseModel):
    invoice_id: int
    provider: str = Field(default="click")  # click
    return_url: str | None = None
    cancel_url: str | None = None


class InvoicePaymentResponse(BaseModel):
    success: bool
    payment_url: str | None = None
    provider_payment_id: str | None = None
    error_message: str | None = None

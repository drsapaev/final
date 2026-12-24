import logging
from datetime import datetime
from decimal import Decimal
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.api import deps
from app.api.trusted_financial_auth import _authenticate
from app.core.i18n import t  # noqa: F401
from app.models.clinic import Doctor
from app.models.derma_history import DermaHistoryEntry
from app.models.user import User
from app.models.visit import Visit
from app.schemas.derma import (
    DermaExaminationCreate,
    DermaExaminationHistoryOut,
    DermaExaminationHistoryPage,
    DermaExaminationOut,
    DermaProcedureCreate,
    DermaProcedureHistoryOut,
    DermaProcedureHistoryPage,
    DermaProcedureOut,
)
from app.services.derma_api_service import DermaApiDomainError, DermaApiService
from app.services.derma_history_projection import (
    apply_emr_provenance,
    emr_provenance_map,
    emr_record_id_from_history_id,
)
from app.services.money_input import parse_exact_json, parse_money
from app.services.profile_contact_security import (
    ProfileBearerInvalid,
    capture_profile_bearer,
)

router = APIRouter(prefix="/derma", tags=["derma"])
logger = logging.getLogger(__name__)
# D-3 RBAC unification: "dermatologist" covers the lowercase/capitalized
# alias (require_roles is case-insensitive) — provisioned Dermatologist-role
# accounts must not 403 on their own specialty panel (parity with cardio.py).
DERMA_ROLES = ("Admin", "Doctor", "derma", "dermatology", "dermatologist")
DERMA_ADMIN_ROLES = {"Admin"}


async def _price_override_issuer(
    token: str = Depends(deps.oauth2_scheme), db: Session = Depends(deps.get_db),
) -> User:
    return await _authenticate(token, db, DERMA_ROLES)


class PriceOverrideRequest(BaseModel):
    visit_id: int
    service_id: int
    target_visit_service_id: int | None = Field(default=None, gt=0)
    new_price: Decimal = Field(..., ge=0, le=Decimal("9999999999.99"))
    # DERMAPRICE-BE-003 (audit #3892, group 15): non-null does not mean
    # non-empty — the justification is canonicalized (stripped) and must be
    # meaningful, bounded by the String(255) DB contract.
    reason: str = Field(..., min_length=1, max_length=255)
    details: str | None = None

    @field_validator("new_price", mode="before")
    @classmethod
    def _valid_money(cls, value):
        return parse_money(value)

    @field_validator("reason")
    @classmethod
    def _reason_is_meaningful(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError(
                "Причина изменения цены не может быть пустой или из одних "
                "пробелов"
            )
        return normalized


class PriceOverrideResponse(BaseModel):
    id: int
    visit_id: int
    service_id: int
    original_price: Decimal
    # DERMAPRICE-BE-002: visit-level before-price captured at creation —
    # additive truth alongside the immutable catalogue reference.
    visit_price_before: Decimal | None = None
    new_price: Decimal = Field(..., ge=0, le=Decimal("9999999999.99"))
    reason: str
    details: str | None
    status: str
    created_at: datetime


def _is_admin_user(user: User) -> bool:
    return getattr(user, "role", None) in DERMA_ADMIN_ROLES or bool(
        getattr(user, "is_superuser", False)
    )


def _doctor_allowed_doctor_ids(db: Session, user: User) -> set[int]:
    doctor = (
        db.query(Doctor)
        .filter(Doctor.user_id == user.id, Doctor.active.is_(True))
        .first()
    )
    if not doctor:
        raise HTTPException(status_code=403, detail="Access denied")

    allowed_doctor_ids = {doctor.id}
    assigned_doctor = db.query(Doctor).filter(Doctor.id == user.id).first()
    # Some legacy visit writers stored User.id in doctor_id. Allow that only
    # when the value does not target another real Doctor row.
    if not assigned_doctor:
        allowed_doctor_ids.add(user.id)
    return allowed_doctor_ids


def _doctor_allowed_patient_ids(db: Session, user: User) -> set[int]:
    allowed_doctor_ids = _doctor_allowed_doctor_ids(db, user)
    rows = (
        db.query(Visit.patient_id)
        .filter(
            Visit.doctor_id.in_(allowed_doctor_ids),
            Visit.patient_id.isnot(None),
        )
        .all()
    )
    return {row[0] for row in rows if row[0] is not None}


def _ensure_doctor_can_access_patient(db: Session, patient_id: int, user: User) -> None:
    if _is_admin_user(user):
        return
    if patient_id not in _doctor_allowed_patient_ids(db, user):
        raise HTTPException(status_code=403, detail="Access denied")


# --- Unified derma history (issue #3506, step 2: served from the read model) ---
#
# Both history GETs read the derived table derma_history_entries (#3520):
# the same SSOT projection as before (dermatology EMR specialty_data +
# closed legacy tables), materialized at write time by the after_flush
# listener (app.services.derma_history_projection) instead of being
# recomputed in memory on every page request (P2 retro-review of #3494:
# page/size limited only the response, not the read volume). A page is now
# one COUNT + one indexed page slice; the read volume no longer grows with
# history depth. The canonical merge order of #3494 (newest first; ties
# keep EMR ahead of legacy; each source's build order; numeric positions)
# is preserved by the entry columns and pinned by
# test_read_model_order_matches_endpoint.
_HISTORY_READ_ORDER = (
    DermaHistoryEntry.entry_date.desc(),
    DermaHistoryEntry.created_at.desc(),
    DermaHistoryEntry.source.asc(),
    DermaHistoryEntry.record_id.desc(),
    DermaHistoryEntry.position.asc(),
)


def _scoped_history_entries(db: Session, user: User, patient_id: int | None) -> Any:
    """Patient scoping identical to the former two-source contract.

    Doctors are limited to the patients of their own visits (403 when the
    explicitly requested patient is foreign); admins see everything,
    optionally narrowed to one patient. Returns the scoped query or None
    when a doctor has no allowed patients at all (empty history).
    """
    query = db.query(DermaHistoryEntry)
    if not _is_admin_user(user):
        if patient_id is not None:
            _ensure_doctor_can_access_patient(db, patient_id, user)
        else:
            allowed_patient_ids = _doctor_allowed_patient_ids(db, user)
            if not allowed_patient_ids:
                return None
            query = query.filter(DermaHistoryEntry.patient_id.in_(allowed_patient_ids))
    if patient_id is not None:
        query = query.filter(DermaHistoryEntry.patient_id == patient_id)
    return query


def _history_page(
    db: Session,
    user: User,
    kind: str,
    patient_id: int | None,
    page: int,
    size: int,
) -> tuple[list[DermaHistoryEntry], int, int]:
    """One COUNT + one indexed page slice from the read model."""
    query = _scoped_history_entries(db, user, patient_id)
    if query is None:
        return [], 0, 0
    query = query.filter(DermaHistoryEntry.kind == kind)
    total = query.count()
    rows = (
        query.order_by(*_HISTORY_READ_ORDER).offset((page - 1) * size).limit(size).all()
    )
    pages = (total + size - 1) // size
    return rows, total, pages


def _history_items_with_provenance(
    db: Session,
    rows: list[DermaHistoryEntry],
    model: type[DermaExaminationHistoryOut] | type[DermaProcedureHistoryOut],
) -> list[DermaExaminationHistoryOut] | list[DermaProcedureHistoryOut]:
    """Parse stored payloads and overlay live EMR lifecycle provenance.

    DERMAHIST-BE-002: payloads projected before the provenance contract
    carry no ``emr_status``/``is_signed``/``signed_at``. The live EMR is the
    source of truth for those fields, so every history page re-reads them
    for the EMR ids it is about to return; a stored draft can never present
    itself as signed (or the other way round) after the source changed.
    Legacy rows keep their own payload untouched.
    """
    items = [model.model_validate(row.payload) for row in rows]
    provenance = emr_provenance_map(
        db, (emr_record_id_from_history_id(item.id) for item in items)
    )
    return apply_emr_provenance(items, provenance)


@router.get(
    "/examinations",
    summary="Осмотры кожи (история: ЭМК + legacy)",
    response_model=DermaExaminationHistoryPage,
)
async def get_skin_examinations(
    db: Session = Depends(deps.get_db),
    user: User = Depends(deps.require_roles(*DERMA_ROLES)),
    page: int = Query(1, ge=1),
    size: int = Query(20, ge=1, le=100),
    patient_id: int | None = None,
) -> DermaExaminationHistoryPage:
    """
    История осмотров кожи (issue #3506: read model).

    Служит из производной таблицы derma_history_entries: та же проекция
    (осмотры из specialty_data ЭМК, source="emr", и строки закрытой
    legacy-таблицы derma_examinations, source="legacy"), материализуемая
    при записи, а не пересчитываемая в памяти на каждый запрос.
    Скоупинг пациентов идентичен прежнему контракту. Пагинация —
    канонический конверт page/size/total/pages (контракт GET /files):
    total точен по обоим источникам, без скрытых усечений.
    """
    try:
        rows, total, pages = _history_page(
            db, user, "examination", patient_id, page, size
        )
        page_items = _history_items_with_provenance(
            db, rows, DermaExaminationHistoryOut
        )
        patient_filter_applied = patient_id is not None
        logger.info(
            "[derma.examinations] listed examinations user_id=%s patient_filter_applied=%s"
            " count=%s total=%s",
            getattr(user, "id", None),
            patient_filter_applied,
            len(page_items),
            total,
        )
        return DermaExaminationHistoryPage(
            items=page_items, total=total, page=page, size=size, pages=pages
        )
    except SQLAlchemyError:
        logger.exception(
            "[derma.examinations] failed to list examinations user_id=%s patient_filter_applied=%s",
            getattr(user, "id", None),
            patient_id is not None,
        )
        raise HTTPException(status_code=500, detail="Internal server error")


@router.post(
    "/examinations",
    summary="Создать осмотр кожи",
    response_model=DermaExaminationOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_skin_examination(
    examination_data: DermaExaminationCreate,
    db: Session = Depends(deps.get_db),
    user: User = Depends(deps.require_roles(*DERMA_ROLES)),
) -> DermaExaminationOut:
    """
    Устаревший эндпоинт записи (review follow-up P2-4a к #3448).

    Таблица derma_examinations объявлена read-only (история): новые осмотры
    сохраняются в specialty_data ЭМК (emr/v2). Возврат 410 до любого
    доступа к БД — fail-closed для всех ролей, включая Admin: двойная
    запись (legacy + ЭМК) расщепляла клинические данные по двум таблицам.
    Чтение истории — GET /derma/examinations — объединяет осмотры ЭМК
    и read-only legacy-строки (P2-4b).
    """
    logger.warning(
        "[derma.examinations] rejected legacy write user_id=%s",
        getattr(user, "id", None),
    )
    raise HTTPException(
        status_code=status.HTTP_410_GONE,
        detail=(
            "Эндпоинт закрыт: осмотры кожи сохраняются в specialty_data ЭМК. "
            "Таблица derma_examinations доступна только для чтения (история)."
        ),
    )


@router.get(
    "/procedures",
    summary="Косметические процедуры (история: ЭМК + legacy)",
    response_model=DermaProcedureHistoryPage,
)
async def get_cosmetic_procedures(
    db: Session = Depends(deps.get_db),
    user: User = Depends(deps.require_roles(*DERMA_ROLES)),
    page: int = Query(1, ge=1),
    size: int = Query(20, ge=1, le=100),
    patient_id: int | None = None,
) -> DermaProcedureHistoryPage:
    """
    История косметических процедур (issue #3506: read model).

    Служит из производной таблицы derma_history_entries: та же проекция
    (процедуры из specialty_data.cosmetic_procedures ЭМК, source="emr",
    total_cost=None — цена не хранится в ЭМК, и строки закрытой
    legacy-таблицы derma_procedures, source="legacy"), материализуемая
    при записи, а не пересчитываемая в памяти на каждый запрос.
    Канонический ключ записи — единственный —
    specialty_data.cosmetic_procedures (решение P3 по реконсиляции
    #3490/#3491; Phase A временно читала legacy-ключ
    specialty_data.procedures как READ-alias, Phase C алиас удалила:
    projection и граница записи emr_contract.normalize_emr_data
    работают только с каноническим ключом, наличие данных под
    legacy-ключом в активных записях исключено Phase B verify-gate —
    scripts/audit_derma_legacy_procedures.py).
    Скоупинг пациентов идентичен прежнему контракту. Пагинация —
    канонический конверт page/size/total/pages (контракт GET /files):
    total точен по обоим источникам, без скрытых усечений.
    """
    try:
        rows, total, pages = _history_page(
            db, user, "procedure", patient_id, page, size
        )
        page_items = _history_items_with_provenance(
            db, rows, DermaProcedureHistoryOut
        )
        logger.info(
            "[derma.procedures] listed procedures user_id=%s count=%s total=%s",
            getattr(user, "id", None),
            len(page_items),
            total,
        )
        return DermaProcedureHistoryPage(
            items=page_items, total=total, page=page, size=size, pages=pages
        )
    except SQLAlchemyError:
        logger.exception(
            "[derma.procedures] failed to list procedures user_id=%s",
            getattr(user, "id", None),
        )
        raise HTTPException(status_code=500, detail="Internal server error")


@router.post(
    "/procedures",
    summary="Создать косметическую процедуру",
    response_model=DermaProcedureOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_cosmetic_procedure(
    procedure_data: DermaProcedureCreate,
    db: Session = Depends(deps.get_db),
    user: User = Depends(deps.require_roles(*DERMA_ROLES)),
) -> DermaProcedureOut:
    """
    Устаревший эндпоинт записи (review follow-up P2-4a к #3448).

    Таблица derma_procedures объявлена read-only (история): новые
    косметические процедуры сохраняются в specialty_data ЭМК (emr/v2).
    Возврат 410 до любого доступа к БД — fail-closed для всех ролей,
    включая Admin: двойная запись (legacy + ЭМК) расщепляла клинические
    данные по двум таблицам. Чтение истории — GET /derma/procedures —
    объединяет процедуры ЭМК и read-only legacy-строки (P2-4b).
    """
    logger.warning(
        "[derma.procedures] rejected legacy write user_id=%s",
        getattr(user, "id", None),
    )
    raise HTTPException(
        status_code=status.HTTP_410_GONE,
        detail=(
            "Эндпоинт закрыт: косметические процедуры сохраняются в specialty_data "
            "ЭМК. Таблица derma_procedures доступна только для чтения (история)."
        ),
    )


@router.post(
    "/price-override",
    summary="Изменить цену процедуры",
    response_model=PriceOverrideResponse,
)
async def create_price_override(
    override_data: PriceOverrideRequest,
    request: Request,
    db: Session = Depends(deps.get_db),
    user: User = Depends(_price_override_issuer),
) -> PriceOverrideResponse:
    """
    Дерматолог изменяет цену процедуры с указанием причины
    """
    try:
        try:
            override_data = PriceOverrideRequest.model_validate(parse_exact_json(await request.body()))
        except (ValueError, TypeError):
            raise HTTPException(status_code=422, detail="Некорректный формат запроса") from None
        try:
            bearer = capture_profile_bearer(request, user)
        except ProfileBearerInvalid:
            raise HTTPException(status_code=401, detail="Сессия недействительна") from None
        service = DermaApiService(db)
        price_override = service.create_price_override(
            override_data=override_data,
            user_id=user.id,
            bearer=bearer,
        )

        return PriceOverrideResponse(
            id=price_override.id,
            visit_id=price_override.visit_id,
            service_id=price_override.service_id,
            original_price=price_override.original_price,
            visit_price_before=price_override.visit_price_before,
            new_price=price_override.new_price,
            reason=price_override.reason,
            details=price_override.details,
            status=price_override.status,
            created_at=price_override.created_at,
        )

    except DermaApiDomainError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get(
    "/price-overrides",
    summary="Получить изменения цен",
    response_model=list[PriceOverrideResponse],
)
async def get_price_overrides(
    db: Session = Depends(deps.get_db),
    user: User = Depends(deps.require_roles(*DERMA_ROLES)),
    visit_id: int | None = Query(None, description="ID визита"),
    status: str | None = Query(
        None, description="Статус (pending, approved, rejected)"
    ),
    limit: int = Query(50, ge=1, le=100),
) -> list[PriceOverrideResponse]:
    """
    Получить список изменений цен дерматолога
    """
    try:
        overrides = DermaApiService(db).get_price_overrides(
            user_id=user.id,
            visit_id=visit_id,
            status=status,
            limit=limit,
            # DERMAPRICE-BE-004: DERMA_ROLES includes Admin for the list
            # route — an Admin without a linked Doctor row gets the
            # aggregated view instead of a domain 404.
            is_admin=_is_admin_user(user),
        )

        return [
            PriceOverrideResponse(
                id=override.id,
                visit_id=override.visit_id,
                service_id=override.service_id,
                original_price=override.original_price,
                visit_price_before=override.visit_price_before,
                new_price=override.new_price,
                reason=override.reason,
                details=override.details,
                status=override.status,
                created_at=override.created_at,
            )
            for override in overrides
        ]

    except DermaApiDomainError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get("/photo-gallery", summary="Фотогалерея", response_model=dict[str, Any])
async def get_photo_gallery(
    db: Session = Depends(deps.get_db),
    user: User = Depends(deps.require_roles(*DERMA_ROLES)),
    patient_id: int | None = None,
) -> dict[str, Any]:
    """
    Получить фотогалерею пациента
    """
    try:
        return {"message": "Фотогалерея будет доступна в следующей версии"}
    except Exception:
        raise HTTPException(status_code=500, detail="Internal server error")

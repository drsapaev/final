"""
CRUD endpoints для управления отделениями в админ-панели
"""

import hashlib
import logging  # noqa: F401
import re
from datetime import date  # noqa: F401
from decimal import Decimal  # noqa: F401
from typing import Any, Literal  # noqa: F401

from fastapi import APIRouter, Depends, HTTPException, Query, status  # noqa: F401
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator  # noqa: F401
from sqlalchemy import and_, func, or_  # noqa: F401
from sqlalchemy.orm import Session  # noqa: F401

from app.api.deps import get_db, require_roles  # noqa: F401
from app.core.specialties import (
    canonical_specialty,
    expand_queue_tags,
    specialty_variants,
)
from app.models.appointment import Appointment  # noqa: F401
from app.models.clinic import ClinicSettings, Doctor, ServiceCategory  # noqa: F401
from app.models.department import (  # noqa: F401
    Department,
    DepartmentQueueSettings,
    DepartmentRegistrationSettings,
    DepartmentService,
)
from app.models.online_queue import DailyQueue, OnlineQueueEntry  # noqa: F401
from app.models.queue_profile import QueueProfile  # noqa: F401
from app.models.service import Service  # noqa: F401
from app.models.user import User  # noqa: F401
from app.models.visit import Visit  # noqa: F401
from app.schemas.department import (  # noqa: F401
    BulkActivateDepartmentsRequest,
    BulkCreateDepartmentsRequest,
    BulkDeleteDepartmentsRequest,
    DepartmentQueueSettingsUpdate,
    DepartmentRegistrationSettingsUpdate,
    DepartmentServiceCreate,
)
from app.services.service_mapping import (  # noqa: F401
    get_service_code,
    normalize_service_code,
)

router = APIRouter()
logger = logging.getLogger(__name__)

ADMIN_DEPARTMENTS_PUBLIC_ERROR = "Internal server error"


# Pydantic schemas
class DepartmentIntegrationOptions(BaseModel):
    """Настройки автоматической интеграции отделения в очередь/услуги."""

    queue_prefix: str | None = Field(None, max_length=10)
    queue_type: str | None = Field(None, pattern="^(live|online|mixed)$")
    auto_close_time: str | None = Field(None, max_length=5)
    start_number: int | None = Field(None, ge=1, le=999)
    max_daily_queue: int | None = Field(None, ge=1, le=9999)
    service_name: str | None = Field(None, max_length=256)
    service_code: str | None = Field(None, max_length=32)
    service_price: Decimal | None = None
    service_currency: str | None = Field("UZS", max_length=8)
    service_category_code: str | None = Field(None, max_length=2)
    service_kind: Literal["doctor", "resource"] | None = None
    queue_tag: str | None = Field(
        None, max_length=32, pattern=r"^[a-z][a-z0-9_]*$"
    )

    @model_validator(mode="after")
    def validate_first_service(self):
        # Existing API callers may supply legacy service defaults without a kind.
        if self.service_kind is None:
            if self.queue_tag:
                raise ValueError("Choose who provides the first service")
            return self
        if not (self.service_name or "").strip():
            raise ValueError("A custom first service needs a name")
        if self.service_code and (
            len(self.service_code) > 10
            or not re.fullmatch(r"[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*", self.service_code)
        ):
            raise ValueError("Invalid first service code")
        if self.service_category_code and not re.fullmatch(
            r"[A-Za-z]", self.service_category_code
        ):
            raise ValueError("Invalid service category")
        price = self.service_price
        if price is not None and (
            price < 0 or price >= 10**10 or price != price.quantize(Decimal("0.01"))
        ):
            raise ValueError("Invalid first service price")
        return self


class DepartmentCreate(BaseModel):
    """Схема для создания отделения"""

    # RQ-26.b follow-up (review P2): unify the key contract with
    # schemas/department.py DepartmentBase (PR-20) and QueueProfileCreate
    # (^[a-z][a-z0-9_]*$). _ensure_department_integrations() turns
    # department.key into a QueueProfile.key, and the admin CSV round-trip
    # validates the imported payload against QueueProfileCreate — a
    # department key accepted without the pattern could create a profile
    # that no longer re-imports (export → import 422).
    key: str = Field(
        ...,
        min_length=1,
        max_length=50,
        pattern=r"^[a-z][a-z0-9_]*$",
    )
    name_ru: str
    name_uz: str | None = None
    icon: str | None = "folder"
    color: str | None = None
    gradient: str | None = None
    display_order: int | None = 999
    active: bool | None = True
    description: str | None = None
    integration: DepartmentIntegrationOptions | None = None

    @model_validator(mode="after")
    def validate_first_service_tag(self):
        if self.integration and self.integration.service_kind:
            if not self.integration.queue_tag and len(self.key) > 32:
                raise ValueError("Choose a queue tag of at most 32 characters")
        return self


class DepartmentUpdate(BaseModel):
    """Схема для обновления отделения"""

    name_ru: str | None = None
    name_uz: str | None = None
    icon: str | None = None
    color: str | None = None
    gradient: str | None = None
    display_order: int | None = None
    active: bool | None = None
    description: str | None = None


class DepartmentResponse(BaseModel):
    """Схема ответа отделения"""

    id: int
    key: str
    name_ru: str
    name_uz: str | None
    icon: str = ""
    color: str | None
    gradient: str | None
    display_order: int
    active: bool
    description: str | None

    model_config = ConfigDict(from_attributes=True)

    # QD-0 provisioning (0055) inserts departments with icon=NULL; the
    # column is nullable by design, but the required str field failed
    # the WHOLE GET /admin/departments list with a 400. Coerce the
    # cosmetic NULL to the empty string.
    @field_validator("icon", mode="before")
    @classmethod
    def _icon_none_to_empty(cls, value: object) -> object:
        return "" if value is None else value


class DepartmentResponseWithSettings(DepartmentResponse):
    """Схема ответа отделения с настройками"""

    queue_prefix: str | None = None


def _default_stats() -> dict[str, int]:
    return {
        "appointments_today": 0,
        "visits_today": 0,
        "queue_entries_today": 0,
        "services": 0,
        "doctors": 0,
    }


def _ensure_clinic_setting(
    db: Session, key: str, value: Any, description: str, category: str = "queue"
) -> bool:
    """Создать настройку клиники, если она отсутствует."""
    setting = db.query(ClinicSettings).filter(ClinicSettings.key == key).first()
    if setting:
        return False

    db.add(
        ClinicSettings(
            key=key,
            value=value,
            category=category,
            description=description,
        )
    )
    return True


def _reconcile_queue_setting_aliases(
    db: Session, prefix: str, department_key: str
) -> None:
    """D-1 (Codex round-4 P1): collapse legacy alias rows of a dental-family
    department onto the single canonical settings row.

    ``_ensure_department_integrations`` historically wrote
    ``<prefix><department.key>`` — for the dental department that is the
    ALIAS ``start_number_dental`` alongside the canonical
    ``start_number_dentistry`` written by migration 0049 / the queue
    settings screen. ``get_queue_settings`` maps every family spelling to
    the same dictionary key in an unordered query, so the stale alias can
    override the value the queue-limit services enforce. Reconciliation:
    if no canonical row exists, the oldest alias row is renamed IN PLACE
    (category/audit columns survive — same contract as migration 0049);
    remaining alias rows are deleted. Non-dental keys pass through
    unchanged (canonical_specialty is identity for them).
    """
    canonical_suffix = canonical_specialty(department_key)
    if not canonical_suffix or canonical_suffix == department_key:
        return
    canonical_key = f"{prefix}{canonical_suffix}"
    alias_keys = [
        f"{prefix}{spelling}"
        for spelling in specialty_variants(department_key)
        if spelling != canonical_suffix
    ]
    aliases = (
        db.query(ClinicSettings)
        .filter(ClinicSettings.key.in_(alias_keys))
        .order_by(ClinicSettings.id.asc())
        .all()
    )
    if not aliases:
        return
    canonical_row = (
        db.query(ClinicSettings).filter(ClinicSettings.key == canonical_key).first()
    )
    if canonical_row is None:
        oldest = aliases[0]
        oldest.key = canonical_key
        aliases = aliases[1:]
    for alias in aliases:
        db.delete(alias)
    db.flush()


def _ensure_department_integrations(
    db: Session,
    department: Department,
    options: DepartmentIntegrationOptions | None = None,
) -> dict[str, Any]:
    """Гарантирует, что отделение подключено к очередям, услугам и мастеру регистрации."""
    opts = options.model_dump(exclude_unset=True) if options else {}
    kind = opts.get("service_kind")
    tag = (opts.get("queue_tag") or department.key) if kind else None
    integration_result: dict[str, Any] = {
        "queue_settings_created": False,
        "registration_settings_created": False,
        "clinic_settings_updated": [],
        "service_category_created": False,
        "default_service_created": False,
        "default_service_id": None,
        "queue_profile_created": False,
    }

    # Queue settings
    queue_settings = (
        db.query(DepartmentQueueSettings)
        .filter(DepartmentQueueSettings.department_id == department.id)
        .first()
    )
    if not queue_settings:
        prefix = (opts.get("queue_prefix") or department.key[:2] or "CL").upper()
        queue_settings = DepartmentQueueSettings(
            department_id=department.id,
            queue_prefix=prefix,
            queue_type=opts.get("queue_type") or "mixed",
            max_daily_queue=opts.get("max_daily_queue") or 50,
            avg_wait_time=20,
            auto_close_time=opts.get("auto_close_time") or "09:00",
        )
        db.add(queue_settings)
        integration_result["queue_settings_created"] = True

    # Registration settings
    registration_settings = (
        db.query(DepartmentRegistrationSettings)
        .filter(DepartmentRegistrationSettings.department_id == department.id)
        .first()
    )
    if not registration_settings:
        registration_settings = DepartmentRegistrationSettings(
            department_id=department.id,
            online_booking_enabled=True,
            requires_confirmation=False,
            min_booking_hours=2,
            max_booking_days=30,
            auto_assign_doctor=False,
            allow_walkin=True,
        )
        db.add(registration_settings)
        integration_result["registration_settings_created"] = True

    # Clinic queue settings (start numbers / limits)
    # D-1: the settings segment is the CANONICAL specialty value — the
    # dental department key 'dental' must write start_number_dentistry,
    # not an alias row that collapses onto the same dictionary key at
    # read time (Codex round-4 P1).
    canonical_segment = canonical_specialty(department.key) or department.key
    start_number_key = f"start_number_{canonical_segment}"
    max_per_day_key = f"max_per_day_{canonical_segment}"

    _reconcile_queue_setting_aliases(db, "start_number_", department.key)
    _reconcile_queue_setting_aliases(db, "max_per_day_", department.key)

    if _ensure_clinic_setting(
        db,
        start_number_key,
        opts.get("start_number") or 1,
        f"Стартовый номер очереди для {department.name_ru}",
    ):
        integration_result["clinic_settings_updated"].append(start_number_key)

    if _ensure_clinic_setting(
        db,
        max_per_day_key,
        opts.get("max_daily_queue") or 50,
        f"Максимум записей в день для {department.name_ru}",
    ):
        integration_result["clinic_settings_updated"].append(max_per_day_key)

    # Service category
    category_code = (
        opts.get("service_category_code") or department.key[:1] or "O"
    ).upper()
    service_category = (
        db.query(ServiceCategory).filter(ServiceCategory.code == category_code).first()
    )
    if not service_category:
        service_category = ServiceCategory(
            code=category_code,
            name_ru=department.name_ru,
            name_uz=department.name_uz or department.name_ru,
            specialty=department.key,
            active=True,
        )
        db.add(service_category)
        db.flush()
        integration_result["service_category_created"] = True

    # Update existing services to link department_id if key matches
    db.query(Service).filter(
        Service.department_key == department.key,
        Service.department_id.is_(None),
    ).update(
        {
            Service.department_id: department.id,
        },
        synchronize_session=False,
    )

    # Default service (used by wizard/queue mapping)
    existing_service = (
        db.query(Service)
        .filter(
            (Service.department_id == department.id)
            | (Service.department_key == department.key)
        )
        .first()
    )

    if existing_service and kind:
        raise HTTPException(409, detail="department_service_already_linked")

    if not existing_service:
        from app.crud.clinic import clinic_today
        from app.crud.queue_owner_invariant import (
            lock_profile_link_scopes,
            validate_service_gate_for_requires_doctor,
            validate_tag_owner_invariant,
        )

        # Explicit first services take the whole link scope in create_department
        # before any flush. Preserve the existing bulk and legacy paths.
        if not kind:
            lock_profile_link_scopes(db, department_keys=[department.key])
        elif kind == "doctor":
            validate_service_gate_for_requires_doctor(db, tag, clinic_today(db))
        service_name = opts.get("service_name") or f"Консультация {department.name_ru}"
        configured_service_code = opts.get("service_code")
        suffix_name = "service" if kind == "resource" else "consult"
        raw_service_code = configured_service_code or f"{department.key}_{suffix_name}"
        normalized_code = normalize_service_code(raw_service_code) or department.key
        service_code_max_length = Service.__table__.c.service_code.type.length
        is_generated_default = not configured_service_code
        if (
            is_generated_default
            and service_code_max_length is not None
            and len(normalized_code) > service_code_max_length
        ):
            # Department keys may be up to 50 characters while
            # services.service_code is String(10). Keep a readable prefix and
            # a stable digest so long keys remain distinct within the column.
            digest_length = min(7, max(1, service_code_max_length - 2))
            digest = hashlib.sha256(normalized_code.encode("utf-8")).hexdigest().upper()
            prefix_length = service_code_max_length - digest_length - 1
            if prefix_length < 1:
                normalized_code = digest[:service_code_max_length]
            else:
                normalized_code = (
                    f"{normalized_code[:prefix_length].rstrip('_')}_"
                    f"{digest[:digest_length]}"
                )

        if kind and configured_service_code:
            from app.services.services_api_service import ServicesApiService

            ServicesApiService._validate_service_code_prefix_alignment(
                service_code=normalized_code,
                queue_tag=tag,
                department_key=department.key,
                category_specialty=service_category.specialty,
                category_code=category_code,
            )
            if db.query(Service.id).filter(
                or_(
                    func.upper(Service.service_code) == normalized_code.upper(),
                    func.upper(Service.code) == normalized_code.upper(),
                )
            ).first():
                raise HTTPException(409, detail="first_service_code_exists")

        # Гарантируем уникальность service_code внутри ограничения колонки.
        suffix = 1
        unique_code = normalized_code.upper()
        while (
            db.query(Service).filter(Service.service_code == unique_code).first()
            is not None
        ):
            if kind and configured_service_code:
                raise HTTPException(409, detail="first_service_code_exists")
            suffix += 1
            suffix_token = f"_{suffix}"
            if service_code_max_length is None:
                unique_code = f"{normalized_code.upper()}{suffix_token}"
            else:
                prefix_length = service_code_max_length - len(suffix_token)
                if prefix_length < 1:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Could not allocate a unique default service code",
                    )
                unique_code = (
                    f"{normalized_code.upper()[:prefix_length].rstrip('_')}"
                    f"{suffix_token}"
                )

        default_service = Service(
            code=unique_code,
            service_code=unique_code,
            name=service_name.strip() if kind else service_name,
            department_id=department.id,
            department_key=department.key,
            category_id=service_category.id if service_category else None,
            category_code=category_code[:1],
            price=opts.get("service_price"),
            currency=opts.get("service_currency") or "UZS",
            active=True,
            queue_tag=tag,
            requires_doctor=kind == "doctor",
            is_consultation=kind != "resource",
        )
        db.add(default_service)
        db.flush()
        if tag:
            validate_tag_owner_invariant(db, tag, clinic_today(db))

        db.add(
            DepartmentService(
                department_id=department.id,
                service_id=default_service.id,
                is_default=True,
                display_order=1,
            )
        )
        integration_result["default_service_created"] = True
        integration_result["default_service_id"] = default_service.id

    # PR-16: Auto-create a QueueProfile so the new department immediately
    # appears as a registrar tab. Without this, admin creates a department
    # but no tab appears — they must separately create a QueueProfile via
    # "Вкладки регистратуры" with the same key, which is non-obvious.
    existing_profile = (
        db.query(QueueProfile).filter(QueueProfile.key == department.key).first()
    )
    if tag and existing_profile and (
        existing_profile.department_key not in (None, department.key)
        or tag not in expand_queue_tags(existing_profile.queue_tags)
    ):
        raise HTTPException(409, detail="first_service_profile_mismatch")
    if not existing_profile:
        queue_profile = QueueProfile(
            key=department.key,
            title=department.name_ru or department.key,
            title_ru=department.name_ru or department.key,
            # D-1 (Codex round-5 P1): carry every accepted spelling — a
            # dental-family department key ('dental') must not produce a
            # tag list blind to canonical 'dentistry' doctors after 0049.
            queue_tags=expand_queue_tags([tag or department.key]),
            department_key=department.key,
            display_order=department.display_order,
            # Parent activity is resolved separately; a newly provisioned
            # profile has no manual archive intent, even if its parent starts
            # inactive.
            is_active=True,
            show_on_qr_page=False,
            icon=department.icon or "Layers",
            color=department.color or "#3b82f6",
        )
        db.add(queue_profile)
        integration_result["queue_profile_created"] = True
    else:
        integration_result["queue_profile_created"] = False

    return integration_result


def _department_resource_tags(db: Session, department: Department) -> set[str]:
    """Теги resource-оси для отделения (QD-2C, Codex round-13 P2).

    Department.key НЕ равен тегу реестра ('laboratory' vs 'lab',
    'echokg' vs 'ecg') — словарь соответствия живёт в QueueProfile:
    profile.department_key == department.key перечисляет queue_tags
    отделения (сиды 0055). Профиль мог быть удалён админом — прямые
    D-1 variants самого ключа как страховочная сеть (только теги, где
    отдел и тег совпадают семейством).
    """
    tags: set[str] = set()
    profiles = (
        db.query(QueueProfile)
        .filter(QueueProfile.department_key == department.key)
        .all()
    )
    for profile in profiles:
        for tag in profile.queue_tags or []:
            if tag:
                tags.add(tag)
    tags.update(expand_queue_tags([department.key]))
    return tags


def _sync_department_rename_to_own_profile(
    db: Session, department: Department, old_name_ru: str | None
) -> int:
    """F-12 (plan RQ-13): a department rename must not leave diverging
    titles on the department-owned profile — the profile was created
    mirroring the department name, so it follows the rename.

    Only the 1:1 profile (``key == department.key``) is retitled;
    manually linked profiles keep their own titles (they may carry
    titles unrelated to the department name). ``display_order``,
    ``icon`` and ``color`` are deliberately NOT synced — independent
    axes since creation, coherent with F-19/RQ-23 effective-settings
    trace.
    """
    if (old_name_ru or None) == (department.name_ru or None):
        return 0
    profile = db.query(QueueProfile).filter(QueueProfile.key == department.key).first()
    if profile is None:
        return 0
    new_title = department.name_ru or profile.key
    profile.title = new_title
    profile.title_ru = new_title
    return 1


def _collect_department_overview(db: Session) -> dict[str, Any]:
    """Формирует реальные показатели по отделениям."""
    # Codex round-28 P2: день обзора — clinic_today SSOT (таймзона настроек
    # очередей): resource-очереди создаются на КЛИНИК-локальном дне, и host
    # date.today() в окне 19:00-24:00Z читал ВЧЕРАШНИЕ очереди —
    # queue_entries_today = 0 при живых ресурсных очередях.
    from app.crud.clinic import clinic_today

    today = clinic_today(db)
    departments = db.query(Department).order_by(Department.display_order).all()
    overview_items: list[dict[str, Any]] = []

    totals = {
        "departments": len(departments),
        "active": 0,
        "appointments_today": 0,
        "visits_today": 0,
        "queue_entries_today": 0,
        "services": 0,
        "doctors": 0,
        "queue_enabled": 0,
    }

    for department in departments:
        stats = _default_stats()

        stats["appointments_today"] = (
            db.query(func.count(Appointment.id))
            .filter(
                Appointment.department_id == department.id,
                Appointment.appointment_date == today,
            )
            .scalar()
            or 0
        )
        stats["visits_today"] = (
            db.query(func.count(Visit.id))
            .filter(
                Visit.department_id == department.id,
                func.date(Visit.visit_date) == today,
            )
            .scalar()
            or 0
        )
        stats["services"] = (
            db.query(func.count(Service.id))
            .filter(
                (Service.department_id == department.id)
                | (Service.department_key == department.key)
            )
            .scalar()
            or 0
        )
        stats["doctors"] = (
            db.query(func.count(Doctor.id))
            .filter(Doctor.department_id == department.id)
            .scalar()
            or 0
        )
        queue_entries_query = db.query(func.count(OnlineQueueEntry.id)).join(
            DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id
        )
        # QD-2C (Codex round-13 P2): resource-очереди (specialist
        # NULL — утренний пре-креат / пост-свитч писатель) inner-join
        # по Doctor выпадал из queue_entries_today и тотала отдела.
        # Ось тега/профиля: QueueProfile.department_key == department.key
        # даёт теги отделения (0055: 'laboratory' → ["lab","laboratory"],
        # 'echokg' → ["ecg"]), плюс прямые variants ключа (отдел без
        # профиля). Тег-ветка — только строки на resource-оси; врач-ось
        # неизменна (outerjoin: тот же предикат department_id).
        queue_entries_query = queue_entries_query.outerjoin(
            Doctor, DailyQueue.specialist_id == Doctor.id
        )
        queue_entries_query = queue_entries_query.filter(
            DailyQueue.day == today,
            OnlineQueueEntry.status.in_(["waiting", "called"]),
            or_(
                Doctor.department_id == department.id,
                and_(
                    DailyQueue.queue_resource_id.isnot(None),
                    DailyQueue.queue_tag.in_(_department_resource_tags(db, department)),
                ),
            ),
        )
        stats["queue_entries_today"] = queue_entries_query.scalar() or 0

        integrations = {
            "has_queue_settings": department.queue_settings is not None,
            "has_registration_settings": department.registration_settings is not None,
            "has_service_category": db.query(ServiceCategory)
            .filter(ServiceCategory.specialty == department.key)
            .first()
            is not None,
            "has_services": stats["services"] > 0,
        }

        if department.queue_settings:
            integrations["queue_prefix"] = department.queue_settings.queue_prefix
            integrations["max_daily_queue"] = department.queue_settings.max_daily_queue

        # D-1: the integration overview must see the canonical row first
        # (post-0049 the dental department stores start_number_dentistry)
        # and still fall back to legacy alias rows on unmigrated data.
        canonical_segment = canonical_specialty(department.key) or department.key

        def _pick_queue_setting(
            prefix: str,
            *,
            _canonical_segment: str = canonical_segment,
            _department_key: str = department.key,
        ) -> ClinicSettings | None:
            candidates = [f"{prefix}{_canonical_segment}"]
            candidates += [
                f"{prefix}{spelling}"
                for spelling in specialty_variants(_department_key)
                if spelling != _canonical_segment
            ]
            rows = (
                db.query(ClinicSettings)
                .filter(ClinicSettings.key.in_(candidates))
                .order_by(ClinicSettings.id.asc())
                .all()
            )
            if not rows:
                return None
            by_key = {row.key: row for row in rows}
            return by_key.get(candidates[0]) or rows[0]

        start_setting = _pick_queue_setting("start_number_")
        if start_setting is not None:
            integrations["start_number"] = start_setting.value

        max_setting = _pick_queue_setting("max_per_day_")
        if max_setting is not None:
            integrations["max_per_day"] = max_setting.value

        if integrations["has_queue_settings"]:
            totals["queue_enabled"] += 1

        overview_items.append(
            {
                "id": department.id,
                "key": department.key,
                "active": department.active,
                "stats": stats,
                "integrations": integrations,
            }
        )

        if department.active:
            totals["active"] += 1
        totals["appointments_today"] += stats["appointments_today"]
        totals["visits_today"] += stats["visits_today"]
        totals["queue_entries_today"] += stats["queue_entries_today"]
        totals["services"] += stats["services"]
        totals["doctors"] += stats["doctors"]

    return {"departments": overview_items, "totals": totals}

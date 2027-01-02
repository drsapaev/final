"""
CRUD операции для управления клиникой в админ панели
"""

import logging
from datetime import date
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from app.core.specialties import (
    canonical_specialty,
    specialty_variants,
)
from app.crud.queue_owner_invariant import lock_profile_link_scopes
from app.models.clinic import ClinicSettings, Doctor, Schedule, ServiceCategory
from app.schemas.clinic import (
    ClinicSettingsCreate,
    ClinicSettingsUpdate,
    DoctorCreate,
    DoctorUpdate,
    ScheduleCreate,
    ScheduleUpdate,
    ServiceCategoryCreate,
    ServiceCategoryUpdate,
)
from app.services.all_free_policy import ALL_FREE_AUTO_APPROVE_KEY, lock_all_free_policy
from app.services.appointment_slot_guard import lock_doctor_for_slot_reservation
from app.services.user_mgmt._base import INCOMPLETE_DOCTOR_SPECIALTY

logger = logging.getLogger(__name__)

# ===================== НАСТРОЙКИ КЛИНИКИ =====================

TICKET_PRINT_SETTINGS_CATEGORY = "print"
TICKET_PRINT_SETTINGS_PREFIX = "ticket_print_"

# Canonical keys for clinic-identity settings (category "clinic"). The setup
# wizard writes the clinic_* spelling while the admin settings screen
# historically saved the bare legacy spelling into the same category, so one
# data point lived under two rows. Batch writes for this category are
# normalized to canonical keys; migration 0078 copies existing legacy values
# over without deleting any row.
CLINIC_SETTING_KEY_ALIASES: dict[str, str] = {
    "address": "clinic_address",
    "phone": "clinic_phone",
    "email": "clinic_email",
    "timezone": "clinic_timezone",
    "logo_url": "clinic_logo_url",
}


def normalize_clinic_setting_keys(settings: dict[str, Any]) -> dict[str, Any]:
    """Map legacy clinic-setting keys to their canonical clinic_* spelling.

    When a payload carries both spellings the canonical value wins, so a
    stale frontend cannot resurrect a legacy row through a batch save.
    """
    normalized = dict(settings)
    for legacy_key, canonical_key in CLINIC_SETTING_KEY_ALIASES.items():
        if legacy_key not in normalized:
            continue
        legacy_value = normalized.pop(legacy_key)
        if normalized.get(canonical_key) is None:
            normalized[canonical_key] = legacy_value
    return normalized


TICKET_PRINT_SETTINGS_DEFAULTS: dict[str, bool] = {
    "show_clinic_name": True,
    "show_logo": False,
    "show_patient_name": False,
    "show_service_name": True,
    "show_queue_number": True,
    "show_doctor_name": False,
    "show_cabinet": True,
    "show_price": False,
    "show_qr_code": True,
    "show_printed_at": True,
}


def get_settings_by_category(db: Session, category: str) -> list[ClinicSettings]:
    """Получить настройки по категории"""
    return db.query(ClinicSettings).filter(ClinicSettings.category == category).all()


def get_setting_by_key(db: Session, key: str) -> ClinicSettings | None:
    """Получить настройку по ключу"""
    return db.query(ClinicSettings).filter(ClinicSettings.key == key).first()


def create_setting(
    db: Session, setting: ClinicSettingsCreate, user_id: int, *, commit: bool = True
) -> ClinicSettings:
    """Создать настройку"""
    from app.services.repeat_policy_input import validate_repeat_setting

    validate_repeat_setting(setting.key, setting.value)
    if setting.key == ALL_FREE_AUTO_APPROVE_KEY:
        lock_all_free_policy(db)
    db_setting = ClinicSettings(**setting.model_dump(), updated_by=user_id)
    db.add(db_setting)
    if commit:
        db.commit()
    else:
        db.flush()
    db.refresh(db_setting)
    return db_setting


def update_setting(
    db: Session, key: str, setting: ClinicSettingsUpdate, user_id: int, *, commit: bool = True
) -> ClinicSettings | None:
    """Обновить настройку"""
    from app.services.repeat_policy_input import validate_repeat_setting

    if "value" in setting.model_fields_set:
        validate_repeat_setting(key, setting.value)
    if key == ALL_FREE_AUTO_APPROVE_KEY:
        lock_all_free_policy(db)
        db_setting = (db.query(ClinicSettings).filter(ClinicSettings.key == key)
                      .populate_existing().first())
    else:
        db_setting = get_setting_by_key(db, key)
    if not db_setting:
        return None

    for field, value in setting.model_dump(exclude_unset=True).items():
        setattr(db_setting, field, value)

    db_setting.updated_by = user_id
    if commit:
        db.commit()
    else:
        db.flush()
    db.refresh(db_setting)
    return db_setting


def update_settings_batch(
    db: Session, category: str, settings: dict[str, Any], user_id: int, *, commit: bool = True
) -> list[ClinicSettings]:
    """Массовое обновление настроек"""
    if category == "clinic":
        settings = normalize_clinic_setting_keys(settings)

    from app.services.repeat_policy_input import validate_repeat_setting

    for key, value in settings.items():
        validate_repeat_setting(key, value)

    if ALL_FREE_AUTO_APPROVE_KEY in settings:
        lock_all_free_policy(db)

    updated_settings = []

    for key, value in settings.items():
        # Проверяем существование настройки
        query = db.query(ClinicSettings).filter(ClinicSettings.key == key)
        if key == ALL_FREE_AUTO_APPROVE_KEY:
            query = query.populate_existing()
        db_setting = query.first()

        if db_setting:
            # Обновляем существующую
            db_setting.value = value
            db_setting.updated_by = user_id
        else:
            # Создаем новую
            db_setting = ClinicSettings(
                key=key, value=value, category=category, updated_by=user_id
            )
            db.add(db_setting)

        updated_settings.append(db_setting)

    if commit:
        db.commit()
    else:
        db.flush()
    for setting in updated_settings:
        db.refresh(setting)

    return updated_settings


def _ticket_print_storage_key(field_name: str) -> str:
    return f"{TICKET_PRINT_SETTINGS_PREFIX}{field_name}"


def _coerce_ticket_print_bool(value: Any, default: bool) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, int | float):
        return bool(value)
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"1", "true", "yes", "on"}:
            return True
        if normalized in {"0", "false", "no", "off"}:
            return False
    return bool(value)


def get_ticket_print_settings(db: Session) -> dict[str, bool]:
    """Получить настройки печати талонов с подстановкой значений по умолчанию."""
    result = dict(TICKET_PRINT_SETTINGS_DEFAULTS)
    settings = get_settings_by_category(db, TICKET_PRINT_SETTINGS_CATEGORY)

    for setting in settings:
        storage_key = setting.key or ""
        if storage_key.startswith(TICKET_PRINT_SETTINGS_PREFIX):
            field_name = storage_key.removeprefix(TICKET_PRINT_SETTINGS_PREFIX)
        else:
            field_name = storage_key

        if field_name not in result:
            continue

        result[field_name] = _coerce_ticket_print_bool(
            setting.value, result[field_name]
        )

    return result


def update_ticket_print_settings(
    db: Session, settings: dict[str, Any], user_id: int
) -> dict[str, bool]:
    """Обновить настройки печати талонов."""
    updates: dict[str, Any] = {}

    for field_name in TICKET_PRINT_SETTINGS_DEFAULTS:
        if field_name not in settings:
            continue
        updates[_ticket_print_storage_key(field_name)] = _coerce_ticket_print_bool(
            settings[field_name], TICKET_PRINT_SETTINGS_DEFAULTS[field_name]
        )

    if updates:
        update_settings_batch(db, TICKET_PRINT_SETTINGS_CATEGORY, updates, user_id)

    return get_ticket_print_settings(db)


# ===================== ВРАЧИ =====================


def get_doctors(
    db: Session,
    skip: int = 0,
    limit: int = 100,
    active_only: bool = False,
    eligible_only: bool = False,
    exclude_internal_only: bool = False,
) -> list[Doctor]:
    """Получить список врачей

    ``eligible_only`` (Codex round-7 P2): apply the incomplete-profile
    predicate IN THE DATABASE QUERY so pagination cannot crowd eligible
    doctors out of the result (filtering the "general" sentinel AFTER the
    row cap omitted eligible doctors beyond the cap while the caller's
    limit allowed more rows).

    ``exclude_internal_only`` (QD-1.1, Codex round-4 P2): hide the
    synthetic queue-resource rows (internal-only sentinel owners) from
    human-facing doctor selectors — picking them would fail booking
    eligibility with a guaranteed 409. Opt-in on purpose: queue-machinery
    callers (queue settings per specialty) keep seeing resource rows.

    Deterministic ordering (doctor id ascending) — the registrar doctor
    selector and the admin doctor list render this list as-is, so an
    undefined row order would reshuffle doctors of the same specialty
    between calls/pages (from #2967).
    """
    query = db.query(Doctor)

    if active_only:
        query = query.filter(Doctor.active == True)
    if eligible_only:
        # Codex round-9 P2: blank/whitespace specialties are incomplete
        # too (is_doctor_profile_incomplete normalizes), so the SQL
        # predicate must exclude them as well — trim(NULL) is NULL and
        # NULL != '' is not true, so NULL rows are excluded implicitly.
        query = query.filter(
            func.trim(Doctor.specialty) != "",
            Doctor.specialty != INCOMPLETE_DOCTOR_SPECIALTY,
        )
    if exclude_internal_only:
        from app.core.roles import INTERNAL_ONLY_ROLE_SPELLINGS
        from app.models.user import User

        query = query.outerjoin(User, User.id == Doctor.user_id).filter(
            or_(
                Doctor.user_id.is_(None),
                User.role.is_(None),
                func.lower(User.role).notin_(INTERNAL_ONLY_ROLE_SPELLINGS),
            )
        )

    return query.order_by(Doctor.id.asc()).offset(skip).limit(limit).all()


def get_doctor_by_id(db: Session, doctor_id: int) -> Doctor | None:
    """Получить врача по ID"""
    return db.query(Doctor).filter(Doctor.id == doctor_id).first()


def get_doctor_by_id_for_update(db: Session, doctor_id: int) -> Doctor | None:
    """Lock and refresh a Doctor row before website publication changes."""
    return (
        db.query(Doctor)
        .filter(Doctor.id == doctor_id)
        .with_for_update()
        .populate_existing()
        .first()
    )


def get_doctor_website_slug_conflict(
    db: Session, *, slug: str, exclude_doctor_id: int | None = None
) -> Doctor | None:
    query = db.query(Doctor).filter(Doctor.slug == slug)
    if exclude_doctor_id is not None:
        query = query.filter(Doctor.id != exclude_doctor_id)
    return query.first()


def get_doctor_by_user_id(db: Session, user_id: int) -> Doctor | None:
    """Получить врача по ID пользователя"""
    return db.query(Doctor).filter(Doctor.user_id == user_id).first()


def get_doctors_by_specialty(
    db: Session,
    specialty: str,
    eligible_only: bool = False,
    exclude_internal_only: bool = False,
) -> list[Doctor]:
    """Получить врачей по специальности

    ``eligible_only`` hides the incomplete-profile sentinel ("general")
    from patient-facing selectors — see get_doctors.
    ``exclude_internal_only`` (QD-1.1) hides synthetic queue-resource rows
    — see get_doctors.

    D-1 canonical vocabulary: ``specialty`` matches via
    ``specialty_variants`` (any dental-family spelling finds every
    family row), so callers filtering by "dental" also see canonical
    "dentistry" doctors and vice versa.
    """
    predicates = [
        Doctor.specialty.in_(specialty_variants(specialty)),
        Doctor.active == True,
    ]
    if eligible_only:
        predicates += [
            func.trim(Doctor.specialty) != "",
            Doctor.specialty != INCOMPLETE_DOCTOR_SPECIALTY,
        ]
    query = db.query(Doctor)
    if exclude_internal_only:
        from app.core.roles import INTERNAL_ONLY_ROLE_SPELLINGS
        from app.models.user import User

        query = query.outerjoin(User, User.id == Doctor.user_id)
        predicates += [
            or_(
                Doctor.user_id.is_(None),
                User.role.is_(None),
                func.lower(User.role).notin_(INTERNAL_ONLY_ROLE_SPELLINGS),
            )
        ]
    return query.filter(and_(*predicates)).order_by(Doctor.id.asc()).all()


def create_doctor(db: Session, doctor: DoctorCreate) -> Doctor:
    """Создать врача

    D-1: ``specialty`` is normalized at the write boundary — any
    dental-family spelling ("dental" from the DoctorModal department
    dropdown, legacy "stomatology"/"dentist") is stored canonically as
    "dentistry" (core/specialties.canonical_specialty).
    """
    data = doctor.model_dump()
    if "specialty" in data:
        data["specialty"] = canonical_specialty(data["specialty"])
    if data.get("specialty"):
        lock_profile_link_scopes(db, queue_tags=[data["specialty"]])
    db_doctor = Doctor(**data)
    db.add(db_doctor)
    db.commit()
    db.refresh(db_doctor)
    return db_doctor


def update_doctor(db: Session, doctor_id: int, doctor: DoctorUpdate) -> Doctor | None:
    """Обновить врача."""
    update_data = doctor.model_dump(exclude_unset=True)

    # Read the candidate without a row lock, take the owner-config locks
    # shared with tagged queue joins, then lock and revalidate the row. This
    # preserves the global owner-config -> Doctor row lock order.
    candidate = (
        db.query(Doctor).filter(Doctor.id == doctor_id).populate_existing().first()
    )
    if not candidate:
        return None

    candidate_specialty = canonical_specialty(candidate.specialty)
    if "specialty" in update_data:
        update_data["specialty"] = canonical_specialty(update_data["specialty"])
    new_specialty = update_data.get("specialty", candidate_specialty)
    lock_profile_link_scopes(
        db,
        queue_tags=[candidate_specialty, new_specialty],
    )

    db_doctor = (
        db.query(Doctor)
        .filter(Doctor.id == doctor_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if not db_doctor:
        return None

    if canonical_specialty(db_doctor.specialty) != candidate_specialty:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "reason": "profile_binding_changed",
                "stale_fields": ["specialty"],
                "message": (
                    "Специальность врача изменилась во время сохранения. "
                    "Обновите карточку и повторите действие."
                ),
            },
        )

    for field, value in update_data.items():
        if field == "specialty":
            # D-1: canonicalize on update too (PUT /admin/doctors path).
            value = canonical_specialty(value)
        if field == "active" and value is False:
            # Deactivation hides the public card. A later reactivation must
            # require an explicit website republish operation.
            if db_doctor.show_on_website:
                logger.info("[FIX] Hid the doctor website card during deactivation")
            db_doctor.show_on_website = False
        setattr(db_doctor, field, value)

    db.commit()
    db.refresh(db_doctor)
    return db_doctor


def delete_doctor(db: Session, doctor_id: int) -> bool:
    """Удалить врача (мягкое удаление)."""
    candidate = (
        db.query(Doctor).filter(Doctor.id == doctor_id).populate_existing().first()
    )
    if not candidate:
        return False

    candidate_specialty = canonical_specialty(candidate.specialty)
    lock_profile_link_scopes(db, queue_tags=[candidate_specialty])

    db_doctor = (
        db.query(Doctor)
        .filter(Doctor.id == doctor_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if not db_doctor:
        return False

    if canonical_specialty(db_doctor.specialty) != candidate_specialty:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "reason": "profile_binding_changed",
                "stale_fields": ["specialty"],
                "message": (
                    "Специальность врача изменилась во время удаления. "
                    "Обновите карточку и повторите действие."
                ),
            },
        )

    if db_doctor.show_on_website:
        logger.info("[FIX] Hid the doctor website card during deletion")
    db_doctor.active = False
    db_doctor.show_on_website = False
    db.commit()
    return True


# ===================== РАСПИСАНИЯ =====================


def get_doctor_schedules(db: Session, doctor_id: int) -> list[Schedule]:
    """Получить расписание врача"""
    return (
        db.query(Schedule)
        .filter(and_(Schedule.doctor_id == doctor_id, Schedule.active == True))
        .order_by(Schedule.weekday)
        .all()
    )


def _lock_doctor_schedule_mutation(db: Session, doctor_id: int) -> None:
    """Serialize clinic Schedule writes with appointment slot confirmation.

    Public availability reads ``clinic.Schedule`` while holding the same
    Doctor row lock used by appointment writers. Acquiring that lock before
    every schedule mutation prevents a schedule edit from committing between
    a booking confirmation's availability recheck and Appointment commit.
    """
    lock_doctor_for_slot_reservation(db, doctor_id)


def create_schedule(db: Session, schedule: ScheduleCreate) -> Schedule:
    """Создать расписание"""
    _lock_doctor_schedule_mutation(db, schedule.doctor_id)
    db_schedule = Schedule(**schedule.model_dump())
    db.add(db_schedule)
    db.commit()
    db.refresh(db_schedule)
    return db_schedule


def update_schedule(
    db: Session, schedule_id: int, schedule: ScheduleUpdate
) -> Schedule | None:
    """Обновить расписание"""
    db_schedule = db.query(Schedule).filter(Schedule.id == schedule_id).first()
    if not db_schedule:
        return None

    _lock_doctor_schedule_mutation(db, db_schedule.doctor_id)
    db_schedule = (
        db.query(Schedule)
        .filter(Schedule.id == schedule_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not db_schedule:
        return None

    for field, value in schedule.model_dump(exclude_unset=True).items():
        setattr(db_schedule, field, value)

    db.commit()
    db.refresh(db_schedule)
    return db_schedule


def update_weekly_schedule(
    db: Session, doctor_id: int, schedules: list[dict], *, only_if_empty: bool = False
) -> list[Schedule]:
    """Обновить недельное расписание врача"""
    _lock_doctor_schedule_mutation(db, doctor_id)
    if only_if_empty:
        # Check inside the same lock as all other schedule and slot writers.
        if get_doctor_schedules(db, doctor_id):
            raise HTTPException(status_code=409, detail="Doctor already has a schedule")
    else:
        db.query(Schedule).filter(Schedule.doctor_id == doctor_id).update({"active": False})

    # Создаем новые
    new_schedules = []
    for schedule_data in schedules:
        db_schedule = Schedule(doctor_id=doctor_id, **schedule_data)
        db.add(db_schedule)
        new_schedules.append(db_schedule)

    db.commit()
    for schedule in new_schedules:
        db.refresh(schedule)

    return new_schedules


def delete_schedule(db: Session, schedule_id: int) -> bool:
    """Удалить расписание"""
    db_schedule = db.query(Schedule).filter(Schedule.id == schedule_id).first()
    if not db_schedule:
        return False

    _lock_doctor_schedule_mutation(db, db_schedule.doctor_id)
    db_schedule = (
        db.query(Schedule)
        .filter(Schedule.id == schedule_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not db_schedule:
        return False

    db_schedule.active = False
    db.commit()
    return True


# ===================== КАТЕГОРИИ УСЛУГ =====================


def get_service_categories(
    db: Session, specialty: str | None = None, active_only: bool = True
) -> list[ServiceCategory]:
    """Получить категории услуг"""
    query = db.query(ServiceCategory)

    if specialty:
        query = query.filter(ServiceCategory.specialty == specialty)

    if active_only:
        query = query.filter(ServiceCategory.active == True)

    return query.all()


def get_service_category_by_id(db: Session, category_id: int) -> ServiceCategory | None:
    """Получить категорию по ID"""
    return db.query(ServiceCategory).filter(ServiceCategory.id == category_id).first()


def get_service_category_by_code(db: Session, code: str) -> ServiceCategory | None:
    """Получить категорию по коду"""
    return db.query(ServiceCategory).filter(ServiceCategory.code == code).first()


def create_service_category(
    db: Session, category: ServiceCategoryCreate
) -> ServiceCategory:
    """Создать категорию услуг"""
    db_category = ServiceCategory(**category.model_dump())
    db.add(db_category)
    db.commit()
    db.refresh(db_category)
    return db_category


def update_service_category(
    db: Session, category_id: int, category: ServiceCategoryUpdate
) -> ServiceCategory | None:
    """Обновить категорию услуг"""
    db_category = get_service_category_by_id(db, category_id)
    if not db_category:
        return None

    for field, value in category.model_dump(exclude_unset=True).items():
        setattr(db_category, field, value)

    db.commit()
    db.refresh(db_category)
    return db_category


def delete_service_category(db: Session, category_id: int) -> bool:
    """Удалить категорию (мягкое удаление)"""
    db_category = get_service_category_by_id(db, category_id)
    if not db_category:
        return False

    db_category.active = False
    db.commit()
    return True


# ===================== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ =====================


def get_queue_settings(db: Session) -> dict[str, Any]:
    """Получить настройки очередей"""
    settings = get_settings_by_category(db, "queue")

    result = {
        "timezone": "Asia/Tashkent",
        "queue_start_hour": 7,
        "auto_close_time": "09:00",
        "start_numbers": {},
        "max_per_day": {},
    }

    for setting in settings:
        if setting.key == "timezone":
            result["timezone"] = setting.value
        elif setting.key == "queue_start_hour":
            result["queue_start_hour"] = setting.value
        elif setting.key == "auto_close_time":
            result["auto_close_time"] = setting.value
        elif setting.key.startswith("start_number_"):
            specialty = setting.key.replace("start_number_", "")
            # D-1: legacy rows may carry any dental-family suffix; expose
            # the canonical segment so the settings screen reads a single
            # key regardless of which spelling a deployment stored.
            result["start_numbers"][canonical_specialty(specialty)] = setting.value
        elif setting.key.startswith("max_per_day_"):
            specialty = setting.key.replace("max_per_day_", "")
            result["max_per_day"][canonical_specialty(specialty)] = setting.value

    return result


def clinic_today(db: Session) -> date:
    """SSOT: календарный день КЛИНИКИ по таймзоне очередей.

    Host date.today() на UTC-хосте между 19:00 и полуночью уже «вчера»
    для Asia/Tashkent (см. get_queue_settings().timezone), а createVisit
    дефолтит visit_date на день клиники. Все сравнения visit_date
    ("визит на сегодня?") обязаны использовать ЭТУ дату, иначе в этом
    окне подтверждение ошибочно пропускает выдачу номеров очереди и
    активацию confirmed → open (main CI red 2026-09-04 19:05Z-19:47Z).
    """
    from datetime import datetime
    from zoneinfo import ZoneInfo

    tz_name = get_queue_settings(db).get("timezone", "Asia/Tashkent")
    return datetime.now(ZoneInfo(tz_name)).date()


def update_queue_settings(
    db: Session, settings: dict[str, Any], user_id: int
) -> dict[str, Any]:
    """Обновить настройки очередей"""
    updates = {}

    # Базовые настройки
    if "timezone" in settings:
        updates["timezone"] = settings["timezone"]
    if "queue_start_hour" in settings:
        updates["queue_start_hour"] = settings["queue_start_hour"]
    if "auto_close_time" in settings:
        updates["auto_close_time"] = settings["auto_close_time"]

    # Стартовые номера по специальностям
    if "start_numbers" in settings:
        for specialty, number in settings["start_numbers"].items():
            # D-1: normalize the specialty segment — a screen editing by a
            # legacy profile key ("stomatology") must not resurrect a row
            # runtime code (keyed by doctor.specialty) ignores.
            updates[f"start_number_{canonical_specialty(specialty)}"] = number

    # Лимиты по специальностям
    if "max_per_day" in settings:
        for specialty, limit in settings["max_per_day"].items():
            updates[f"max_per_day_{canonical_specialty(specialty)}"] = limit

    # Массовое обновление
    update_settings_batch(db, "queue", updates, user_id)

    return get_queue_settings(db)


# ===================== ЭФФЕКТИВНЫЕ НАСТРОЙКИ ОЧЕРЕДЕЙ (RQ-23.a) =====================

_CHAIN_ORDER = ["clinic", "department", "owner", "day_snapshot"]


def _report_field(
    field: str,
    level: str,
    value: Any,
    *,
    live: bool,
    applied_when: list[str],
    note: str,
    runtime_consumers: list[str] | None = None,
    snapshot_field: str | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "field": field,
        "level": level,
        "value": value,
        "live": live,
        "applied_when": applied_when,
        "note": note,
    }
    if runtime_consumers is not None:
        entry["runtime_consumers"] = runtime_consumers
    if snapshot_field is not None:
        entry["snapshot_field"] = snapshot_field
    return entry


def _dead_department_queue_settings(
    settings_row: Any | None,
) -> dict[str, dict[str, Any]]:
    """Honest per-field report for the DepartmentQueueSettings block.

    The queue runtime reads NONE of these fields today (verified RQ-23.a
    discovery: the only live consumer of the block is ``queue_prefix`` in
    the registrar department list). Visibility/recordability is governed
    by ``Department.active`` + ``QueueProfile.is_active`` (RQ-13.a), day
    limits come from the OWNER snapshot and clinic per-specialty caps.
    The report flags each field explicitly so nothing stays SILENTLY
    non-working (F-19 / RQ-23 result criterion).
    """
    if settings_row is None:
        raw: dict[str, Any] = {}
    else:
        raw = {
            "enabled": settings_row.enabled,
            "queue_type": settings_row.queue_type,
            "queue_prefix": settings_row.queue_prefix,
            "max_daily_queue": settings_row.max_daily_queue,
            "max_concurrent_queue": settings_row.max_concurrent_queue,
            "avg_wait_time": settings_row.avg_wait_time,
            "show_on_display": settings_row.show_on_display,
            "auto_close_time": settings_row.auto_close_time,
        }

    prefix = raw.get("queue_prefix")
    return {
        "queue_prefix": {
            "value": prefix,
            "live": True,
            "runtime_consumers": ["registrar_department_list_display"],
            "note": (
                "Единственное живое поле блока: префикс в списке отделений "
                "регистратуры; при отсутствии строки — первая буква ключа."
            ),
        },
        "enabled": {
            "value": raw.get("enabled"),
            "live": False,
            "note": (
                "Runtime не читает: видимость вкладок и направлений "
                "управляется Department.active + QueueProfile.is_active "
                "(RQ-13.a, D-06 деактивационная семантика)."
            ),
        },
        "queue_type": {
            "value": raw.get("queue_type"),
            "live": False,
            "note": (
                "Runtime не читает: тип/состав дня определяется queue_tag "
                "и владельцем строки дня, не этим полем."
            ),
        },
        "max_daily_queue": {
            "value": raw.get("max_daily_queue"),
            "live": False,
            "note": (
                "Runtime не читает: дневная капа строки дня снимается с "
                "владельца (Doctor/QueueResource.max_online_per_day) при "
                "создании дня; онлайн-выдача ограничена клиникой "
                "(max_per_day_<спец>). Подключение этого поля — "
                "отдельное продуктовое решение (механика не определена)."
            ),
        },
        "max_concurrent_queue": {
            "value": raw.get("max_concurrent_queue"),
            "live": False,
            "note": "Runtime не читает: параллельные записи движком очереди не ограничиваются этим полем.",
        },
        "avg_wait_time": {
            "value": raw.get("avg_wait_time"),
            "live": False,
            "note": "Runtime не читает: оценки ожидания строятся из позиций в строке, не из этого поля.",
        },
        "show_on_display": {
            "value": raw.get("show_on_display"),
            "live": False,
            "note": "Runtime не читает: показ на табло определяется данными очереди, не этим полем.",
        },
        "auto_close_time": {
            "value": raw.get("auto_close_time"),
            "live": False,
            "note": (
                "Runtime не читает: тень одноимённого клиника-поля. "
                "Движок автозакрытия работает на снимке дня "
                "DailyQueue.online_end_time."
            ),
        },
    }


def get_effective_queue_settings_report(
    db: Session,
    *,
    department_id: int | None = None,
    tag: str | None = None,
) -> dict[str, Any]:
    """RQ-23.a (D-06 APPROVED, E-039; S-20): effective settings REPORT.

    Pure read-model computation over EXISTING rows (owner decision:
    «SSOT-функция — чистое вычисление над существующими строками»). It
    attributes a source level to every managed setting, reuses the
    RQ-13.b SSOT helper ``effective_day_start_number`` for start-number
    values (anti-drift), flags fields the runtime never reads, and
    reports today's frozen day snapshots (D-06: активная очередь не
    переписывается задним числом). No writes, no behavior change.
    """
    from app.models.department import Department, DepartmentQueueSettings
    from app.models.online_queue import DailyQueue, QueueResource

    clinic = get_queue_settings(db)
    today = clinic_today(db)

    tag_key = tag or "default"

    fields: list[dict[str, Any]] = [
        _report_field(
            "timezone",
            "clinic",
            clinic.get("timezone", "Asia/Tashkent"),
            live=True,
            applied_when=["immediate"],
            runtime_consumers=["clinic_today_day_boundary"],
            note=(
                "Time SSOT (#3142): календарный день клиники и границы "
                "дня следуют этой таймзоне; host-дата не используется."
            ),
        ),
        _report_field(
            "queue_start_hour",
            "clinic",
            clinic.get("queue_start_hour", 7),
            live=True,
            applied_when=["immediate", "day_creation_snapshot"],
            runtime_consumers=["online_entry_gate", "day_creation_snapshot"],
            snapshot_field="DailyQueue.online_start_time",
            note=(
                "Legacy admission gate продолжает читать настройку; для v1 "
                "старт снимается в DailyQueue.online_start_time при создании. "
                "Уже созданные v1 строки не меняются при обновлении настройки."
            ),
        ),
        _report_field(
            "auto_close_time",
            "clinic",
            clinic.get("auto_close_time", "09:00"),
            live=True,
            applied_when=["day_creation_snapshot"],
            runtime_consumers=["v1_online_admission_gate", "queue_auto_close"],
            snapshot_field="DailyQueue.online_end_time",
            note=(
                "Только новые daily_online_issuances_v1 очереди фиксируют "
                "это значение как admission cutoff; текущие legacy очереди "
                "не переводятся и сохраняют старую admission policy. "
                "Планировщик перехода к обслуживанию читает end-time snapshot "
                "строки; сам admission cutoff не зависит от планировщика."
            ),
        ),
        _report_field(
            "start_numbers",
            "clinic",
            clinic.get("start_numbers", {}),
            live=True,
            applied_when=["day_creation_snapshot"],
            runtime_consumers=["effective_day_start_number"],
            snapshot_field="DailyQueue.start_number",
            note=(
                "Цепочка D-06 для НОВОГО дня: владелец "
                "(start_number_online > 1) → клиника "
                "(start_numbers[tag] → SPECIALTY_START_NUMBERS[tag] → 1); "
                "ресурсная ось (QD-2C) — значение реестра безусловно. "
                "Отделение-уровень стартового номера: у "
                "DepartmentQueueSettings поля нет — уровень фактически "
                "отсутствует (отчёт фиксирует это честно)."
            ),
        ),
        _report_field(
            "max_per_day",
            "clinic",
            clinic.get("max_per_day", {}),
            live=True,
            applied_when=["immediate"],
            runtime_consumers=["online_issuance_cap"],
            note=(
                "Лимит онлайн-выдачи по специальности на живое чтение "
                "(дефолт 15); отдельный сервисный путь использует env "
                "ONLINE_MAX_PER_DAY. Дневная капа строки дня — снимок "
                "владельца (max_online_per_day) при создании дня."
            ),
        ),
    ]

    report: dict[str, Any] = {
        "timezone": clinic.get("timezone", "Asia/Tashkent"),
        "clinic_today": today.isoformat(),
        "chain_order": _CHAIN_ORDER,
        "clinic_settings": clinic,
        "fields": fields,
        "department": None,
        "resources": [],
        "active_day": [],
    }

    # --- Owner axis (department scope): the chain value per doctor ----
    dept_doctor_ids: list[int] = []
    if department_id is not None:
        dept = db.query(Department).filter(Department.id == department_id).first()
        if dept is None:
            raise ValueError(f"department {department_id} not found")

        # Lazy import: the SSOT helper lives in the queue-domain crud and
        # lazily imports get_queue_settings from THIS module — a module
        # level import would be circular.
        from app.crud.queue_resource_routing import effective_day_start_number

        doctors = db.query(Doctor).filter(Doctor.department_id == department_id).all()
        dept_doctor_ids = [int(d.id) for d in doctors]

        owner_overrides = []
        for d in doctors:
            effective = effective_day_start_number(db, doctor=d, queue_tag=tag)
            owner_overrides.append(
                {
                    "doctor_id": int(d.id),
                    "specialty": d.specialty,
                    "active": bool(d.active),
                    "start_number_online": int(d.start_number_online or 1),
                    "max_online_per_day": int(d.max_online_per_day or 0),
                    "effective_start_number": int(effective),
                    "source": (
                        "owner" if int(d.start_number_online or 0) > 1 else "clinic"
                    ),
                }
            )

        settings_row = (
            db.query(DepartmentQueueSettings)
            .filter(DepartmentQueueSettings.department_id == department_id)
            .first()
        )
        report["department"] = {
            "department_id": int(dept.id),
            "key": dept.key,
            "name_ru": dept.name_ru,
            "active": bool(dept.active),
            "queue_settings": _dead_department_queue_settings(settings_row),
            "owner_overrides": owner_overrides,
        }

    # --- Resource axis (tag scope): registry value unconditional ------
    if tag:
        from app.crud.queue_resource_routing import effective_day_start_number

        resources = (
            db.query(QueueResource)
            .filter(QueueResource.queue_tag == tag_key, QueueResource.active.is_(True))
            .all()
        )
        report["resources"] = [
            {
                "queue_resource_id": int(r.id),
                "code": r.code,
                "display_name": r.display_name,
                "start_number_online": int(r.start_number_online or 1),
                "max_online_per_day": int(r.max_online_per_day or 0),
                "effective_start_number": int(
                    effective_day_start_number(db, resource=r, queue_tag=tag)
                ),
                "source": "registry",
            }
            for r in resources
        ]

    # --- Day-snapshot axis: today's frozen rows (D-06 boundary) -------
    day_query = db.query(DailyQueue).filter(DailyQueue.day == today)
    if department_id is not None:
        # Doctor-axis scope: an empty department yields no day rows
        # (never fall back to «all of today» — that would be misleading).
        day_query = day_query.filter(DailyQueue.specialist_id.in_(dept_doctor_ids))
    if tag:
        day_query = day_query.filter(DailyQueue.queue_tag == tag_key)
    for row in day_query.all():
        report["active_day"].append(
            {
                "daily_queue_id": int(row.id),
                "day": row.day.isoformat(),
                "specialist_id": row.specialist_id,
                "queue_resource_id": row.queue_resource_id,
                "queue_tag": row.queue_tag,
                "policy_version": row.policy_version,
                "active": bool(row.active),
                "opened_at": row.opened_at.isoformat() if row.opened_at else None,
                "start_number": int(row.start_number or 1),
                "online_start_time": row.online_start_time,
                "online_end_time": row.online_end_time,
                "max_online_entries": int(row.max_online_entries or 0),
                "source": "day_snapshot",
                "note": (
                    "Снимок действующего дня заморожен при создании "
                    "(policy, время/лимиты/стартовый номер); живые настройки "
                    "не переписывают его задним числом (D-06, E-039)."
                ),
            }
        )

    return report


# === PR-1: Mobile API wrappers ===

from datetime import date as _date  # noqa: E402
from datetime import timedelta as _timedelta  # noqa: E402


def search_doctors(
    db: Session,
    *,
    specialty: str | None = None,
    name: str | None = None,
    available_date: str | None = None,
    limit: int = 10,
    exclude_internal_only: bool = False,
) -> list[Doctor]:
    """Search doctors by specialty and/or name (ILIKE on user.full_name).

    ``available_date`` is currently ignored (no DaySchedule exists) but
    accepted to preserve the endpoint contract.
    ``exclude_internal_only`` (QD-1.1, Codex round-4 P2): hide synthetic
    queue-resource rows from the search selector — see get_doctors.
    """
    query = db.query(Doctor).filter(Doctor.active == True)  # noqa: E712

    if specialty:
        # D-1 canonical vocabulary: any dental-family spelling finds every
        # family row (mobile /doctors/search contract).
        query = query.filter(Doctor.specialty.in_(specialty_variants(specialty)))

    if name or exclude_internal_only:
        # Name lives on the linked User; join via user_id (single join —
        # the sentinel filter and the name filter share it).
        from app.models.user import User

        query = query.outerjoin(User, User.id == Doctor.user_id)

    if exclude_internal_only:
        from app.core.roles import INTERNAL_ONLY_ROLE_SPELLINGS

        query = query.filter(
            or_(
                Doctor.user_id.is_(None),
                User.role.is_(None),
                func.lower(User.role).notin_(INTERNAL_ONLY_ROLE_SPELLINGS),
            )
        )

    if name:
        query = query.filter(User.full_name.ilike(f"%{name}%"))

    return query.limit(limit).all()


def is_doctor_available_today(
    db: Session, doctor_id: int, *, clinic_date: _date | None = None
) -> bool:
    """Return True if the doctor has an active Schedule row for the clinic weekday."""
    today_weekday = (clinic_date or clinic_today(db)).weekday()  # 0=Monday, 6=Sunday
    return (
        db.query(Schedule)
        .filter(
            Schedule.doctor_id == doctor_id,
            Schedule.weekday == today_weekday,
            Schedule.active == True,  # noqa: E712
        )
        .first()
        is not None
    )


def get_next_available_slot(
    db: Session, doctor_id: int, *, clinic_date: _date | None = None
) -> str | None:
    """Return ISO clinic date of the next active weekly Schedule row, or None."""
    today = clinic_date or clinic_today(db)
    for offset in range(7):
        candidate = today + _timedelta(days=offset)
        if (
            db.query(Schedule)
            .filter(
                Schedule.doctor_id == doctor_id,
                Schedule.weekday == candidate.weekday(),
                Schedule.active == True,  # noqa: E712
            )
            .first()
            is not None
        ):
            return candidate.isoformat()
    return None


def get_doctor_schedule(
    db: Session,
    *,
    doctor_id: int,
    date_from: _date,
    date_to: _date,
) -> list[dict[str, Any]]:
    """Return a per-day schedule grid for a doctor over ``[date_from, date_to]``.

    Each day maps to a dict with the date (ISO), weekday Schedule row (if any),
    and the list of appointments on that day.
    """
    schedules = (
        db.query(Schedule)
        .filter(
            Schedule.doctor_id == doctor_id,
            Schedule.active == True,  # noqa: E712
        )
        .all()
    )
    schedules_by_weekday: dict[int, Schedule] = {s.weekday: s for s in schedules}

    from app.models.appointment import Appointment

    appointments = (
        db.query(Appointment)
        .filter(
            Appointment.doctor_id == doctor_id,
            Appointment.appointment_date >= date_from,
            Appointment.appointment_date <= date_to,
            Appointment.status != "cancelled",
        )
        .order_by(Appointment.appointment_date, Appointment.appointment_time)
        .all()
    )
    appts_by_date: dict[_date, list[Appointment]] = {}
    for appt in appointments:
        appts_by_date.setdefault(appt.appointment_date, []).append(appt)

    grid: list[dict[str, Any]] = []
    current = date_from
    while current <= date_to:
        sched = schedules_by_weekday.get(current.weekday())
        appts = appts_by_date.get(current, [])
        grid.append(
            {
                "date": current.isoformat(),
                "weekday": current.weekday(),
                "start_time": (
                    sched.start_time.isoformat() if sched and sched.start_time else None
                ),
                "end_time": (
                    sched.end_time.isoformat() if sched and sched.end_time else None
                ),
                "appointments": [
                    {
                        "id": a.id,
                        "appointment_time": a.appointment_time,
                        "patient_id": a.patient_id,
                        "status": a.status,
                    }
                    for a in appts
                ],
            }
        )
        current += _timedelta(days=1)
    return grid

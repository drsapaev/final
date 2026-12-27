"""
API endpoints для управления настройками клиники в админ панели
"""

import logging
import os
import re
import shutil
from datetime import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from sqlalchemy.orm import Session

from app.api.deps import get_current_active_user, get_db, require_roles
from app.crud import clinic as crud_clinic
from app.models.clinic import ClinicSettings
from app.models.user import User
from app.schemas.clinic import (
    ClinicSettingsBatch,
    ClinicSettingsCreate,
    ClinicSettingsOut,
    ClinicSettingsUpdate,
    QueueSettingsUpdate,
    QueueTestRequest,
    ServiceCategoryOut,
    TicketPrintSettingsOut,
    TicketPrintSettingsUpdate,
)
from app.services.all_free_policy import ALL_FREE_AUTO_APPROVE_KEY, lock_all_free_policy
from app.services.emr_completion_policy import is_completion_setting
from app.services.public_booking_calendar_settings import (
    is_public_booking_calendar_setting_key,
)
from app.services.public_booking_settings import is_public_booking_settings_key
from app.services.registrar_tabs import is_registrar_tabs_setting_key
from app.services.repeat_policy_input import (
    RepeatSettingsWriter,
    finish_repeat_settings_write,
    repeat_settings_writer,
)

router = APIRouter()
logger = logging.getLogger(__name__)
ADMIN_CLINIC_PUBLIC_ERROR = "Internal server error"
CLINIC_WORKING_HOURS_KEYS = (
    "clinic_working_hours_start",
    "clinic_working_hours_end",
)
_CLINIC_WORKING_HOURS_PATTERN = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d")


def _validate_clinic_working_hours_update(db: Session, updates: dict[str, Any]) -> None:
    """Reject invalid effective public hours before persisting clinic settings.

    The settings API accepts partial updates, so compare the submitted values
    with the currently saved counterpart before validating the pair. This
    keeps all admin write routes aligned with the public read model.
    """
    normalized = crud_clinic.normalize_clinic_setting_keys(updates)
    if not any(key in normalized for key in CLINIC_WORKING_HOURS_KEYS):
        return

    current_rows = (
        db.query(ClinicSettings)
        .filter(ClinicSettings.key.in_(CLINIC_WORKING_HOURS_KEYS))
        .all()
    )
    effective = {row.key: row.value for row in current_rows}
    effective.update(
        {
            key: value
            for key, value in normalized.items()
            if key in CLINIC_WORKING_HOURS_KEYS
        }
    )

    start_value = effective.get(CLINIC_WORKING_HOURS_KEYS[0])
    end_value = effective.get(CLINIC_WORKING_HOURS_KEYS[1])
    if start_value is None and end_value is None:
        # Clearing both values restores the documented public defaults.
        return

    parsed: list[time] = []
    for value in (start_value, end_value):
        if not isinstance(value, str) or not _CLINIC_WORKING_HOURS_PATTERN.fullmatch(
            value.strip()
        ):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Clinic working hours must use valid HH:MM values.",
            )
        parsed.append(time.fromisoformat(value.strip()))

    if parsed[0] >= parsed[1]:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Clinic opening time must be earlier than closing time.",
        )


def _canonicalize_clinic_working_hours_categories(
    db: Session, updates: dict[str, Any]
) -> None:
    normalized = crud_clinic.normalize_clinic_setting_keys(updates)
    if not set(normalized).intersection(CLINIC_WORKING_HOURS_KEYS):
        return

    rows = (
        db.query(ClinicSettings)
        .filter(ClinicSettings.key.in_(CLINIC_WORKING_HOURS_KEYS))
        .all()
    )
    for row in rows:
        row.category = "clinic"


def _admin_clinic_http_error(exc: Exception) -> HTTPException:
    logger.warning(
        "Admin clinic endpoint failed error_type=%s",
        type(exc).__name__,
    )
    return HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail=ADMIN_CLINIC_PUBLIC_ERROR,
    )


def _is_reserved_public_booking_setting_key(key: str) -> bool:
    return (
        is_registrar_tabs_setting_key(key)
        or key.strip().lower() == "clinic_wizard_progress"
        or is_completion_setting(key)
        or is_public_booking_calendar_setting_key(key)
        or is_public_booking_settings_key(key)
    )


def _reject_reserved_public_booking_setting_key(key: str) -> None:
    if key.strip().lower() == "clinic_wizard_progress":
        raise HTTPException(status_code=409, detail={"code": "use_clinic_wizard_endpoint"})
    if is_completion_setting(key):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "use_doctors_catalog_endpoint"},
        )
    if is_registrar_tabs_setting_key(key):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "use_registrar_tabs_endpoint"},
        )
    if is_public_booking_calendar_setting_key(key):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "use_public_booking_calendar_endpoint"},
        )
    if is_public_booking_settings_key(key):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "use_public_booking_settings_endpoint"},
        )


# ===================== НАСТРОЙКИ КЛИНИКИ =====================


@router.get("/clinic/settings", response_model=list[ClinicSettingsOut])
def get_clinic_settings(
    category: str = "clinic",
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    """Получить настройки клиники по категории.

    Read access is allowed for any active authenticated staff member so shared
    workstations can resolve clinic branding and other non-sensitive settings.
    Write access remains admin-only on the corresponding PUT/POST endpoints.
    """
    try:
        settings = crud_clinic.get_settings_by_category(db, category)
        return [
            setting
            for setting in settings
            if not _is_reserved_public_booking_setting_key(setting.key)
        ]
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


@router.get("/clinic/settings/{key}", response_model=ClinicSettingsOut)
def get_clinic_setting(
    key: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить конкретную настройку по ключу"""
    if _is_reserved_public_booking_setting_key(key):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Настройка не найдена",
        )
    setting = crud_clinic.get_setting_by_key(db, key)
    if not setting:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Настройка с ключом '{key}' не найдена",
        )
    return setting


@router.put("/clinic/settings", response_model=list[ClinicSettingsOut])
def update_clinic_settings_batch(
    settings: ClinicSettingsBatch,
    db: Session = Depends(get_db),
    writer: RepeatSettingsWriter = Depends(repeat_settings_writer),
):
    """Массовое обновление настроек клиники"""
    if writer.values:
        settings = settings.model_copy(update={"settings": {**settings.settings, **writer.values}})
    if ALL_FREE_AUTO_APPROVE_KEY in settings.settings:
        lock_all_free_policy(db)
    for key in settings.settings:
        _reject_reserved_public_booking_setting_key(key)
    _validate_clinic_working_hours_update(db, settings.settings)
    _canonicalize_clinic_working_hours_categories(db, settings.settings)
    try:
        updated_settings = crud_clinic.update_settings_batch(
            db, "clinic", settings.settings, writer.actor.id, commit=False
        )
        result = [ClinicSettingsOut.model_validate(row) for row in updated_settings]
        finish_repeat_settings_write(writer)
        db.commit()
        return result
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:
        db.rollback()
        raise _admin_clinic_http_error(e) from e


# This handler's complete replay authorization is the global Admin role;
# it has no patient, visit or other per-resource authorization predicate.
update_clinic_settings_batch.idempotency_replay_global_roles = ("Admin",)


@router.put("/clinic/settings/{key}", response_model=ClinicSettingsOut)
def update_clinic_setting(
    key: str,
    setting: ClinicSettingsUpdate,
    db: Session = Depends(get_db),
    writer: RepeatSettingsWriter = Depends(repeat_settings_writer),
):
    """Обновить конкретную настройку"""
    try:
        if key in writer.values:
            setting = setting.model_copy(update={"value": writer.values[key]})
        if key == ALL_FREE_AUTO_APPROVE_KEY:
            lock_all_free_policy(db)
        _reject_reserved_public_booking_setting_key(key)
        existing_setting = crud_clinic.get_setting_by_key(db, key)
        if not existing_setting:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Настройка с ключом '{key}' не найдена",
            )
        if key in CLINIC_WORKING_HOURS_KEYS:
            if "value" in setting.model_fields_set:
                _validate_clinic_working_hours_update(db, {key: setting.value})
            existing_setting.category = "clinic"
        updated_setting = crud_clinic.update_setting(db, key, setting, writer.actor.id, commit=False)
        if not updated_setting:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Настройка с ключом '{key}' не найдена",
            )
        result = ClinicSettingsOut.model_validate(updated_setting)
        finish_repeat_settings_write(writer)
        db.commit()
        return result
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:
        db.rollback()
        raise _admin_clinic_http_error(e) from e


update_clinic_setting.idempotency_replay_global_roles = ("Admin",)


@router.post("/clinic/settings", response_model=ClinicSettingsOut)
def create_clinic_setting(
    setting: ClinicSettingsCreate,
    db: Session = Depends(get_db),
    writer: RepeatSettingsWriter = Depends(repeat_settings_writer),
):
    """Создать новую настройку"""
    if setting.key in writer.values:
        setting = setting.model_copy(update={"value": writer.values[setting.key]})
    try:
        if setting.key == ALL_FREE_AUTO_APPROVE_KEY:
            lock_all_free_policy(db)
        _reject_reserved_public_booking_setting_key(setting.key)
        # Проверяем, не существует ли уже такая настройка
        existing = crud_clinic.get_setting_by_key(db, setting.key)
        if existing:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Настройка с ключом '{setting.key}' уже существует",
            )

        if setting.key in CLINIC_WORKING_HOURS_KEYS:
            _validate_clinic_working_hours_update(db, {setting.key: setting.value})
            setting = setting.model_copy(update={"category": "clinic"})
        new_setting = crud_clinic.create_setting(db, setting, writer.actor.id, commit=False)
        result = ClinicSettingsOut.model_validate(new_setting)
        finish_repeat_settings_write(writer)
        db.commit()
        return result
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:
        db.rollback()
        raise _admin_clinic_http_error(e) from e


create_clinic_setting.idempotency_replay_global_roles = ("Admin",)


@router.get("/clinic/ticket-print-settings", response_model=TicketPrintSettingsOut)
def get_ticket_print_settings(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    """Получить настройки печати талонов.

    Read access is allowed for any active authenticated staff member because the
    shared browser ticket renderer needs these flags on registrar/doctor/cashier
    workstations too. Writes remain admin-only.
    """
    try:
        return crud_clinic.get_ticket_print_settings(db)
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


@router.put("/clinic/ticket-print-settings", response_model=TicketPrintSettingsOut)
def update_ticket_print_settings(
    settings: TicketPrintSettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Обновить настройки печати талонов."""
    try:
        return crud_clinic.update_ticket_print_settings(
            db,
            settings.model_dump(exclude_unset=True),
            current_user.id,
        )
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


# ===================== ЗАГРУЗКА ЛОГОТИПА =====================


@router.post("/clinic/logo", response_model=dict[str, Any])
def upload_clinic_logo(
    file: UploadFile = File(...), current_user: User = Depends(require_roles("Admin"))
):
    """Загрузить логотип клиники"""
    try:
        # Проверяем тип файла
        if not file.content_type.startswith("image/"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Файл должен быть изображением",
            )

        # Проверяем размер файла (макс 5MB)
        if file.size > 5 * 1024 * 1024:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Размер файла не должен превышать 5MB",
            )

        # Создаем директорию если не существует
        upload_dir = Path("static/uploads/clinic")
        upload_dir.mkdir(parents=True, exist_ok=True)

        # Генерируем имя файла
        file_extension = file.filename.split(".")[-1] if file.filename else "png"
        filename = f"logo.{file_extension}"
        file_path = upload_dir / filename

        # Сохраняем файл
        with file_path.open("wb") as buffer:
            shutil.copyfileobj(file.file, buffer)

        # Возвращаем URL логотипа
        logo_url = f"/static/uploads/clinic/{filename}"

        return {
            "success": True,
            "logo_url": logo_url,
            "filename": filename,
            "size": file.size,
            "content_type": file.content_type,
        }

    except HTTPException:
        raise
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


# ===================== НАСТРОЙКИ ОЧЕРЕДЕЙ =====================


@router.get("/queue/settings", response_model=dict[str, Any])
def get_queue_settings(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """Получить настройки системы очередей"""
    try:
        settings = crud_clinic.get_queue_settings(db)
        return settings
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


@router.put("/queue/settings", response_model=dict[str, Any])
def update_queue_settings(
    settings: QueueSettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Обновить настройки системы очередей"""
    try:
        updated_settings = crud_clinic.update_queue_settings(
            db, settings.model_dump(), current_user.id
        )
        return {
            "success": True,
            "message": "Настройки очередей обновлены",
            "settings": updated_settings,
        }
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


@router.get("/queue/settings/effective", response_model=dict[str, Any])
def get_effective_queue_settings(
    department_id: int | None = None,
    tag: str | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """RQ-23.a (D-06 APPROVED, S-20): отчёт эффективных настроек очереди.

    Read-only вычисление над существующими строками: каждый управляемый
    параметр получает источник (клиника → отделение → владелец → снимок
    дня), флаг «живое/не применяется» и время применения. Фронтенд
    отображает результат и источник уровня (D-06); поведение очередей
    отчёт не меняет.
    """
    try:
        return crud_clinic.get_effective_queue_settings_report(
            db, department_id=department_id, tag=tag
        )
    except HTTPException:
        raise
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


@router.post("/queue/test", response_model=dict[str, Any])
def test_queue_generation(
    request: QueueTestRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Тестирование генерации QR токена для очереди"""
    try:
        # Получаем врача
        doctor = crud_clinic.get_doctor_by_id(db, request.doctor_id)
        if not doctor:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Врач с ID {request.doctor_id} не найден",
            )

        # Генерируем тестовый токен
        import uuid
        from datetime import date, datetime

        test_date = (
            datetime.strptime(request.date, "%Y-%m-%d").date()
            if request.date
            else date.today()
        )
        test_token = str(uuid.uuid4())

        return {
            "success": True,
            "message": "Тестовый QR токен сгенерирован",
            "test_data": {
                "token": test_token,
                "doctor_id": doctor.id,
                "doctor_specialty": doctor.specialty,
                "doctor_cabinet": doctor.cabinet,
                "date": test_date.isoformat(),
                "start_number": doctor.start_number_online,
                "max_per_day": doctor.max_online_per_day,
                "qr_url": f"/pwa/queue?token={test_token}",
            },
        }
    except HTTPException:
        raise
    except Exception as e:
        raise _admin_clinic_http_error(e) from e


# ===================== ИНФОРМАЦИЯ О СИСТЕМЕ =====================


@router.get("/system/info", response_model=dict[str, Any])
def get_system_info(current_user: User = Depends(require_roles("Admin"))):
    """Получить информацию о системе"""
    try:
        import platform
        from datetime import datetime

        import psutil

        return {
            "system": {
                "platform": platform.platform(),
                "python_version": platform.python_version(),
                "cpu_count": psutil.cpu_count(),
                "memory_total": psutil.virtual_memory().total,
                "memory_available": psutil.virtual_memory().available,
                "disk_usage": psutil.disk_usage("/").percent,
            },
            "application": {
                "version": "1.0.0",
                "environment": os.getenv("ENVIRONMENT", "development"),
                "timezone": os.getenv("TIMEZONE", "Asia/Tashkent"),
                "uptime": datetime.now().isoformat(),
            },
        }
    except Exception as e:
        logger.warning(
            "Admin clinic system info endpoint failed error_type=%s",
            type(e).__name__,
        )
        return {
            "error": ADMIN_CLINIC_PUBLIC_ERROR,
            "basic_info": {
                "environment": os.getenv("ENVIRONMENT", "development"),
                "timezone": os.getenv("TIMEZONE", "Asia/Tashkent"),
            },
        }


# ===================== КАТЕГОРИИ УСЛУГ =====================


@router.get("/service-categories", response_model=list[ServiceCategoryOut])
def get_service_categories(
    specialty: str | None = None,
    active_only: bool = True,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить категории услуг"""
    try:
        categories = crud_clinic.get_service_categories(
            db, specialty=specialty, active_only=active_only
        )
        return categories
    except Exception as e:
        raise _admin_clinic_http_error(e) from e

"""
Схемы для мобильного API
"""

from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class MobilePushTestResponse(BaseModel):
    """FCM acceptance is independent of the persistent inbox entry."""

    status: Literal["success", "error"]
    message: str
    inbox_saved: bool
    fcm_status: Literal["accepted", "failed", "unknown", "skipped"]
    timestamp: datetime


class MobileLoginRequest(BaseModel):
    """Запрос мобильной аутентификации"""

    model_config = ConfigDict(protected_namespaces=())

    phone: str = Field(..., description="Номер телефона")
    password: str | None = Field(None, description="Пароль (опционально)")
    totp_code: str | None = Field(
        None,
        min_length=6,
        max_length=6,
        description="TOTP код при включённой 2FA; значение действует в стандартном временном окне и не ограничено одним входом",
    )
    backup_code: str | None = Field(
        None,
        min_length=8,
        max_length=10,
        description="Одноразовый резервный код при включённой 2FA",
    )
    telegram_id: str | None = Field(None, description="Telegram ID")
    device_token: str | None = Field(
        None, description="Токен устройства для push-уведомлений"
    )


class MobileLoginResponse(BaseModel):
    """Ответ мобильной аутентификации"""

    model_config = ConfigDict(protected_namespaces=())

    access_token: str = Field(..., description="JWT токен")
    refresh_token: str | None = Field(
        None,
        description="Refresh token для продления сессии (использовать с /mobile/auth/refresh)",
    )
    token_type: str = Field(default="bearer", description="Тип токена")
    expires_in: int = Field(..., description="Время жизни токена в секундах")
    user: dict[str, Any] = Field(..., description="Информация о пользователе")
    permissions: list[str] = Field(
        default_factory=list, description="Разрешения пользователя"
    )


class MobilePatientProfile(BaseModel):
    """Профиль пациента для мобильного приложения"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    name: str
    phone: str
    birth_year: int | None = None
    address: str | None = None
    telegram_id: str | None = None
    created_at: datetime
    last_visit: datetime | None = None
    total_visits: int = 0
    upcoming_appointments: int = 0


class PatientProfileOut(BaseModel):
    """Профиль пациента для API"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    fio: str
    phone: str
    birth_year: int | None = None
    address: str | None = None
    telegram_id: str | None = None
    created_at: datetime


class MobileAppointmentSummary(BaseModel):
    """Краткая информация о записи для мобильного приложения"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    doctor_name: str
    doctor_specialty: str
    appointment_date: datetime
    status: str
    total_cost: float | None = None
    services: list[str] = Field(default_factory=list)
    can_cancel: bool = True
    can_reschedule: bool = True


class MobileAppointmentDetail(BaseModel):
    """Детальная информация о записи"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    doctor_name: str
    doctor_specialty: str
    doctor_phone: str | None = None
    appointment_date: datetime
    status: str
    complaint: str | None = None
    diagnosis: str | None = None
    prescription: str | None = None
    total_cost: float | None = None
    services: list[dict[str, Any]] = Field(default_factory=list)
    payment_status: str
    can_cancel: bool = True
    can_reschedule: bool = True
    notes: str | None = None


class MobileBookAppointmentRequest(BaseModel):
    """Запрос на запись к врачу"""

    model_config = ConfigDict(protected_namespaces=())

    doctor_id: int = Field(..., description="ID врача")
    preferred_date: str = Field(..., description="Предпочтительная дата (YYYY-MM-DD)")
    preferred_time: str | None = Field(
        None, description="Предпочтительное время (HH:MM)"
    )
    complaint: str | None = Field(None, description="Жалобы")
    services: list[int] = Field(default_factory=list, description="ID услуг")
    notes: str | None = Field(None, description="Дополнительные заметки")


class MobileBookAppointmentResponse(BaseModel):
    """Ответ на запись к врачу"""

    model_config = ConfigDict(protected_namespaces=())

    appointment_id: int
    appointment_date: datetime
    doctor_name: str
    doctor_specialty: str
    total_cost: float
    status: str
    confirmation_code: str | None = None
    payment_required: bool = False
    payment_url: str | None = None


class MobileQueueRequest(BaseModel):
    """Запрос на запись в очередь"""

    model_config = ConfigDict(protected_namespaces=())

    specialty: str = Field(..., description="Специализация")
    services: list[int] = Field(default_factory=list, description="ID услуг")
    notes: str | None = Field(None, description="Дополнительные заметки")


class MobileQueueResponse(BaseModel):
    """Ответ на запись в очередь"""

    model_config = ConfigDict(protected_namespaces=())

    queue_id: int
    queue_number: int
    specialty: str
    estimated_wait_time: int | None = None  # в минутах
    status: str
    position_in_queue: int
    can_cancel: bool = True


class MobileLabResult(BaseModel):
    """Результат анализа для мобильного приложения"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    test_name: str
    result: str
    normal_range: str | None = None
    status: str  # normal, abnormal, critical
    test_date: datetime
    doctor_notes: str | None = None
    file_url: str | None = None  # PDF с результатами


class MobilePaymentRequest(BaseModel):
    """Запрос на оплату"""

    model_config = ConfigDict(protected_namespaces=())

    appointment_id: int
    amount: float
    payment_method: str  # card, payme, click
    description: str | None = None


class MobilePaymentResponse(BaseModel):
    """Ответ на запрос оплаты"""

    model_config = ConfigDict(protected_namespaces=())

    payment_id: int
    payment_url: str
    amount: float
    currency: str = "UZS"
    status: str
    expires_at: datetime


class MobileNotificationSettings(BaseModel):
    """Настройки уведомлений для мобильного приложения"""

    model_config = ConfigDict(protected_namespaces=())

    appointment_reminders: bool = True
    queue_updates: bool = True
    lab_results: bool = True
    payment_notifications: bool = True
    push_enabled: bool = True
    email_enabled: bool = False
    sms_enabled: bool = False


class MobileQuickStats(BaseModel):
    """Быстрая статистика для мобильного приложения"""

    model_config = ConfigDict(protected_namespaces=())

    total_appointments: int = 0
    upcoming_appointments: int = 0
    completed_appointments: int = 0
    total_spent: float = 0.0
    last_visit: datetime | None = None
    favorite_doctor: str | None = None
    pending_payments: int = 0


class MobileErrorResponse(BaseModel):
    """Стандартный ответ об ошибке для мобильного API"""

    model_config = ConfigDict(protected_namespaces=())

    error: str = Field(..., description="Код ошибки")
    message: str = Field(..., description="Сообщение об ошибке")
    details: dict[str, Any] | None = Field(None, description="Дополнительные детали")
    timestamp: datetime = Field(default_factory=datetime.utcnow)


class MobileSuccessResponse(BaseModel):
    """Стандартный ответ об успехе для мобильного API"""

    model_config = ConfigDict(protected_namespaces=())

    success: bool = Field(default=True)
    message: str = Field(..., description="Сообщение об успехе")
    data: dict[str, Any] | None = Field(None, description="Данные ответа")
    timestamp: datetime = Field(default_factory=datetime.utcnow)


# === ДОПОЛНИТЕЛЬНЫЕ СХЕМЫ ДЛЯ API ===


class AppointmentUpcomingOut(BaseModel):
    """Предстоящие записи для API"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    doctor_name: str
    specialty: str
    appointment_date: datetime
    status: str
    clinic_address: str


class BookAppointmentRequest(BaseModel):
    """Запрос на запись к врачу для API"""

    model_config = ConfigDict(protected_namespaces=())

    doctor_id: int = Field(..., description="ID врача")
    appointment_date: date = Field(..., description="Дата записи (YYYY-MM-DD)")
    specialty: str = Field(..., description="Специализация")
    patient_id: int | None = Field(None, description="ID пациента")
    patient_fio: str | None = Field(None, description="ФИО пациента")
    patient_phone: str | None = Field(None, description="Телефон пациента")


class LabResultOut(BaseModel):
    """Результаты анализов для API"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    test_name: str
    result_value: str
    reference_range: str
    unit: str
    result_date: datetime = Field(
        description="Дата выпуска версии или дата записи legacy-результата"
    )
    status: str = Field(
        description="Статус для отображения. unknown означает отсутствие подтверждённой оценки"
    )
    notes: str | None = None
    source_root_instance_id: int | None = Field(
        None, description="Идентификатор исходного бланка"
    )
    source_instance_id: int | None = Field(
        None, description="Идентификатор выпущенной версии бланка"
    )
    supersedes_instance_id: int | None = Field(
        None, description="Идентификатор заменённой версии бланка"
    )
    evaluation_status: str | None = Field(
        None, description="Статус оценки из снимка выпущенной версии"
    )
    interpretation: str | None = Field(
        None, description="Интерпретация из снимка выпущенной версии"
    )


class MobileNotificationOut(BaseModel):
    """Уведомления для API"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    title: str
    message: str
    created_at: datetime
    read: bool
    type: str


class MobileNotificationCreate(BaseModel):
    """Создание уведомления для API"""

    model_config = ConfigDict(protected_namespaces=())

    user_id: int
    title: str
    message: str
    type: str


class MobileAppointmentDetailOut(BaseModel):
    """Детали записи для API"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    patient_id: int
    doctor_id: int
    doctor_name: str
    specialty: str
    appointment_date: datetime
    status: str
    complaint: str | None = None
    diagnosis: str | None = None
    total_cost: float | None = None
    created_at: datetime
    updated_at: datetime


class MobileVisitDetailOut(BaseModel):
    """Детали визита для API"""

    model_config = ConfigDict(protected_namespaces=())

    id: int
    appointment_id: int
    patient_id: int
    doctor_id: int
    doctor_name: str
    visit_date: datetime
    status: str
    diagnosis: str | None = None
    prescription: str | None = None
    recommendations: str | None = None
    total_cost: float | None = None
    created_at: datetime
    updated_at: datetime


# === DEVICE ATTESTATION (P0-6d FIX) ===


class MobileAttestRequest(BaseModel):
    """Request body for POST /mobile/attest.

    P0-6d FIX: previously this endpoint accepted ``request: dict[str, Any]``
    with no validation. Now Pydantic enforces:

    - ``platform`` is one of ``android`` / ``ios`` (required).
    - ``integrity_token`` is required for Android (max 32KB — Play
      Integrity tokens are typically ~1-2KB but we leave headroom).
    - ``device_token`` is required for iOS (max 32KB — Device Check
      tokens are similarly small).
    - ``package_name`` / ``bundle_id`` are optional identifier strings
      capped at 200 chars.
    - ``nonce`` is an optional replay-protection string capped at 256
      chars.

    The handler still performs the conditional token-presence checks
    so the error messages remain identical to the pre-fix behavior.
    """

    model_config = ConfigDict(protected_namespaces=())

    platform: str = Field(
        ...,
        pattern="^(android|ios)$",
        description="Attestation platform: 'android' or 'ios'",
    )
    integrity_token: str | None = Field(
        None,
        max_length=32_000,
        description="Google Play Integrity token (Android only)",
    )
    device_token: str | None = Field(
        None,
        max_length=32_000,
        description="Apple Device Check token (iOS only)",
    )
    package_name: str | None = Field(
        None,
        max_length=200,
        description="Android package name (e.g. com.clinic.mobile)",
    )
    bundle_id: str | None = Field(
        None,
        max_length=200,
        description="iOS bundle identifier (e.g. com.clinic.mobile)",
    )
    nonce: str | None = Field(
        None,
        max_length=256,
        description="Optional replay-protection nonce",
    )

"""
CRUD операции для работы с визитами
"""

from collections.abc import Mapping
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import and_, desc, insert
from sqlalchemy.orm import Session

from app.models.service import Service
from app.models.visit import Visit, VisitService
from app.services.appointment_duration_snapshot import (
    duration_snapshot_for_service,
    duration_snapshot_for_service_id,
)
from app.services.encounter_creation import resolve_new_encounter
from app.services.service_mapping import normalize_service_code


def _validated_currency_map(
    services: list[dict[str, Any]] | None,
    trusted_currency_by_service: Mapping[int, str] | None,
) -> dict[int, str] | None:
    """Validate a server-owned catalog snapshot before creating any rows.

    Callers must obtain this map from a locked and authorized catalog, never
    from request data. Missing maps preserve the historical unknown currency.
    """
    if trusted_currency_by_service is None:
        return None
    if not isinstance(trusted_currency_by_service, Mapping):
        raise ValueError("Invalid trusted service currencies")
    expected: set[int] = set()
    for item in services or []:
        if not isinstance(item, dict):
            raise ValueError("Invalid service identity")
        service_id = item.get("service_id") or item.get("id")
        if type(service_id) is not int or service_id <= 0:
            raise ValueError("Invalid service identity")
        expected.add(service_id)
    currencies = dict(trusted_currency_by_service)
    if set(currencies) != expected or any(type(key) is not int for key in currencies):
        raise ValueError("Incomplete trusted service currencies")
    if any(
        type(value) is not str
        or len(value) != 3
        or not value.isascii()
        or not value.isalpha()
        or not value.isupper()
        for value in currencies.values()
    ):
        raise ValueError("Invalid trusted service currency")
    return currencies


def get_visit(db: Session, visit_id: int) -> Visit | None:
    """Получить визит по ID"""
    return db.query(Visit).filter(Visit.id == visit_id).first()


def get_visits_by_patient(
    db: Session, patient_id: int, limit: int = 100, status: str | None = None
) -> list[Visit]:
    """Получить визиты пациента"""
    query = db.query(Visit).filter(Visit.patient_id == patient_id)

    if status:
        query = query.filter(Visit.status == status)

    return query.order_by(desc(Visit.created_at)).limit(limit).all()


def patient_has_visit_with_doctors(
    db: Session,
    *,
    patient_id: int,
    doctor_ids: set[int],
) -> bool:
    """Return whether a patient has a visit assigned to an allowed doctor ID."""
    if not doctor_ids:
        return False
    return (
        db.query(Visit.id)
        .filter(
            Visit.patient_id == patient_id,
            Visit.doctor_id.in_(doctor_ids),
        )
        .first()
        is not None
    )


def get_visits_by_doctor(
    db: Session,
    doctor_id: int,
    visit_date: date | None = None,
    status: str | None = None,
    limit: int = 100,
) -> list[Visit]:
    """Получить визиты врача"""
    query = db.query(Visit).filter(Visit.doctor_id == doctor_id)

    if visit_date:
        query = query.filter(Visit.visit_date == visit_date)

    if status:
        query = query.filter(Visit.status == status)

    return (
        query.order_by(desc(Visit.visit_date), desc(Visit.visit_time))
        .limit(limit)
        .all()
    )


def get_today_visits_by_doctor(db: Session, doctor_id: int) -> list[Visit]:
    """Получить сегодняшние визиты врача"""
    return get_visits_by_doctor(
        db=db, doctor_id=doctor_id, visit_date=date.today(), status="open"
    )


def create_visit(
    db: Session,
    patient_id: int,
    doctor_id: int | None = None,
    visit_date: date | None = None,
    visit_time: str | None = None,
    department: str | None = None,
    discount_mode: str = "none",
    notes: str | None = None,
    services: list[dict[str, Any]] | None = None,
    # Параметры для side-effects (безопасность при миграции)
    auto_status: bool = True,
    notify: bool = False,
    log: bool = True,
    # Дополнительные поля для совместимости
    status: str | None = None,
    approval_status: str | None = None,
    confirmed_at: datetime | None = None,
    confirmed_by: str | None = None,
    source: str = "desk",
    # Fix C (cart atomicity): владелец транзакции может отключить внутренний
    # commit и закоммитить композицию сам (см. /registrar/cart).
    commit: bool = True,
    encounter_id: int | None = None,
    trusted_currency_by_service: Mapping[int, str] | None = None,
    ordinary_registrar_cart: bool = False,
    locked_cart_services: Mapping[int, Service] | None = None,
) -> Visit:
    """
    Создать новый визит - единая функция для всего проекта.

    Args:
        db: Сессия базы данных
        patient_id: ID пациента
        doctor_id: ID врача (опционально)
        visit_date: Дата визита (по умолчанию сегодня)
        visit_time: Время визита в формате HH:MM
        department: Отделение
        discount_mode: Режим скидки (none|repeat|benefit|all_free)
        notes: Примечания
        services: Список услуг (опционально)
        auto_status: Автоматически устанавливать статус "open" (для обратной совместимости)
        notify: Отправлять уведомления (для будущего использования)
        log: Логировать создание визита (для будущего использования)
        commit: закоммитить ли транзакцию внутри функции. True (по умолчанию)
            сохраняет историческое поведение одиночного визита. Код, который
            строит многосущную транзакцию (визиты + invoice + очередь),
            передаёт commit=False и коммитит сам — иначе частичный сбой
            композиции оставляет уже закоммиченные визиты в БД (неатомарно).
        encounter_id: новое server-owned оформление, созданное в этой же
            корневой транзакции для того же пациента; отсутствие оставляет
            неопределённую связь до её безопасного согласования.
        ordinary_registrar_cart: internal opt-in for an ordinary cart's new
            PostgreSQL visit; no lifecycle evidence is written on creation.
        locked_cart_services: active catalog rows locked by the cart in this
            transaction, never supplied by request data.

    Returns:
        Созданный Visit
    """
    currencies = _validated_currency_map(services, trusted_currency_by_service)
    # Нормализуем данные визита
    visit_data = normalize_visit_payload(
        {
            "patient_id": patient_id,
            "doctor_id": doctor_id,
            "visit_date": visit_date,
            "visit_time": visit_time,
            "department": department,
            "discount_mode": discount_mode,
            "notes": notes,
        }
    )

    # Валидируем время визита
    if not validate_visit_time(visit_data["visit_date"], visit_data.get("visit_time")):
        raise ValueError("Некорректная дата или время визита")

    # Создаем визит
    # ⚠️ ИСПРАВЛЕНИЕ: department - это relationship, нужно использовать department_id
    # Если передан department как строка (key), найдем соответствующий department_id
    department_id_value = None
    if visit_data.get("department"):
        dept_key = visit_data.get("department")
        # Если это число, используем как department_id
        if isinstance(dept_key, int):
            department_id_value = dept_key
        # Если это строка (key), ищем department по key
        elif isinstance(dept_key, str):
            from app.models.department import Department

            dept = db.query(Department).filter(Department.key == dept_key).first()
            if dept:
                department_id_value = dept.id

    encounter = (
        resolve_new_encounter(
            db, patient_id=visit_data["patient_id"], encounter_id=encounter_id
        )
        if encounter_id is not None
        else None
    )
    visit = Visit(
        patient_id=visit_data["patient_id"],
        encounter_id=encounter.id if encounter is not None else None,
        doctor_id=visit_data.get("doctor_id"),
        visit_date=visit_data["visit_date"],
        visit_time=visit_data.get("visit_time"),
        department=visit_data.get(
            "department"
        ),  # ✅ ДОБАВЛЕНО: строковое поле department
        department_id=department_id_value,  # ✅ ИСПРАВЛЕНО: используем department_id
        discount_mode=visit_data.get("discount_mode", "none"),
        notes=visit_data.get("notes"),
        status=status or ("open" if auto_status else "pending"),
        approval_status=approval_status,
        confirmed_at=confirmed_at,
        confirmed_by=confirmed_by,
        source=source or "desk",
    )

    private = None
    if visit.discount_mode == "all_free" and visit.status == "pending_confirmation":
        from app.services.all_free_guard import restricted_free_schema

        private = restricted_free_schema(db)
    if (
        private is None
        and ordinary_registrar_cart
        and visit.discount_mode == "none"
        and not commit
        and encounter is not None
        and db.get_bind().dialect.name == "postgresql"
    ):
        # A brand-new ordinary cart visit carries no completion, appointment,
        # repeat-proof, confirmation-token or reminder evidence. Keep the same
        # ORM defaults and generated fields, but leave unrelated nullable
        # columns to their database defaults instead of explicitly writing NULL.
        # Derma projection ignores ORM-new Visit rows too: this plain INSERT
        # obtains a fresh id, creates no EMR, and cannot update an existing
        # visit. Later EMR creation or Visit changes still use the ORM listener.
        db.flush()
        visit = db.scalars(
            insert(Visit)
            .values(
                patient_id=visit.patient_id,
                encounter_id=visit.encounter_id,
                doctor_id=visit.doctor_id,
                visit_date=visit.visit_date,
                visit_time=visit.visit_time,
                department=visit.department,
                department_id=visit.department_id,
                discount_mode=visit.discount_mode,
                notes=visit.notes,
                status=visit.status,
                confirmed_at=visit.confirmed_at,
                confirmed_by=visit.confirmed_by,
                source=visit.source,
                # ORM treats None on this non-null defaulted column as unset.
                **(
                    {"approval_status": visit.approval_status}
                    if visit.approval_status is not None
                    else {}
                ),
            )
            .returning(Visit)
        ).one()
    elif private is None:
        db.add(visit)
        db.flush()
    else:
        from sqlalchemy import text

        if (
            visit.approval_status != "pending"
            or visit.source != "desk"
            or visit.confirmed_at is not None
            or visit.confirmed_by is not None
            or encounter is None
            or not services
            or commit
        ):
            raise ValueError("Pending registrar cart required")
        visit_id = db.execute(
            text(
                f"""
            SELECT {private}.begin_free_visit(
                :patient_id,:encounter_id,:doctor_id,:visit_date,:visit_time,
                :department,:department_id,:notes)
        """
            ),
            {
                key: getattr(visit, key)
                for key in (
                    "patient_id",
                    "encounter_id",
                    "doctor_id",
                    "visit_date",
                    "visit_time",
                    "department",
                    "department_id",
                    "notes",
                )
            },
        ).scalar_one()
        visit = db.get(Visit, visit_id, populate_existing=True)
        if visit is None:
            raise RuntimeError("Pending visit is unavailable")

    # Добавляем услуги, если переданы
    if services:
        for service_data in services:
            service_id = service_data.get("service_id") or service_data.get("id")
            if locked_cart_services is None:
                duration = duration_snapshot_for_service_id(
                    db, service_id, doctor_id=visit.doctor_id
                )
            else:
                service = locked_cart_services.get(service_id)
                if service is None or service.id != service_id or service not in db:
                    raise ValueError("Missing locked cart service")
                duration = duration_snapshot_for_service(service)
            visit_service = VisitService(
                visit_id=visit.id,
                service_id=service_id,
                duration_minutes_snapshot=duration,
                qty=service_data.get("quantity", service_data.get("qty", 1)),
                price=service_data.get("price", 0),
                currency=currencies[service_id] if currencies is not None else None,
                code=(
                    normalize_service_code(service_data.get("code"))
                    if service_data.get("code")
                    else None
                ),
                name=service_data.get("name", ""),
            )
            db.add(visit_service)

    # Логирование
    if log:
        import logging

        logger = logging.getLogger(__name__)
        logger.info(
            "Visit created",
            extra={
                "has_doctor": visit.doctor_id is not None,
                "has_visit_date": visit.visit_date is not None,
                "service_count": len(services) if services else 0,
            },
        )

    # Уведомления (для будущего использования)
    if notify:
        # Здесь можно добавить отправку уведомлений
        pass

    # Fix C (cart atomicity): commit только по явному запросу владельца
    # транзакции. refresh() работает и без commit — объект уже flush'нут.
    if commit:
        db.commit()
    db.refresh(visit)
    return visit


def get_visit_services(db: Session, visit_id: int) -> list[VisitService]:
    """Получить услуги визита"""
    return db.query(VisitService).filter(VisitService.visit_id == visit_id).all()


def add_visit_service(
    db: Session,
    visit_id: int,
    service_id: int,
    quantity: int = 1,
    custom_price: Decimal | float | None = None,
    *,
    trusted_currency: str | None = None,
) -> VisitService:
    """Добавить услугу к визиту.

    PR-10: bumps visit.updated_at so the "Изменено" timestamp in
    registrar/doctor tables reflects doctor-side service additions.
    """
    # Получаем цену услуги
    service = db.query(Service).filter(Service.id == service_id).first()
    price = (
        custom_price if custom_price is not None else (service.price if service else 0)
    )

    # Получаем и нормализуем код услуги
    service_code = None
    if service and hasattr(service, "code") and service.code:
        service_code = normalize_service_code(service.code)
    elif service and hasattr(service, "service_code") and service.service_code:
        service_code = normalize_service_code(service.service_code)

    visit = db.query(Visit).filter(Visit.id == visit_id).first()

    visit_service = VisitService(
        visit_id=visit_id,
        service_id=service_id,
        duration_minutes_snapshot=duration_snapshot_for_service_id(
            db, service_id, doctor_id=visit.doctor_id if visit is not None else None
        ),
        quantity=quantity,
        price=price,
        currency=trusted_currency,
        code=service_code,
        name=service.name if service else "",
    )

    db.add(visit_service)

    # PR-10: bump visit.updated_at so frontend "Изменено" indicator fires.
    if visit is not None:
        visit.updated_at = datetime.now(UTC)

    db.commit()
    db.refresh(visit_service)
    return visit_service


def remove_visit_service(db: Session, visit_service_id: int) -> bool:
    """Удалить услугу из визита.

    PR-10: bumps visit.updated_at so the "Изменено" timestamp in
    registrar/doctor tables reflects doctor-side service removals.
    """
    visit_service = (
        db.query(VisitService).filter(VisitService.id == visit_service_id).first()
    )

    if not visit_service:
        return False

    visit_id = visit_service.visit_id
    db.delete(visit_service)

    # PR-10: bump visit.updated_at so frontend "Изменено" indicator fires.
    visit = db.query(Visit).filter(Visit.id == visit_id).first()
    if visit is not None:
        visit.updated_at = datetime.now(UTC)

    db.commit()
    return True


def get_visits_by_date_range(
    db: Session,
    date_from: date,
    date_to: date,
    doctor_id: int | None = None,
    department: str | None = None,
    status: str | None = None,
) -> list[Visit]:
    """Получить визиты за период"""
    query = db.query(Visit).filter(
        and_(Visit.visit_date >= date_from, Visit.visit_date <= date_to)
    )

    if doctor_id:
        query = query.filter(Visit.doctor_id == doctor_id)

    if department:
        query = query.filter(Visit.department == department)

    if status:
        query = query.filter(Visit.status == status)

    return query.order_by(desc(Visit.visit_date), desc(Visit.visit_time)).all()


def get_visit_statistics(
    db: Session,
    doctor_id: int | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> dict[str, Any]:
    """Получить статистику визитов"""
    query = db.query(Visit)

    if doctor_id:
        query = query.filter(Visit.doctor_id == doctor_id)

    if date_from:
        query = query.filter(Visit.visit_date >= date_from)

    if date_to:
        query = query.filter(Visit.visit_date <= date_to)

    total_visits = query.count()
    completed_visits = query.filter(Visit.status == "closed").count()
    canceled_visits = query.filter(Visit.status == "canceled").count()
    open_visits = query.filter(Visit.status == "open").count()

    return {
        "total_visits": total_visits,
        "completed_visits": completed_visits,
        "canceled_visits": canceled_visits,
        "open_visits": open_visits,
        "completion_rate": round(
            (completed_visits / total_visits * 100) if total_visits > 0 else 0, 2
        ),
    }


def find_or_create_today_visit(
    db: Session, patient_id: int, doctor_id: int, department: str | None = None
) -> Visit:
    """Найти или создать визит на сегодня"""
    # Ищем открытый визит на сегодня
    filters = [
        Visit.patient_id == patient_id,
        Visit.visit_date == date.today(),
        Visit.status == "open",
    ]
    if doctor_id is not None:
        filters.append(Visit.doctor_id == doctor_id)

    visit = db.query(Visit).filter(and_(*filters)).first()

    if not visit:
        # Создаем новый визит
        visit = create_visit(
            db=db,
            patient_id=patient_id,
            doctor_id=doctor_id,
            visit_date=date.today(),
            visit_time=datetime.now().strftime("%H:%M"),
            department=department,
        )

    return visit


# ===================== ЕДИНЫЕ ФУНКЦИИ - SINGLE SOURCE OF TRUTH =====================


def normalize_visit_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """
    Нормализация данных визита - единая функция для всего проекта.

    Приводит данные визита к единому формату, устанавливает значения по умолчанию.

    Args:
        payload: Словарь с данными визита

    Returns:
        Нормализованный словарь с данными визита
    """
    normalized = {}

    # Обязательные поля
    if "patient_id" not in payload:
        raise ValueError("patient_id обязателен для создания визита")
    normalized["patient_id"] = payload["patient_id"]

    # Опциональные поля с значениями по умолчанию
    normalized["doctor_id"] = payload.get("doctor_id")
    normalized["visit_date"] = payload.get("visit_date") or date.today()
    normalized["visit_time"] = payload.get("visit_time")
    normalized["department"] = payload.get("department")
    normalized["discount_mode"] = payload.get("discount_mode", "none")
    normalized["notes"] = payload.get("notes")

    # Дополнительные поля (если есть)
    if "status" in payload:
        normalized["status"] = payload["status"]
    if "approval_status" in payload:
        normalized["approval_status"] = payload["approval_status"]
    if "confirmation_token" in payload:
        normalized["confirmation_token"] = payload["confirmation_token"]

    return normalized


def validate_visit_time(visit_date: date, visit_time: str | None = None) -> bool:
    """
    Валидация даты и времени визита.

    Args:
        visit_date: Дата визита
        visit_time: Время визита в формате HH:MM (опционально)

    Returns:
        True если дата и время валидны, False если нет
    """
    if not visit_date:
        return False

    today = date.today()

    # Дата не должна быть слишком старой (более 1 года назад)
    min_date = date(today.year - 1, 1, 1)
    if visit_date < min_date:
        return False

    # Дата не должна быть слишком далекой в будущем (более 1 года вперед)
    max_date = date(today.year + 1, 12, 31)
    if visit_date > max_date:
        return False

    # Валидация времени (если указано)
    if visit_time:
        try:
            # Проверяем формат HH:MM
            parts = visit_time.split(":")
            if len(parts) != 2:
                return False

            hour = int(parts[0])
            minute = int(parts[1])

            if hour < 0 or hour > 23:
                return False
            if minute < 0 or minute > 59:
                return False
        except (ValueError, AttributeError):
            return False

    return True


def get_visit_history(db: Session, patient_id: int, limit: int = 100) -> list[Visit]:
    """
    Получить историю визитов пациента - единая функция для всего проекта.

    Args:
        db: Сессия базы данных
        patient_id: ID пациента
        limit: Максимальное количество визитов

    Returns:
        Список визитов пациента, отсортированный по дате (от новых к старым)
    """
    return (
        db.query(Visit)
        .filter(Visit.patient_id == patient_id)
        .order_by(desc(Visit.visit_date), desc(Visit.created_at))
        .limit(limit)
        .all()
    )

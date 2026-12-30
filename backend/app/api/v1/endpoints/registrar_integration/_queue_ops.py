from __future__ import annotations

from decimal import Decimal
from typing import Any

from app.api.v1.endpoints.registrar_integration._helpers import *  # noqa
from app.api.v1.endpoints.registrar_integration._helpers import (
    _normalize_registration_discount_mode,
    _serialize_registrar_datetime,
)  # noqa: F401
from app.crud import queue_resource_routing  # QD-2C (round-17 P1)
from app.crud.clinic import clinic_today
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.visit import Visit
from app.schemas.registrar_queue_transfer import (
    QueueTransferRequest,
    QueueTransferResponse,
    QueueTransferTargetsResponse,
)
from app.services.all_free_approval import awaits_all_free_decision
from app.services.payment_invariant_service import PAYMENT_RECONCILIATION_REQUIRED
from app.services.queue_call_authorization import (
    QueueCallAuthorizationError,
    authorize_queue_call,
)
from app.services.queue_service import queue_service  # noqa: F401
from app.services.registrar_queue_transfer import (
    QueueTransferError,
    registrar_queue_transfer_service,
)

_REGISTRAR_QUEUE_CACHE_KEY = "_registrar_queue_read_cache"


@router.get(
    "/registrar/queue-entries/{entry_id}/transfer-targets",
    response_model=QueueTransferTargetsResponse,
    operation_id="registrar_queue_transfer_targets",
)
@router.get(
    "/registrar/queue/entries/{entry_id}/transfer-targets",
    response_model=QueueTransferTargetsResponse,
)
def get_queue_entry_transfer_targets(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    try:
        return registrar_queue_transfer_service.list_targets(
            db, entry_id=entry_id, user=current_user
        )
    except QueueTransferError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code}
        ) from exc


@router.post(
    "/registrar/queue-entries/{entry_id}/transfer",
    response_model=QueueTransferResponse,
    operation_id="registrar_queue_transfer",
)
@router.post(
    "/registrar/queue/entries/{entry_id}/transfer",
    response_model=QueueTransferResponse,
)
def transfer_queue_entry(
    entry_id: int,
    payload: QueueTransferRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    try:
        return registrar_queue_transfer_service.transfer(
            db,
            entry_id=entry_id,
            target_queue_id=payload.target_queue_id,
            expected_source_id=payload.source_queue_id,
            expected_number=payload.source_number,
            reason_code=payload.reason_code,
            user=current_user,
        )
    except QueueTransferError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code}
        ) from exc


def _prime_registrar_queue_read_cache(
    db: Session,
    target_day: date,
    visits: list,
    appointments: list,
    online_entries: list,
    *,
    include_balances: bool = False,
    defer_payment_states: bool = False,
) -> dict[str, Any]:
    """Batch reference reads used while building the registrar queue response.

    The cache lives only for one payload build and is removed by its caller.
    Helpers keep their original query path when called outside this endpoint.
    """
    from sqlalchemy.orm import joinedload, selectinload

    from app.models.appointment import Appointment
    from app.models.clinic import Doctor
    from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
    from app.models.patient import Patient
    from app.models.service import Service
    from app.models.visit import Visit
    from app.services.payment_invariant_service import PaymentInvariantService

    visit_ids = {visit.id for visit in visits if getattr(visit, "id", None)}
    patient_ids = {
        patient_id
        for patient_id in (
            [getattr(visit, "patient_id", None) for visit in visits]
            + [getattr(appointment, "patient_id", None) for appointment in appointments]
            + [getattr(entry, "patient_id", None) for entry in online_entries]
        )
        if patient_id is not None
    }
    appointment_patient_ids = {
        appointment.patient_id
        for appointment in appointments
        if getattr(appointment, "patient_id", None) is not None
    }
    queue_ids = {
        entry.queue_id
        for entry in online_entries
        if getattr(entry, "queue_id", None) is not None
    }

    # Visits are already loaded with their service relationship by the base
    # query. Include linked visits outside that visible set for QR cost/payment
    # fallback, without issuing a query for each queue row.
    linked_visit_ids = {
        entry.visit_id
        for entry in online_entries
        if getattr(entry, "visit_id", None) is not None
    }
    extra_visit_ids = linked_visit_ids - visit_ids
    extra_visits = (
        db.query(Visit)
        .options(
            selectinload(Visit.services),
            joinedload(Visit.patient),
            joinedload(Visit.doctor).joinedload(Doctor.user),
        )
        .filter(Visit.id.in_(extra_visit_ids))
        .all()
        if extra_visit_ids
        else []
    )
    all_visits = {visit.id: visit for visit in [*visits, *extra_visits]}

    visit_services_by_id: dict[int, list] = {}
    service_ids: set[int] = set()
    for visit in [*visits, *extra_visits]:
        visit_services = list(visit.services or [])
        visit_services_by_id[visit.id] = visit_services
        service_ids.update(
            item.service_id
            for item in visit_services
            if getattr(item, "service_id", None) is not None
        )

    service_names: set[str] = set()
    for record in [*appointments, *online_entries]:
        items = getattr(record, "services", None)
        if not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, dict):
                service_id = item.get("id") or item.get("service_id")
                if isinstance(service_id, int):
                    service_ids.add(service_id)
                else:
                    service_name = item.get("name") or item.get("service_name")
                    if isinstance(service_name, str):
                        service_names.add(service_name)
            elif isinstance(item, int):
                service_ids.add(item)
            elif isinstance(item, str) and isinstance(record, Appointment):
                service_names.add(item)

    id_services = (
        db.query(Service).filter(Service.id.in_(service_ids)).all()
        if service_ids
        else []
    )
    name_services = (
        db.query(Service).filter(Service.name.in_(service_names)).all()
        if service_names
        else []
    )
    services_by_id = {service.id: service for service in id_services}
    services_by_name: dict[str, Any] = {}
    services_by_name_candidates: dict[str, list] = {}
    for service in name_services:
        services_by_name.setdefault(service.name, service)
        services_by_name_candidates.setdefault(service.name, []).append(service)
    services = list(services_by_id.values())
    services.extend(
        service for service in name_services if service.id not in services_by_id
    )
    resource_tags = {service.queue_tag for service in services if service.queue_tag}
    active_resources = (
        db.query(QueueResource)
        .filter(
            QueueResource.active.is_(True),
            QueueResource.queue_tag.in_(resource_tags),
        )
        .all()
        if resource_tags
        else []
    )

    patients = (
        db.query(Patient).filter(Patient.id.in_(patient_ids)).all()
        if patient_ids
        else []
    )
    patients_by_id = {patient.id: patient for patient in patients}

    daily_queues = (
        db.query(DailyQueue)
        .options(
            joinedload(DailyQueue.specialist).joinedload(Doctor.user),
            joinedload(DailyQueue.queue_resource),
        )
        .filter(DailyQueue.id.in_(queue_ids))
        .all()
        if queue_ids
        else []
    )
    daily_queues_by_id = {queue.id: queue for queue in daily_queues}

    visit_queue_entries: dict[tuple[int, int], Any] = {}
    if visit_ids:
        linked_entries = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.visit_id.in_(visit_ids))
            .order_by(OnlineQueueEntry.id.asc())
            .all()
        )
        for entry in linked_entries:
            if entry.patient_id is not None:
                visit_queue_entries.setdefault(
                    (entry.visit_id, entry.patient_id), entry
                )

    legacy_visit_keys: set[tuple[int, int | None]] = set()
    if appointment_patient_ids:
        existing_visits = (
            db.query(Visit.patient_id, Visit.doctor_id)
            .filter(
                Visit.visit_date == target_day,
                Visit.patient_id.in_(appointment_patient_ids),
            )
            .all()
        )
        legacy_visit_keys = set(existing_visits)

    appointment_queue_metadata: dict[tuple[int, date, int], Any] = {}
    appointment_doctor_ids = {
        appointment.doctor_id
        for appointment in appointments
        if getattr(appointment, "doctor_id", None) is not None
    }
    if appointment_patient_ids and appointment_doctor_ids:
        rows = (
            db.query(OnlineQueueEntry, DailyQueue.day, DailyQueue.specialist_id)
            .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
            .filter(
                OnlineQueueEntry.patient_id.in_(appointment_patient_ids),
                OnlineQueueEntry.visit_id.is_(None),
                DailyQueue.day == target_day,
                DailyQueue.specialist_id.in_(appointment_doctor_ids),
            )
            .order_by(OnlineQueueEntry.created_at.desc())
            .all()
        )
        # REG-FE-022 (issue 3822): attach an appointment's queue metadata only
        # when EXACTLY ONE unlinked entry matches (patient, day, doctor).
        # Several candidates cannot prove which entry owns the appointment,
        # so the key stays absent and the resolver attaches no ticket.
        #
        # REG-FE-062 (#3803 follow-up, 2026-11-02): uniqueness of the ENTRY is
        # still not a binding to a specific Appointment.id. When SEVERAL
        # non-hidden appointments share the (patient, day, doctor) key, a
        # single unlinked entry cannot prove which appointment owns it —
        # previously BOTH appointments displayed that ticket number. The
        # key is stored only when the entry is unique AND exactly one
        # appointment can own it. ``appointments`` is already scoped to
        # ``appointment_date == target_day`` with hidden statuses excluded,
        # i.e. precisely the appointment rows this payload can display.
        candidates_by_key: dict[tuple[int, date, int], list[Any]] = {}
        for entry, queue_day, specialist_id in rows:
            candidates_by_key.setdefault(
                (entry.patient_id, queue_day, specialist_id), []
            ).append(entry)
        appointments_per_key: dict[tuple[int, date, int], int] = {}
        for appointment in appointments:
            if getattr(appointment, "patient_id", None) is None:
                continue
            if getattr(appointment, "doctor_id", None) is None:
                continue
            appointment_key = (
                appointment.patient_id,
                appointment.appointment_date,
                appointment.doctor_id,
            )
            appointments_per_key[appointment_key] = (
                appointments_per_key.get(appointment_key, 0) + 1
            )
        for key, candidates in candidates_by_key.items():
            if len(candidates) == 1 and appointments_per_key.get(key, 0) == 1:
                appointment_queue_metadata[key] = candidates[0]

    payment_checked_visit_ids = set() if defer_payment_states else set(all_visits)
    balances = {} if include_balances else None
    payment_truth_by_visit = {}
    if not defer_payment_states:
        payment_truth_by_visit = PaymentInvariantService(db).recorded_payment_states(
            list(all_visits.values()), balances=balances
        )

    return {
        "defer_payment_states": defer_payment_states,
        "patients": patients_by_id,
        "patient_ids_checked": patient_ids,
        "services": services,
        "services_by_id": services_by_id,
        "service_ids_checked": service_ids,
        "services_by_name": services_by_name,
        "services_by_name_candidates": services_by_name_candidates,
        "service_names_checked": service_names,
        "active_resource_ids_by_tag": {
            resource.queue_tag: resource.id for resource in active_resources
        },
        "visit_services": visit_services_by_id,
        "visits_by_id": all_visits,
        "visits": all_visits,
        "daily_queues": daily_queues_by_id,
        "daily_queue_ids_checked": queue_ids,
        "visit_queue_entries": visit_queue_entries,
        "visit_queue_entries_ready": True,
        "legacy_visit_keys": legacy_visit_keys,
        "legacy_visit_keys_ready": True,
        "appointment_queue_metadata": appointment_queue_metadata,
        "appointment_queue_metadata_ready": True,
        "balances": balances or {},
        "payment_truth_by_visit": payment_truth_by_visit,
        "payment_checked_visit_ids": payment_checked_visit_ids,
        "default_services_by_specialty": {},
        "online_direction_codes_by_specialty": {},
        "routing_specialists_by_queue": {},
    }


def _cached_patient(db: Session, patient_id: int | None):
    from app.models.patient import Patient

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and patient_id in cache["patient_ids_checked"]:
        return cache["patients"].get(patient_id)
    return db.query(Patient).filter(Patient.id == patient_id).first()


def _cached_visit_services(db: Session, visit_id: int) -> list:
    from app.models.visit import VisitService

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and visit_id in cache["visit_services"]:
        return cache["visit_services"][visit_id]
    return db.query(VisitService).filter(VisitService.visit_id == visit_id).all()


def _cached_service_by_id(db: Session, service_id: int | None):
    from app.models.service import Service

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and service_id in cache["service_ids_checked"]:
        return cache["services_by_id"].get(service_id)
    return db.query(Service).filter(Service.id == service_id).first()


def _cached_service_by_name(db: Session, name: str):
    from app.models.service import Service

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and name in cache["service_names_checked"]:
        return cache["services_by_name"].get(name)
    return db.query(Service).filter(Service.name == name).first()


def _cached_owner_services_by_name(db: Session, name: str) -> list:
    """Keep all exact-name matches; Service.name is not unique."""
    from app.models.service import Service

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and name in cache["service_names_checked"]:
        return cache["services_by_name_candidates"].get(name, [])
    return db.query(Service).filter(Service.name == name).all()


def _cached_services_for_ids(db: Session, service_ids: list[int]) -> list:
    from app.models.service import Service

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and set(service_ids).issubset(cache["service_ids_checked"]):
        requested_ids = set(service_ids)
        return [service for service in cache["services"] if service.id in requested_ids]
    if not service_ids:
        return []
    return db.query(Service).filter(Service.id.in_(service_ids)).all()


def _cached_daily_queue(db: Session, queue_id: int | None):
    from app.models.online_queue import DailyQueue

    if queue_id is None:
        return None
    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and queue_id in cache["daily_queue_ids_checked"]:
        return cache["daily_queues"].get(queue_id)
    return db.query(DailyQueue).filter(DailyQueue.id == queue_id).first()


def _active_resource_id_for_exact_tag(db: Session, tag: str | None) -> int | None:
    from app.models.online_queue import QueueResource

    if not tag:
        return None
    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None:
        return cache["active_resource_ids_by_tag"].get(tag)
    resource = (
        db.query(QueueResource)
        .filter(QueueResource.queue_tag == tag, QueueResource.active.is_(True))
        .first()
    )
    return resource.id if resource else None


def _resolve_registrar_queue_cabinet(
    db: Session, daily_queue_id: int | None
) -> str | None:
    return queue_resource_routing.effective_queue_cabinet(
        _cached_daily_queue(db, daily_queue_id)
    )


def _resolve_registrar_row_owner(
    *,
    db: Session,
    entry_type: str,
    entry_data: Any,
    service_details: list,
) -> tuple[str | None, int | None, int | None]:
    """Return the row's actual owner axis and real DailyQueue id, if linked.

    A specialty bucket's legacy ``doctor_id`` and ordinal ``queue_id`` are
    display metadata, not per-row ownership. Appointment queue-time matching
    by patient/day/doctor is likewise insufficient to prove a queue link.
    """
    queue_entry = None
    if entry_type == "online_queue":
        if getattr(entry_data, "queue_id", None) is not None:
            queue_entry = entry_data
        elif getattr(entry_data, "visit_date", None) is not None:
            queue_entry = _same_patient_queue_entry_for_visit(db, entry_data)
        # An orphaned OQE is explicitly unknown; do not infer a doctor from
        # the linked visit or specialty bucket.
        if queue_entry is None:
            return None, None, None
    elif entry_type == "visit":
        queue_entry = _same_patient_queue_entry_for_visit(db, entry_data)

    if queue_entry is not None:
        daily_queue = _cached_daily_queue(db, queue_entry.queue_id)
        if daily_queue is None:
            return None, None, None
        if daily_queue.queue_resource_id is not None:
            return "resource", daily_queue.queue_resource_id, daily_queue.id
        if daily_queue.specialist_id is not None:
            return "doctor", daily_queue.specialist_id, daily_queue.id
        return None, None, daily_queue.id

    if entry_type == "visit":
        service_items = service_details
    elif entry_type == "appointment":
        service_items = getattr(entry_data, "services", None) or []
    else:
        return None, None, None

    # Resource ownership for a row without a queue requires an exact active
    # registry tag shared by every resolved service in that row. Mixed or
    # unknown services alongside a resource tag are ambiguous.
    tags: set[str | None] = set()
    unresolved_service = False
    for item in service_items:
        candidates = []
        if isinstance(item, dict):
            service_id = item.get("id") or item.get("service_id")
            if isinstance(service_id, int):
                service = _cached_service_by_id(db, service_id)
                candidates = [service] if service else []
            else:
                service_name = item.get("name") or item.get("service_name")
                if isinstance(service_name, str):
                    candidates = _cached_owner_services_by_name(db, service_name)
        elif isinstance(item, int):
            service = _cached_service_by_id(db, item)
            candidates = [service] if service else []
        elif isinstance(item, str):
            candidates = _cached_owner_services_by_name(db, item)
        if not candidates or len(candidates) > 1:
            unresolved_service = True
        for service in candidates:
            tags.add(service.queue_tag)

    resource_ids = {
        resource_id
        for tag in tags
        if (resource_id := _active_resource_id_for_exact_tag(db, tag)) is not None
    }
    if resource_ids:
        if len(resource_ids) == 1 and len(tags) == 1 and not unresolved_service:
            return "resource", next(iter(resource_ids)), None
        return None, None, None

    doctor_id = getattr(entry_data, "doctor_id", None)
    return ("doctor", doctor_id, None) if doctor_id is not None else (None, None, None)


def _cached_default_service_by_specialty(db: Session, specialty: str):
    from app.services.service_mapping import get_default_service_by_specialty

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is None:
        return get_default_service_by_specialty(db, specialty)
    services = cache["default_services_by_specialty"]
    if specialty not in services:
        services[specialty] = get_default_service_by_specialty(db, specialty)
    return services[specialty]


def _cached_online_direction_code(db: Session, specialty: str) -> str | None:
    from app.services.service_mapping import get_unique_active_consultation_code

    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is None:
        return get_unique_active_consultation_code(db, specialty)
    codes = cache["online_direction_codes_by_specialty"]
    if specialty not in codes:
        codes[specialty] = get_unique_active_consultation_code(db, specialty)
    return codes[specialty]


@router.get("/registrar/queue-settings", response_model=dict[str, Any])
def get_registrar_queue_settings(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    """
    Получить настройки очереди для регистратуры
    Из detail.md стр. 303-338: конфигурации очереди
    """
    try:
        queue_settings = crud_clinic.get_queue_settings(db)

        # Дополняем информацией о врачах
        doctors = crud_clinic.get_doctors(db, active_only=True)

        specialty_info = {}
        for doctor in doctors:
            if doctor.specialty not in specialty_info:
                specialty_info[doctor.specialty] = {
                    "start_number": queue_settings.get("start_numbers", {}).get(
                        doctor.specialty, 1
                    ),
                    "max_per_day": queue_settings.get("max_per_day", {}).get(
                        doctor.specialty, 15
                    ),
                    "doctors": [],
                }

            specialty_info[doctor.specialty]["doctors"].append(
                {
                    "id": doctor.id,
                    "name": (
                        doctor.user.full_name if doctor.user else f"Врач #{doctor.id}"
                    ),
                    "cabinet": doctor.cabinet,
                }
            )

        return {
            "timezone": queue_settings.get("timezone", "Asia/Tashkent"),
            "queue_start_hour": queue_settings.get("queue_start_hour", 7),
            "auto_close_time": queue_settings.get("auto_close_time", "09:00"),
            "specialties": specialty_info,
            "current_time": datetime.now(UTC).isoformat(),
        }

    except (ValueError, AttributeError):
        # Ошибки валидации или доступа к атрибутам
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Внутренняя ошибка сервера. Подробности в журнале.",
        )
    except Exception as e:
        # Остальные ошибки (БД, сеть и т.д.)
        from sqlalchemy.exc import SQLAlchemyError

        if isinstance(e, SQLAlchemyError):
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Внутренняя ошибка сервера. Подробности в журнале.",
            )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Внутренняя ошибка сервера. Подробности в журнале.",
        )


# ===================== QR КОДЫ ДЛЯ РЕГИСТРАТУРЫ =====================


@router.post("/registrar/generate-qr", response_model=dict[str, Any])
def generate_qr_for_registrar(
    day: date = Query(..., description="Дата"),
    specialist_id: int = Query(..., description="ID специалиста"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    """
    Генерация QR кода из регистратуры
    Из detail.md стр. 355: POST /api/online-queue/qrcode?day&specialist_id
    """
    try:
        token, token_data = queue_service.assign_queue_token(
            db,
            specialist_id=specialist_id,
            department=None,
            generated_by_user_id=current_user.id,
            target_date=day,
            is_clinic_wide=False,
        )

        # Формируем QR URL для пациентов
        qr_url = f"/pwa/queue?token={token}"

        return {
            "success": True,
            "token": token,
            "qr_url": qr_url,
            "qr_data": f"{qr_url}",  # Данные для QR кода
            "specialist": token_data["specialist_name"],
            "cabinet": token_data["cabinet"],
            "day": day.isoformat(),
            "max_slots": token_data["max_slots"],
            "current_count": token_data["current_count"],
        }

    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Internal server error"
        )
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Внутренняя ошибка сервера. Подробности в журнале.",
        )


# ===================== ОТКРЫТИЕ ПРИЕМА =====================


@router.get("/registrar/reception")
def reception_options(
    day: date,
    specialist_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    rows = crud_queue.reception_queues(db, day, specialist_id)
    today = clinic_today(db)

    def can_call(row: DailyQueue) -> bool:
        if day != today or not row.active:
            return False
        try:
            authorize_queue_call(
                db,
                actor=current_user,
                queue=row,
                resource_allowed_roles=("Admin", "Doctor", "Registrar"),
            )
        except QueueCallAuthorizationError:
            return False
        return True

    return {
        "clinic_date": today,
        "queues": [
            {
                "id": row.id,
                "tag": row.queue_tag,
                "cabinet": queue_resource_routing.effective_queue_cabinet(row),
                "opened_at": row.opened_at,
                "active": row.active,
                "can_call_next": can_call(row),
            }
            for row in rows
        ],
    }


@router.post("/registrar/open-reception", response_model=dict[str, Any])
def open_reception(
    daily_queue_id: int | None = Query(None, ge=0),
    day: date = Query(..., description="Дата"),
    specialist_id: int = Query(..., description="ID специалиста"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    """
    Открытие приема из регистратуры
    Из detail.md стр. 253: Кнопка «Открыть приём сейчас»
    """
    try:
        result = crud_queue.open_daily_queue(
            db, day, specialist_id, daily_queue_id=daily_queue_id, check_current=True
        )

        return {
            "success": True,
            "message": "Прием открыт, онлайн-набор закрыт",
            "opened_at": result["opened_at"],
            "online_entries_transferred": result["online_entries_count"],
        }

    except HTTPException:
        raise
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Внутренняя ошибка сервера. Подробности в журнале.",
        )


# ===================== УПРАВЛЕНИЕ ОЧЕРЕДЯМИ =====================


@router.post("/registrar/queue/{entry_id}/start-visit", response_model=dict[str, Any])
def start_queue_visit(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles(
            "Admin",
            "Registrar",
            "Doctor",
            "cardio",
            "cardiology",
            "derma",
            "dentist",
            "Lab",
        )
    ),
):
    """
    Начать прием для записи в очереди (статус в процессе)
    Legacy queue endpoint accepts only OnlineQueueEntry IDs.
    """
    try:
        from app.models.online_queue import OnlineQueueEntry
        from app.models.visit import Visit

        queue_entry = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.id == entry_id)
            .with_for_update(of=OnlineQueueEntry)
            .populate_existing()
            .first()
        )
        if not queue_entry:
            # This legacy queue route must not fall back to Visit or Appointment IDs:
            # numeric IDs can collide across tables and mutate the wrong record.
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Queue entry not found",
            )

        if queue_entry:
            # REGSTART-BE-001 (audit #3892 group 24): Doctor/specialty/Lab
            # callers must not start another doctor's queue. Admin/Registrar
            # keep the full legacy operator workflow; a Doctor (or specialty
            # role) may start only the queue they own — or a queue of the
            # SAME specialty, mirroring the doctor-panel start route guard.
            # Lab has no clinical queue ownership at all.
            if current_user.role not in ("Admin", "Registrar"):
                entry_queue = queue_entry.queue
                queue_specialist_id = getattr(entry_queue, "specialist_id", None)
                if queue_specialist_id:
                    from app.models.clinic import Doctor as _QueueDoctor

                    queue_doctor = (
                        db.query(_QueueDoctor)
                        .filter(_QueueDoctor.id == queue_specialist_id)
                        .first()
                    )
                    caller_doctor = (
                        db.query(_QueueDoctor)
                        .filter(_QueueDoctor.user_id == current_user.id)
                        .first()
                    )
                    is_owner = (
                        caller_doctor is not None
                        and queue_doctor is not None
                        and caller_doctor.id == queue_doctor.id
                    )
                    same_specialty = (
                        caller_doctor is not None
                        and queue_doctor is not None
                        and bool(caller_doctor.specialty)
                        and bool(queue_doctor.specialty)
                        and (caller_doctor.specialty or "").lower().strip()
                        == (queue_doctor.specialty or "").lower().strip()
                    )
                    if not (is_owner or same_specialty):
                        logger.warning(
                            "start_queue_visit: foreign specialist denied entry_id=%d "
                            "queue_specialist_id=%s caller_user_id=%d",
                            queue_entry.id,
                            queue_specialist_id,
                            current_user.id,
                        )
                        raise HTTPException(
                            status_code=status.HTTP_403_FORBIDDEN,
                            detail="Queue entry belongs to another specialist",
                        )
                else:
                    # REGSTART-BE-001 residual (group95 correction): valid
                    # resource-owned DailyQueue rows use specialist_id=NULL
                    # (queue_resource_id XOR) and previously BYPASSED the
                    # ownership guard entirely, letting Doctor/specialty/Lab
                    # callers start a resource queue entry and its linked
                    # Visit. The canonical doctor-panel route denies
                    # non-Admin/Registrar there too — mirror that here.
                    # Admin/Registrar operators keep the legacy workflow.
                    logger.warning(
                        "start_queue_visit: non-operator denied on resource "
                        "queue entry_id=%d caller_user_id=%d",
                        queue_entry.id,
                        current_user.id,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=(
                            "Записи ресурсной очереди может начать только "
                            "Админ или Регистратор"
                        ),
                    )
            linked_visit = None
            if queue_entry.visit_id:
                linked_visit = (
                    db.query(Visit).filter(Visit.id == queue_entry.visit_id).first()
                )
                if linked_visit and linked_visit.patient_id != queue_entry.patient_id:
                    logger.warning(
                        "start_queue_visit: entry visit owner mismatch entry_id=%d visit_id=%d",
                        queue_entry.id,
                        linked_visit.id,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Queue entry visit does not belong to the queue patient",
                    )

            queue_status = str(queue_entry.status or "").strip().lower()
            terminal_statuses = (
                REGISTRAR_CANCEL_BLOCKED_STATUSES
                | REGISTRAR_HIDDEN_QUEUE_STATUSES
                | {"incomplete"}
            )
            if queue_status in terminal_statuses or (
                linked_visit is None and queue_status not in REGISTRAR_START_STATUSES
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Queue entry cannot be started from the current status",
                )

            changed_at = datetime.now(UTC)
            queue_entry.status = "in_progress"
            queue_entry.updated_at = changed_at
            # Issue #06 Phase 3: delegate visit status transition to
            # VisitLifecycleService for state machine validation + row lock.
            # Only the Visit.status goes through the service; the
            # queue_entry.status is a separate concern (queue_svc domain).
            if linked_visit:
                from app.services.visit_lifecycle_service import VisitLifecycleService

                linked_visit = VisitLifecycleService(db).start_visit(
                    visit_id=linked_visit.id,
                    current_user=current_user,
                )
                linked_visit.updated_at = changed_at

            logger.info(
                "start_queue_visit: started queue entry %d; linked_visit_id=%s; status=%s",
                queue_entry.id,
                queue_entry.visit_id,
                queue_entry.status,
            )

            db.commit()
            db.refresh(queue_entry)
            if linked_visit:
                db.refresh(linked_visit)

            return {
                "success": True,
                "message": "Прием начат успешно",
                "entry": {
                    "id": queue_entry.id,
                    "status": queue_entry.status,
                    "patient_id": queue_entry.patient_id,
                    "visit_id": queue_entry.visit_id,
                },
            }

    except HTTPException:
        raise
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Внутренняя ошибка сервера. Подробности в журнале.",
        )


# ===================== HELPERS ДЛЯ get_today_queues (R-22 decomposition) =====================


def _parse_queue_target_date(target_date: str | None, db=None) -> date:
    """R-22: Парсинг даты для очереди. Возвращает today если невалидно.

    SSOT: дефолт «сегодня» — день КЛИНИКИ по таймзоне очередей
    (crud.clinic.clinic_today), а не host date.today(): на UTC-хосте в
    окне 19:00-24:00 host-дата уже «вчера» для Asia/Tashkent, и экран
    «Сегодняшние очереди» молча показывал прошедший день.
    """
    from datetime import datetime
    from zoneinfo import ZoneInfo

    if target_date:
        import re

        if re.match(r"^\d{4}-\d{2}-\d{2}$", target_date):
            try:
                return datetime.strptime(target_date, "%Y-%m-%d").date()
            except (ValueError, TypeError):
                pass
    if db is not None:
        return clinic_today(db)
    # db недоступен (не должен происходить в эндпоинтах): дефолт клиники
    return datetime.now(ZoneInfo("Asia/Tashkent")).date()


def _normalize_department_filter(department: str | None) -> set[str] | None:
    """R-22: Нормализация department фильтра для очереди."""
    if not department:
        return None
    normalized = str(department).strip().lower()
    aliases = {
        "lab": {"lab", "laboratory"},
        "laboratory": {"lab", "laboratory"},
    }
    return aliases.get(normalized, {normalized})


def _load_queue_data_for_date(
    db: Session, target_day: date, *, lab_page: bool = False
) -> tuple:
    """R-22: Загрузка visits, appointments и online entries для даты.

    Returns:
        tuple of (visits, appointments, online_entries)
    """
    from sqlalchemy.orm import joinedload, selectinload

    from app.models.appointment import Appointment
    from app.models.clinic import Doctor
    from app.models.online_queue import DailyQueue, OnlineQueueEntry
    from app.models.visit import Visit

    visit_query = (
        db.query(Visit)
        .options(
            selectinload(Visit.services),
            joinedload(Visit.patient),
            joinedload(Visit.doctor).joinedload(Doctor.user),
        )
        .filter(
            Visit.visit_date == target_day,
            ~func.lower(func.coalesce(Visit.status, "")).in_(
                REGISTRAR_HIDDEN_QUEUE_STATUSES
            ),
        )
    )
    appointment_query = (
        db.query(Appointment)
        .options(
            joinedload(Appointment.patient),
            joinedload(Appointment.doctor).joinedload(Doctor.user),
            joinedload(Appointment.department),
        )
        .filter(
            Appointment.appointment_date == target_day,
            ~func.lower(func.coalesce(Appointment.status, "")).in_(
                REGISTRAR_HIDDEN_QUEUE_STATUSES
            ),
        )
    )

    # A linked Visit is deliberately suppressed in _process_visits_for_queues.
    # Keep its canonical ticket through service and completion, otherwise the
    # registrar loses the row from both the active and completed views.
    service_states = ("in_progress", "served")
    ticket_query = (
        db.query(OnlineQueueEntry)
        .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
        .filter(
            DailyQueue.day == target_day,
            OnlineQueueEntry.status.in_(("waiting", "called", "paid", *service_states)),
        )
        .order_by(OnlineQueueEntry.queue_time.asc(), OnlineQueueEntry.id.asc())
    )
    if lab_page:
        from sqlalchemy import or_, select

        from app.models.service import Service
        from app.models.visit import VisitService

        # Keep a superset; canonical grouping still decides exact department
        # matches (including whitespace, aliases and doctor fallback).
        online_entries = ticket_query.filter(
            or_(
                DailyQueue.queue_tag.is_(None),
                DailyQueue.queue_tag == "",
                func.lower(DailyQueue.queue_tag).contains("lab"),
            )
        ).all()
        # Ticketed visits need not carry the room's department. A desk ticket
        # with no visit can also be suppressed by a visit in another specialty.
        linked_ids = {row.visit_id for row in online_entries if row.visit_id}
        desk_patients = {
            row.patient_id
            for row in online_entries
            if not row.visit_id
            and row.patient_id
            and row.source not in ("online", "confirmation")
        }
        has_lab_service = (
            select(VisitService.visit_id)
            .join(Service, Service.id == VisitService.service_id)
            .where(
                VisitService.visit_id == Visit.id,
                func.lower(Service.department_key).contains("lab"),
            )
            .exists()
        )
        visits = visit_query.filter(
            or_(
                Visit.id.in_(linked_ids),
                Visit.patient_id.in_(desk_patients),
                func.lower(Visit.department).contains("lab"),
                has_lab_service,
            )
        ).all()
        # Legacy appointments may route via service names in JSON.
        appointments = appointment_query.all()
    else:
        visits = visit_query.all()
        appointments = appointment_query.all()
        online_entries = ticket_query.all()
    # For these later states, never reintroduce a hidden, out-of-day or
    # different patient's visit via a stale link. QR tickets may be unlinked.
    visible_visits = {(visit.id, visit.patient_id) for visit in visits}
    online_entries = [
        entry
        for entry in online_entries
        if entry.status not in service_states
        or entry.visit_id is None
        or (entry.visit_id, entry.patient_id) in visible_visits
    ]

    return visits, appointments, online_entries


def _detect_ecg_services(services: list) -> tuple[bool, int, int]:
    """R-22: Detect ECG services in a visit's service list.

    Checks by queue_tag, service name, and service code.

    Returns:
        tuple of (has_ecg, ecg_count, non_ecg_count)
    """

    has_ecg = False
    ecg_count = 0
    non_ecg_count = 0

    for service in services:
        is_ecg = False

        # Check by queue_tag
        if service.queue_tag == "ecg":
            is_ecg = True

        # Check by service name
        elif service.name:
            name_lower = str(service.name).lower()
            if "экг" in name_lower or "ecg" in name_lower:
                is_ecg = True

        # Check by service code
        if not is_ecg and service.service_code:
            code_upper = str(service.service_code).upper()
            if "ECG" in code_upper or "ЭКГ" in code_upper:
                is_ecg = True

        if is_ecg:
            has_ecg = True
            ecg_count += 1
        else:
            non_ecg_count += 1

    return has_ecg, ecg_count, non_ecg_count


def _ensure_specialty_queue(
    queues_by_specialty: dict,
    specialty: str,
    doctor_id: int | None,
) -> None:
    """R-22: Ensure a specialty queue exists in the grouping dict."""
    if specialty not in queues_by_specialty:
        queues_by_specialty[specialty] = {
            "entries": [],
            "doctor": None,
            "doctor_id": doctor_id,
            # D-2: per-doctor representation — a specialty bucket may
            # contain entries of SEVERAL doctors; the legacy single-doctor
            # slot above is kept for response compatibility.
            "doctors": {},
        }


def _register_bucket_doctor(bucket: dict, doctor: Any) -> None:
    """D-2: accumulate EVERY doctor seen in the bucket so the payload can
    expose the full per-doctor set (id/name/cabinet) instead of relying on
    the arbitrary first-doctor slot."""
    if not doctor or not getattr(doctor, "id", None):
        return
    doctors = bucket.setdefault("doctors", {})
    if doctor.id in doctors:
        return
    user = getattr(doctor, "user", None)
    name = None
    if user:
        name = getattr(user, "full_name", None) or getattr(user, "username", None)
    doctors[doctor.id] = {
        "id": doctor.id,
        "name": name or f"Врач #{doctor.id}",
        "cabinet": getattr(doctor, "cabinet", None),
    }


def _get_visit_queue_time(db: Session, visit: Any) -> Any:
    """R-22: Get queue_time from linked OnlineQueueEntry for a visit."""
    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and cache.get("visit_queue_entries_ready"):
        queue_entry = cache["visit_queue_entries"].get((visit.id, visit.patient_id))
        return queue_entry.queue_time if queue_entry else None

    from app.models.online_queue import OnlineQueueEntry

    try:
        queue_entry = (
            db.query(OnlineQueueEntry)
            .filter(
                OnlineQueueEntry.visit_id == visit.id,
                OnlineQueueEntry.patient_id == visit.patient_id,
            )
            .order_by(OnlineQueueEntry.id.asc())
            .first()
        )
        if queue_entry and queue_entry.queue_time:
            return queue_entry.queue_time
    except Exception:
        pass
    return None


def _get_visit_created_at(visit: Any) -> Any:
    """R-22: Get created_at from visit, preferring confirmed_at if available."""
    if hasattr(visit, "confirmed_at") and visit.confirmed_at:
        return visit.confirmed_at
    return visit.created_at


# ===================== R-22 Phase 3: Online entries + Appointment processing =====================


_SPECIALTY_MAPPING = {
    "cardio": "cardiology",
    "cardiology": "cardiology",
    "derma": "dermatology",
    "dermatology": "dermatology",
    "dentist": "stomatology",
    "stomatology": "stomatology",
    "lab": "laboratory",
    "laboratory": "laboratory",
    "ecg": "echokg",
    "echokg": "echokg",
}


def _process_online_queue_entries(
    db: Session,
    online_entries: list,
    visits: list,
    queues_by_specialty: dict,
    seen_visit_ids: set,
) -> None:
    """R-22 Phase 3: Process OnlineQueueEntry records into specialty queues."""
    from app.models.clinic import Doctor
    from app.models.online_queue import DailyQueue

    for online_entry in online_entries:
        if online_entry.visit_id and online_entry.visit_id in seen_visit_ids:
            continue

        if not online_entry.visit_id and online_entry.patient_id:
            is_qr_entry = online_entry.source in ("online", "confirmation")
            if not is_qr_entry:
                patient_has_visit = any(
                    v.patient_id == online_entry.patient_id for v in visits
                )
                if patient_has_visit:
                    continue

        cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
        if cache is not None and online_entry.queue_id in cache["daily_queues"]:
            daily_queue = cache["daily_queues"][online_entry.queue_id]
        elif (
            cache is not None
            and online_entry.queue_id in cache["daily_queue_ids_checked"]
        ):
            daily_queue = None
        else:
            daily_queue = (
                db.query(DailyQueue)
                .filter(DailyQueue.id == online_entry.queue_id)
                .first()
            )
        if not daily_queue:
            continue

        doctor = getattr(daily_queue, "specialist", None)
        if doctor is None and daily_queue.specialist_id is not None:
            doctor = (
                db.query(Doctor).filter(Doctor.id == daily_queue.specialist_id).first()
            )
        integrity_warnings: list[str] = []
        # QD-2C (Codex round-12 P2): ресурсная очередь (queue_resource_id)
        # — владелец по дизайну РЕЕСТР, не врач: без linked_doctor_missing-шума;
        # карточка строится от оси ресурса (display_name + кабинет очереди)
        resource_owned = daily_queue.queue_resource_id is not None
        if not doctor and not resource_owned:
            integrity_warnings.append("linked_doctor_missing")

        specialty = None
        if daily_queue.queue_tag:
            specialty = daily_queue.queue_tag.lower()
        elif doctor and doctor.department:
            specialty = doctor.department.lower()
        else:
            specialty = "general"

        specialty = _SPECIALTY_MAPPING.get(specialty, specialty)

        if doctor and not doctor.user_id:
            integrity_warnings.append("doctor_without_user")
        if doctor and doctor.user and not doctor.user.is_active:
            integrity_warnings.append("doctor_user_inactive")
        if doctor and not doctor.active:
            integrity_warnings.append("doctor_inactive")
        if doctor and not doctor.cabinet:
            integrity_warnings.append("doctor_cabinet_missing")
        # QD-2C (Codex round-31 P2): integrity-предупреждения врача —
        # только для НЕ-ресурсных поверхностей: у 0059-моста синтет
        # без кабинета по дизайну, а поверхность принадлежит оси
        # ресурса (доктор — маршрутизируемый реликт до стадии E)
        if resource_owned:
            integrity_warnings = [
                w for w in integrity_warnings if w != "doctor_cabinet_missing"
            ]

        _ensure_specialty_queue(
            queues_by_specialty,
            specialty,
            doctor.id if doctor else daily_queue.specialist_id,
        )
        bucket = queues_by_specialty[specialty]
        bucket.setdefault("integrity_warnings", [])
        for warning in integrity_warnings:
            if warning not in bucket["integrity_warnings"]:
                bucket["integrity_warnings"].append(warning)

        if doctor and doctor.id:
            bucket["doctor"] = doctor
            bucket["doctor_id"] = doctor.id
        _register_bucket_doctor(bucket, doctor)
        if resource_owned:
            resource = daily_queue.queue_resource
            bucket["resource_display_name"] = (
                resource.display_name if resource else "Ресурс очереди"
            )
            bucket["resource_cabinet"] = daily_queue.cabinet_number or (
                resource.default_cabinet if resource else None
            )
            # QD-2C (Codex round-17 P1): стабильная идентичность ресурса
            # (queue_resource_id) + маршрутизирующие легаси-специалисты:
            # чистая ресурсная очередь имеет specialist_id NULL, и
            # queue manager на фронте подбирает очередь по ID выбранного
            # врача — routing_specialists дают ось сопоставления, не
            # подменяя владение (specialist_id остаётся NULL)
            bucket["queue_resource_id"] = daily_queue.queue_resource_id
            cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
            if cache is None:
                routing_specialists = queue_resource_routing.routing_specialist_ids(
                    db, daily_queue
                )
            else:
                routing_by_queue = cache["routing_specialists_by_queue"]
                if daily_queue.id not in routing_by_queue:
                    routing_by_queue[daily_queue.id] = (
                        queue_resource_routing.routing_specialist_ids(db, daily_queue)
                    )
                routing_specialists = routing_by_queue[daily_queue.id]
            bucket.setdefault("routing_specialists", routing_specialists)

        entry_time = (
            online_entry.queue_time
            if online_entry.queue_time
            else (
                online_entry.created_at if online_entry.created_at else datetime.now()
            )
        )

        entry = {
            "type": "online_queue",
            "data": online_entry,
            "created_at": (
                online_entry.created_at if online_entry.created_at else datetime.now()
            ),
            "queue_time": entry_time,
        }
        # Keep the legacy echokg bucket for existing consumers, but expose
        # the canonical ECG row tag expected by the seeded registrar profile.
        if daily_queue.queue_tag == "ecg":
            entry["queue_tag"] = "ecg"
        bucket["entries"].append(entry)


def _process_legacy_appointments(
    db: Session,
    appointments: list,
    queues_by_specialty: dict,
    seen_appointment_ids: set,
    today: date,
) -> None:
    """R-22 Phase 3: Process legacy Appointment records into specialty queues."""
    from app.models.visit import Visit

    for appointment in appointments:
        if appointment.id in seen_appointment_ids:
            continue
        seen_appointment_ids.add(appointment.id)

        specialty = None
        appointment_date = getattr(appointment, "appointment_date", today)
        patient_id = getattr(appointment, "patient_id", None)

        if hasattr(appointment, "services") and appointment.services:
            for service_item in appointment.services:
                service = None
                if isinstance(service_item, dict):
                    service_id = service_item.get("id")
                    if service_id:
                        service = _cached_service_by_id(db, service_id)
                elif isinstance(service_item, int):
                    service = _cached_service_by_id(db, service_item)
                elif isinstance(service_item, str):
                    service = _cached_service_by_name(db, service_item)
                if service and service.department_key:
                    specialty = service.department_key
                    break

        if not specialty:
            specialty = appointment.department_key or "general"

        visit_exists = False
        doctor_id = getattr(appointment, "doctor_id", None)
        if patient_id and appointment_date:
            try:
                visit_filters = [
                    Visit.patient_id == patient_id,
                    Visit.visit_date == appointment_date,
                ]
                if doctor_id is not None:
                    visit_filters.append(Visit.doctor_id == doctor_id)
                else:
                    visit_filters.append(Visit.doctor_id.is_(None))
                cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
                if cache is not None and cache.get("legacy_visit_keys_ready"):
                    existing_visit = (patient_id, doctor_id) in cache[
                        "legacy_visit_keys"
                    ]
                else:
                    existing_visit = (
                        db.query(Visit).filter(and_(*visit_filters)).first()
                    )
                if existing_visit:
                    visit_exists = True
            except Exception:
                pass

        if visit_exists:
            continue

        _ensure_specialty_queue(queues_by_specialty, specialty, doctor_id)

        appointment_queue_time = None
        try:
            if patient_id and appointment_date and doctor_id is not None:
                cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
                if cache is not None and cache.get("appointment_queue_metadata_ready"):
                    queue_entry_row = cache["appointment_queue_metadata"].get(
                        (patient_id, appointment_date, doctor_id)
                    )
                else:
                    queue_entry_row = db.execute(
                        text(
                            """
                        SELECT qe.queue_time
                        FROM queue_entries qe
                        JOIN daily_queues dq ON qe.queue_id = dq.id
                        WHERE qe.patient_id = :patient_id
                          AND qe.visit_id IS NULL
                          AND dq.day = :appointment_date
                          AND dq.specialist_id = :doctor_id
                        ORDER BY qe.created_at DESC
                        LIMIT 1
                    """
                        ),
                        {
                            "patient_id": patient_id,
                            "appointment_date": appointment_date,
                            "doctor_id": doctor_id,
                        },
                    ).first()
                if queue_entry_row and queue_entry_row.queue_time:
                    appointment_queue_time = queue_entry_row.queue_time
        except Exception:
            pass

        queues_by_specialty[specialty]["entries"].append(
            {
                "type": "appointment",
                "data": appointment,
                "created_at": appointment.created_at,
                "queue_time": appointment_queue_time,
            }
        )

        if not queues_by_specialty[specialty]["doctor"]:
            appointment_doctor = getattr(appointment, "doctor", None)
            if appointment_doctor:
                queues_by_specialty[specialty]["doctor"] = appointment_doctor
        _register_bucket_doctor(
            queues_by_specialty[specialty], getattr(appointment, "doctor", None)
        )


# ===================== R-22 Phase 4: Entry serialization + queue payload =====================


def _serialize_queue_entry(
    *,
    entry_type: str,
    record_id: int | None,
    source: str,
    appointment_id_value: int | None,
    entry_visit_id: int | None,
    queue_entry_number: int | None,
    patient_id: int | None,
    patient_name: str,
    patient_birth_year: int | None,
    phone: str,
    address: str | None,
    services: list,
    service_codes: list,
    service_details: list,
    entry_wrapper: dict,
    total_cost: float | int,
    payment_status: str | None,
    payment_type: str | None,
    available_actions: list,
    canonical_status: str,
    entry_queue_time: Any,
    entry_updated_at: Any,
    entry_display_time_kind: str,
    visit_time: str | None,
    discount_mode: str,
    entry_data: Any,
    latest_lab_report: dict | None,
    entry_department_key: str | None,
    entry_department: str | None,
    queue_owner_kind: str | None,
    queue_owner_id: int | None,
    daily_queue_id: int | None,
    queue_entry_id: int | None = None,
    record_date: Any = None,
) -> dict:
    """R-22 Phase 4: Serialize a single queue entry into the API response dict."""
    can_mark_paid = "mark_paid" in available_actions
    can_start_visit = "start_visit" in available_actions
    can_print_ticket = "print_ticket" in available_actions
    can_complete = "complete" in available_actions
    can_cancel = "cancel" in available_actions
    can_view_emr = "view_emr" in available_actions
    can_schedule_next = "schedule_next" in available_actions
    can_transfer_queue = "transfer_queue" in available_actions

    return {
        "id": record_id,
        "canonical_record_id": record_id,
        "record_kind": entry_type,
        "source_kind": source,
        "appointment_id": appointment_id_value,
        "visit_id": entry_visit_id,
        "number": queue_entry_number,
        "patient_id": patient_id,
        "patient_name": patient_name,
        "patient_birth_year": patient_birth_year,
        "phone": phone,
        "address": address,
        "services": services,
        "service_codes": service_codes,
        "service_details": service_details,
        "service_name": entry_wrapper.get("service_name"),
        "service_id": entry_wrapper.get("service_id"),
        "online_direction_code": entry_wrapper.get("online_direction_code"),
        "cost": total_cost,
        "payment_status": payment_status,
        "payment_type": payment_type,
        "blocks_group_payment": payment_status == PAYMENT_RECONCILIATION_REQUIRED,
        "can_mark_paid": can_mark_paid,
        "can_start_visit": can_start_visit,
        "can_print_ticket": can_print_ticket,
        "can_complete": can_complete,
        "can_cancel": can_cancel,
        "can_reschedule": "reschedule" in available_actions,
        "can_view_emr": can_view_emr,
        "can_schedule_next": can_schedule_next,
        "can_transfer_queue": can_transfer_queue,
        "available_actions": available_actions,
        "source": source,
        "status": canonical_status,
        "canonical_status": canonical_status,
        "queue_status": canonical_status,
        "queue_position": queue_entry_number,
        "created_at": _serialize_registrar_datetime(entry_wrapper.get("created_at")),
        "queue_time": _serialize_registrar_datetime(entry_queue_time),
        "updated_at": _serialize_registrar_datetime(entry_updated_at),
        "last_changed_at": _serialize_registrar_datetime(entry_updated_at),
        "display_time_kind": entry_display_time_kind,
        "timezone": "Asia/Tashkent",
        "called_at": None,
        "visit_time": visit_time,
        "discount_mode": discount_mode,
        "approval_status": entry_wrapper.get(
            "approval_status", getattr(entry_data, "approval_status", None)
        ),
        "latest_lab_report": latest_lab_report,
        "type": entry_type,
        "record_type": entry_type,
        "queue_entry_id": queue_entry_id or entry_wrapper.get("queue_entry_id"),
        **(
            {"queue_tag": entry_wrapper["queue_tag"]}
            if "queue_tag" in entry_wrapper
            else {}
        ),
        "queue_owner_kind": queue_owner_kind,
        "queue_owner_id": queue_owner_id,
        "daily_queue_id": daily_queue_id,
        # W2-PR2: канонический день записи (день очереди/визита, для которого
        # построен лист) — редактирование должно целился в этот день, а не в
        # «сегодня» на момент запроса (см. AppointmentWizardV2 targetDate).
        "record_date": record_date.isoformat() if record_date else None,
        "department_key": entry_department_key,
        "department": entry_department,
        "session_id": getattr(entry_data, "session_id", None),
    }


def _build_queue_payload(
    *,
    queue_data: dict,
    specialty: str,
    queue_number: int,
    entries: list,
) -> dict:
    """R-22 Phase 4: Build the final queue payload wrapper with stats."""
    # D-2: per-doctor specialists list, deterministic by id; the legacy
    # single-doctor fields stay for response compatibility.
    specialists = [
        queue_data.get("doctors", {})[doctor_id]
        for doctor_id in sorted(queue_data.get("doctors", {}).keys())
    ]
    return {
        "queue_id": queue_number,
        "specialist_id": queue_data["doctor_id"],
        # QD-2C (Codex round-17 P1): стабильная идентичность ресурса и
        # маршрутизирующие легаси-специалисты — фронтовый queue manager
        # подбирает очередь по ID выбранного врача; для чистой ресурсной
        # очереди (specialist_id NULL) сопоставление идёт по
        # routing_specialists, владение остаётся на оси ресурса
        "queue_resource_id": queue_data.get("queue_resource_id"),
        "routing_specialists": list(queue_data.get("routing_specialists", [])),
        "specialist_name": (
            (
                # QD-2C (Codex round-31 P2): у 0059-моста (оба владельца)
                # поверхностью владеет ОСЬ РЕСУРСА — реестровый
                # display_name вместо пустого full_name удержанного
                # синтета; приоритет до doctor-ветки
                queue_data.get("resource_display_name")
                or f"Специалист #{queue_data['doctor_id']}"
            )
            if queue_data.get("queue_resource_id") is not None
            else (
                queue_data["doctor"].user.full_name
                if queue_data.get("doctor") and queue_data["doctor"].user
                # QD-2C (Codex round-12 P2): resource-ось — display_name
                # реестра вместо «Специалист #None»
                else (
                    queue_data.get("resource_display_name")
                    or f"Специалист #{queue_data['doctor_id']}"
                )
            )
        ),
        "specialists": specialists,
        "specialty": specialty,
        "timezone": "Asia/Tashkent",
        "cabinet": (
            # QD-2C (Codex round-31 P2): кабинет ресурсной поверхности
            # — из оси ресурса (кабинет очереди/реестра), не из
            # удержанного синтета без кабинета
            queue_data.get("resource_cabinet") or "N/A"
            if queue_data.get("queue_resource_id") is not None
            else (
                queue_data["doctor"].cabinet
                if queue_data.get("doctor")
                else (queue_data.get("resource_cabinet") or "N/A")
            )
        ),
        "integrity_warnings": list(
            dict.fromkeys(queue_data.get("integrity_warnings", []))
        ),
        "has_integrity_warnings": bool(queue_data.get("integrity_warnings")),
        "opened_at": (
            entries[0].get("opened_at")
            if entries and len({row.get("daily_queue_id") for row in entries}) == 1
            else None
        ),
        "entries": entries,
        "stats": {
            "total": len(entries),
            "waiting": len([e for e in entries if e.get("status") == "waiting"]),
            "called": len([e for e in entries if e.get("status") == "called"]),
            "served": len([e for e in entries if e.get("status") == "served"]),
            "online_entries": len([e for e in entries if e.get("source") == "online"]),
        },
    }


# ===================== R-22 Phase 5: Queue entry lookup =====================


def _same_patient_queue_entry_for_visit_id(
    db: Session,
    visit_id: int | None,
    patient_id: int | None,
):
    """R-22 Phase 5: Find the OnlineQueueEntry linked to a visit by visit_id + patient_id.

    Returns None if either id is None or no entry is found.
    """
    from app.models.online_queue import OnlineQueueEntry

    if visit_id is None or patient_id is None:
        return None
    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    if cache is not None and cache.get("visit_queue_entries_ready"):
        return cache["visit_queue_entries"].get((visit_id, patient_id))
    return (
        db.query(OnlineQueueEntry)
        .filter(
            OnlineQueueEntry.visit_id == visit_id,
            OnlineQueueEntry.patient_id == patient_id,
        )
        .order_by(OnlineQueueEntry.id.asc())
        .first()
    )


def _same_patient_queue_entry_for_visit(db: Session, visit):
    """R-22 Phase 5: Convenience wrapper around _same_patient_queue_entry_for_visit_id."""
    return _same_patient_queue_entry_for_visit_id(
        db,
        visit.id,
        visit.patient_id,
    )


def _resolve_queue_entry_metadata(
    *,
    db: Session,
    entry_type: str,
    entry_data: Any,
    entry_wrapper: dict,
    record_id: int | None,
    patient_id: int | None,
    appointment_date: Any,
    doctor_id: int | None,
    idx: int,
) -> tuple[int | None, Any, Any]:
    """R-22 Phase 5: Resolve (queue_entry_number, queue_entry_time, queue_entry_updated_at).

    Lookup priority depends on entry_type:
    - online_queue: read directly from OnlineQueueEntry (or entry_wrapper for QR-visits)
    - visit: lookup via _same_patient_queue_entry_for_visit_id (exact visit_id+patient_id link)
    - appointment: unlinked queue entries matching (patient + day + doctor),
      attached ONLY when exactly one candidate exists (REG-FE-022, issue 3822)

    REG-FE-022 (issue 3822): the ordinal ``idx`` is NOT a ticket. Without a
    proven linked queue entry the number is ``None`` — the previous ``idx``
    fallback fabricated positive ticket numbers for unlinked rows, and a
    multi-candidate (patient, day, doctor) heuristic silently borrowed the
    latest entry. ``idx`` stays in the signature solely for pagination/
    test accounting (see test_lab_reporting_api.py) and is never serialized.
    """
    queue_entry_number: int | None = None
    queue_entry_time = None
    queue_entry_updated_at = None

    if not record_id:
        return queue_entry_number, queue_entry_time, queue_entry_updated_at

    try:
        if entry_type == "online_queue":
            # entry_data may be Visit (for QR-visits) or OnlineQueueEntry
            is_visit_object = hasattr(entry_data, "visit_date") and not hasattr(
                entry_data, "queue_id"
            )

            if is_visit_object:
                queue_entry_number = entry_wrapper.get("oqe_number") or None
                queue_entry_time = entry_wrapper.get("oqe_queue_time")
                queue_entry_updated_at = entry_wrapper.get("oqe_updated_at")
            else:
                queue_entry_number = (
                    entry_data.number
                    if hasattr(entry_data, "number") and entry_data.number is not None
                    else None
                )
                queue_entry_time = (
                    entry_data.queue_time
                    if hasattr(entry_data, "queue_time") and entry_data.queue_time
                    else None
                )
                queue_entry_updated_at = getattr(entry_data, "updated_at", None)
        elif entry_type == "visit":
            queue_entry_row = _same_patient_queue_entry_for_visit_id(
                db,
                record_id,
                patient_id,
            )
            if queue_entry_row:
                queue_entry_number = queue_entry_row.number
                queue_entry_time = queue_entry_row.queue_time
                queue_entry_updated_at = queue_entry_row.updated_at
        elif (
            entry_type == "appointment"
            and patient_id
            and appointment_date
            and doctor_id is not None
        ):
            cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
            if cache is not None and cache.get("appointment_queue_metadata_ready"):
                # REG-FE-022 (issue 3822): the cache stores a key ONLY when
                # exactly one unlinked candidate matches (patient, day,
                # doctor); an absent key means no unique proof — no ticket.
                #
                # REG-FE-062 (#3803 follow-up): the cache now ALSO requires
                # exactly one appointment per key — see the builder.
                queue_entry_row = cache["appointment_queue_metadata"].get(
                    (patient_id, appointment_date, doctor_id)
                )
            else:
                # REG-FE-022 (issue 3822): same uniqueness rule for the direct
                # query path — several matching unlinked entries cannot prove
                # which one owns this appointment, so none may be attached.
                #
                # REG-FE-062 (#3803 follow-up): a single unlinked entry may
                # attach only when exactly ONE non-hidden appointment shares
                # the (patient, day, doctor) key; with several appointments
                # the binding to a specific Appointment.id is unprovable, so
                # no ticket may be attached to any of them.
                candidate_rows = db.execute(
                    text(
                        """
                    SELECT qe.number, qe.queue_time, qe.updated_at
                    FROM queue_entries qe
                    JOIN daily_queues dq ON qe.queue_id = dq.id
                    WHERE qe.patient_id = :patient_id
                      AND qe.visit_id IS NULL
                      AND dq.day = :appointment_date
                      AND dq.specialist_id = :doctor_id
                    ORDER BY qe.created_at DESC
                    """
                    ),
                    {
                        "patient_id": patient_id,
                        "appointment_date": appointment_date,
                        "doctor_id": doctor_id,
                    },
                ).all()
                from sqlalchemy import func as sa_func

                from app.models.appointment import Appointment

                matching_appointments = (
                    db.query(Appointment)
                    .filter(
                        Appointment.patient_id == patient_id,
                        Appointment.appointment_date == appointment_date,
                        Appointment.doctor_id == doctor_id,
                        ~sa_func.lower(sa_func.coalesce(Appointment.status, "")).in_(
                            REGISTRAR_HIDDEN_QUEUE_STATUSES
                        ),
                    )
                    .count()
                )
                queue_entry_row = (
                    candidate_rows[0]
                    if len(candidate_rows) == 1 and matching_appointments == 1
                    else None
                )
            if queue_entry_row:
                queue_entry_number = queue_entry_row.number
                queue_entry_time = queue_entry_row.queue_time
                queue_entry_updated_at = queue_entry_row.updated_at
    except Exception as e:
        logger.debug("get_today_queues: Ошибка получения queue_time: %s", str(e))

    return queue_entry_number, queue_entry_time, queue_entry_updated_at


# ===================== R-22 Phase 6: Per-type entry processing =====================


_APPOINTMENT_STATUS_MAPPING = {
    "scheduled": "waiting",
    "pending": "waiting",
    "confirmed": "waiting",
    "paid": "waiting",
    "in_progress": "called",
    "in_visit": "called",
    "completed": "served",
    "cancelled": "no_show",
    "canceled": "no_show",
    "no_show": "no_show",
}


def _process_appointment_entry(
    *,
    db: Session,
    entry_data: Any,
    entry_wrapper: dict,
    today: date,
) -> dict | None:
    """R-22 Phase 6: Process an Appointment row into entry fields.

    Returns a dict with the populated fields, or None to signal "skip this entry"
    (caller should `continue` to the next iteration).
    """
    if entry_data is None:
        logger.warning("get_today_queues: appointment entry with None data, skipping")
        return None

    appointment = entry_data
    record_id = appointment.id
    patient_id = appointment.patient_id
    appointment_date = getattr(appointment, "appointment_date", today)
    doctor_id = getattr(appointment, "doctor_id", None)
    visit_time = (
        str(appointment.appointment_time)
        if hasattr(appointment, "appointment_time")
        else None
    )

    patient_name = "Неизвестный пациент"
    phone = "Не указан"
    patient_birth_year = None
    address = None

    patient = _cached_patient(db, appointment.patient_id)
    if patient:
        patient_name = patient.short_name()
        phone = patient.phone or "Не указан"
        if patient.birth_date:
            patient_birth_year = patient.birth_date.year
        address = patient.address
    else:
        logger.warning(
            "get_today_queues: Пациент не найден для Appointment ID=%d, patient_id=%s",
            appointment.id,
            appointment.patient_id,
        )
        patient_name = (
            f"Пациент ID={appointment.patient_id}"
            if appointment.patient_id
            else "Неизвестный пациент"
        )

    services: list = []
    service_codes: list = []
    if hasattr(appointment, "services") and appointment.services:
        if isinstance(appointment.services, list):
            services = appointment.services
            for service in services:
                if isinstance(service, str):
                    if len(service) <= 10 or "-" in service or service.isalnum():
                        service_codes.append(service)

    total_cost = 0.0
    if hasattr(appointment, "payment_amount") and appointment.payment_amount:
        total_cost = float(appointment.payment_amount)

    entry_status = _APPOINTMENT_STATUS_MAPPING.get(appointment.status, "waiting")
    discount_mode = _normalize_registration_discount_mode(
        getattr(appointment, "visit_type", None)
    )
    source = "desk"  # Appointment обычно создается регистратором

    try:
        entry_wrapper["visit_id"] = CanonicalVisitService(db).resolve_canonical_visit(
            appointment.id,
            create_if_missing=False,
        )
    except CanonicalVisitResolutionError as exc:
        if exc.status_code != 404:
            logger.warning(
                "get_today_queues: failed to resolve canonical visit for appointment_id=%s: %s",
                appointment.id,
                exc.detail,
            )
        entry_wrapper["visit_id"] = None

    return {
        "record_id": record_id,
        "patient_id": patient_id,
        "appointment_date": appointment_date,
        "doctor_id": doctor_id,
        "visit_time": visit_time,
        "patient_name": patient_name,
        "phone": phone,
        "patient_birth_year": patient_birth_year,
        "address": address,
        "services": services,
        "service_codes": service_codes,
        "total_cost": total_cost,
        "entry_status": entry_status,
        "discount_mode": discount_mode,
        "source": source,
    }


def _linked_all_free_visit_for_ticket(
    db: Session, entry: OnlineQueueEntry
) -> Visit | None:
    """Read the canonical decision only for the exact ticket subject."""
    if entry.visit_id is None or entry.encounter_id is None:
        return None
    cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
    visit = (
        cache["visits_by_id"].get(entry.visit_id)
        if cache is not None
        else db.get(Visit, entry.visit_id)
    )
    if (
        visit is None
        or visit.patient_id != entry.patient_id
        or visit.encounter_id != entry.encounter_id
        or visit.discount_mode != "all_free"
    ):
        return None
    return visit


def _process_online_queue_entry(
    *,
    db: Session,
    entry_data: Any,
    entry_wrapper: dict,
    specialty: str,
) -> dict | None:
    """R-22 Phase 7: Process an OnlineQueueEntry (or QR-Visit) into entry fields.

    Returns a dict with the populated fields, or None to signal "skip this entry"
    (caller should `continue` to the next iteration).
    Mutates `entry_wrapper` in place: sets queue_entry_id, visit_id, oqe_*, service_name, service_id, service_code.
    """
    if entry_data is None:
        logger.warning("get_today_queues: online_queue entry with None data, skipping")
        return None

    # entry_data может быть OnlineQueueEntry или Visit (для QR-визитов)
    is_visit_object = hasattr(entry_data, "visit_date") and not hasattr(
        entry_data, "queue_id"
    )

    services: list = []
    service_codes: list = []
    service_details: list = []
    all_free_visit = None

    if is_visit_object:
        # entry_data это Visit с source='online'
        visit = entry_data
        if visit.discount_mode == "all_free":
            all_free_visit = visit
        queue_entry_for_visit = _same_patient_queue_entry_for_visit(db, visit)
        if queue_entry_for_visit:
            record_id = queue_entry_for_visit.id
            entry_wrapper["oqe_number"] = queue_entry_for_visit.number
            entry_wrapper["oqe_total_amount"] = queue_entry_for_visit.total_amount or 0
            entry_wrapper["oqe_queue_time"] = queue_entry_for_visit.queue_time
            entry_wrapper["oqe_updated_at"] = queue_entry_for_visit.updated_at
        else:
            record_id = visit.id
        entry_wrapper["visit_id"] = visit.id
        entry_wrapper["queue_entry_id"] = (
            queue_entry_for_visit.id if queue_entry_for_visit else None
        )
        patient_id = visit.patient_id
        entry_status = (
            queue_entry_for_visit.status
            if queue_entry_for_visit
            else visit.status or "scheduled"
        )
        source = visit.source or "online"
        discount_mode = visit.discount_mode or "none"
        visit_time = (
            str(visit.visit_time)
            if hasattr(visit, "visit_time") and visit.visit_time
            else None
        )

        patient = _cached_patient(db, visit.patient_id)
        if patient:
            patient_name = patient.short_name()
            phone = patient.phone or "Не указан"
            patient_birth_year = patient.birth_date.year if patient.birth_date else None
            address = patient.address
        else:
            patient_name = "Неизвестный пациент"
            phone = "Не указан"
            patient_birth_year = None
            address = None

        # Услуги из VisitService
        visit_services = _cached_visit_services(db, visit.id)
        for vs in visit_services:
            svc = _cached_service_by_id(db, vs.service_id)
            if svc:
                service_codes.append(svc.service_code or svc.code or "")
                services.append(
                    {
                        "service_id": svc.id,
                        "name": svc.name,
                        "code": svc.service_code or svc.code,
                        "price": float(vs.price) if vs.price else 0,
                        "quantity": vs.qty or 1,
                    }
                )
    else:
        # entry_data это OnlineQueueEntry (обычный случай)
        online_entry = entry_data
        record_id = online_entry.id
        entry_wrapper["queue_entry_id"] = online_entry.id
        patient_id = online_entry.patient_id
        patient_name = online_entry.patient_name or "Неизвестный пациент"
        phone = online_entry.phone or "Не указан"
        # Desk/QR entries can carry only an intake snapshot. An exact linked
        # patient's exact date takes precedence. A documented intake year
        # remains displayable when the linked card has no full birth date.
        # Never resolve a different card by name or phone.
        patient = _cached_patient(db, patient_id) if patient_id is not None else None
        patient_birth_year = (
            patient.birth_date.year
            if patient and patient.birth_date
            else online_entry.birth_year
        )
        address = patient.address if patient is not None else online_entry.address
        entry_status = online_entry.status
        source = online_entry.source or "online"
        discount_mode = online_entry.discount_mode or "none"
        all_free_visit = _linked_all_free_visit_for_ticket(db, online_entry)
        visit_time = None

        # Услуги из online_entry.services (list или JSON string)
        if hasattr(online_entry, "services") and online_entry.services:
            if isinstance(online_entry.services, list):
                services = online_entry.services
                for service in services:
                    if isinstance(service, dict):
                        if service.get("code"):
                            service_codes.append(service["code"])
                        elif service.get("service_code"):
                            service_codes.append(service["service_code"])
                    elif isinstance(service, str):
                        service_codes.append(service)
            elif isinstance(online_entry.services, str):
                import json

                try:
                    services = json.loads(online_entry.services)
                    if isinstance(services, list):
                        for service in services:
                            if isinstance(service, dict) and service.get("code"):
                                service_codes.append(service["code"])
                except Exception:
                    pass

    # service_name: приоритет — имя из первой услуги, затем SSOT lookup по specialty
    service_name = None
    if services and len(services) > 0:
        first = services[0]
        if isinstance(first, dict):
            service_name = first.get("name") or first.get("service_name")
        elif isinstance(first, str):
            service_name = first

    if not service_name:
        default_service = _cached_default_service_by_specialty(db, specialty)
        if default_service:
            service_name = default_service["name"]
            entry_wrapper["service_id"] = default_service["id"]
            entry_wrapper["service_code"] = default_service["service_code"]

    entry_wrapper["service_name"] = service_name

    # service_codes из entry_data.service_codes (дополнительно)
    if hasattr(entry_data, "service_codes") and entry_data.service_codes:
        if isinstance(entry_data.service_codes, list):
            service_codes.extend(entry_data.service_codes)
        elif isinstance(entry_data.service_codes, str):
            import json

            try:
                parsed = json.loads(entry_data.service_codes)
                if isinstance(parsed, list):
                    service_codes.extend(parsed)
            except Exception:
                pass

    total_cost = (
        entry_wrapper.get("oqe_total_amount")
        or getattr(entry_data, "total_amount", 0)
        or 0
    )
    if all_free_visit is not None:
        discount_mode = all_free_visit.discount_mode
        entry_wrapper["approval_status"] = all_free_visit.approval_status
        entry_wrapper["awaits_all_free_decision"] = awaits_all_free_decision(
            all_free_visit
        )
        lines = {
            line.service_id: line
            for line in _cached_visit_services(db, all_free_visit.id)
        }
        assigned_service_ids = set(lines) if is_visit_object else set()
        priced_services = []
        for service in services:
            if isinstance(service, dict) and not service.get("cancelled"):
                line = lines.get(service.get("service_id") or service.get("id"))
                if line is not None:
                    assigned_service_ids.add(line.service_id)
                    service = {
                        **service,
                        "quantity": line.qty,
                        "price": float(line.price or 0),
                    }
            priced_services.append(service)
        services = priced_services
        assigned_lines = (lines[service_id] for service_id in assigned_service_ids)
        total_cost = float(
            sum(
                (
                    line.price * line.qty
                    for line in assigned_lines
                    if line.price is not None
                ),
                Decimal("0.00"),
            )
        )
    elif total_cost == 0:
        linked_visit_id = getattr(entry_data, "visit_id", None) or entry_wrapper.get(
            "visit_id"
        )
        if linked_visit_id:
            try:
                cache = db.info.get(_REGISTRAR_QUEUE_CACHE_KEY)
                if cache is not None and linked_visit_id in cache["visit_services"]:
                    visit_services = cache["visit_services"][linked_visit_id]
                    service_total = sum(
                        (vs.price * (vs.qty or 1))
                        for vs in visit_services
                        if vs.price is not None
                    )
                    if service_total:
                        total_cost = float(service_total)
                else:
                    cost_row = db.execute(
                        text(
                            "SELECT SUM(price * qty) as total FROM visit_services WHERE visit_id = :vid"
                        ),
                        {"vid": linked_visit_id},
                    ).first()
                    if cost_row and cost_row.total:
                        total_cost = float(cost_row.total)
            except Exception:
                pass  # Fallback на 0

    # service_details из entry_data.services
    parsed_services = (
        services
        if all_free_visit is not None
        else getattr(entry_data, "services", None)
    )
    if parsed_services:
        if isinstance(parsed_services, str):
            import json

            try:
                parsed_services = json.loads(parsed_services)
            except Exception:
                parsed_services = []

        if isinstance(parsed_services, list):
            for svc in parsed_services:
                if isinstance(svc, dict):
                    service_details.append(
                        {
                            "id": svc.get("id") or svc.get("service_id"),
                            "code": svc.get("code") or svc.get("service_code"),
                            "name": svc.get("name") or svc.get("service_name"),
                            "price": (
                                float(svc.get("price", 0)) if svc.get("price") else 0
                            ),
                            # W2-PR1: исходное количество позиции из payload записи
                            "quantity": svc.get("quantity") or svc.get("qty") or 1,
                        }
                    )
                elif isinstance(svc, str):
                    service_details.append(
                        {
                            "id": None,
                            "code": None,
                            "name": svc,
                            "price": 0,
                            "quantity": 1,
                        }
                    )
        # Codex R12 PR 3118 (P1): слои LIFO одной услуги показываются как
        # ОДНА строка read-модели (мастер edit-режима строит корзину из
        # service_details: дубли услуги сломали бы целевое состояние).
        service_details = _merge_service_detail_layers(service_details)

    # Online intake can carry a direction without an assigned or billed service.
    # Keep this hint out of the lists used to edit or bill the visit.
    if (
        not is_visit_object
        and getattr(entry_data, "source", None) == "online"
        and not services
        and not service_codes
        and not service_details
        and (
            not entry_data.visit_id
            or not _cached_visit_services(db, entry_data.visit_id)
        )
    ):
        entry_wrapper["online_direction_code"] = _cached_online_direction_code(
            db, specialty
        )

    return {
        "record_id": record_id,
        "patient_id": patient_id,
        "patient_name": patient_name,
        "phone": phone,
        "patient_birth_year": patient_birth_year,
        "address": address,
        "entry_status": entry_status,
        "source": source,
        "discount_mode": discount_mode,
        "visit_time": visit_time,
        "services": services,
        "service_codes": service_codes,
        "service_details": service_details,
        "total_cost": total_cost,
    }


def _merge_service_detail_layers(details: list) -> list:
    """Codex R12 PR 3118 (P1): слои LIFO одной услуги — ОДНА строка read-модели.

    Рост количества при изменённом каталоге добавляет слой payload/VisitService
    (см. RegistrarEditDeltaService LIFO): строки одной услуги сливаются по
    id/коду/имени — quantity = Σ слоёв, price = средневзвешенная цена единицы
    (ТОЛЬКО отображение; ценовой авторитет для записи — квота). Порядок — по
    первому появлению услуги. Без слияния мастер edit-режима строил бы из
    service_details две корзинные позиции одной услуги и целевое состояние
    редактирования считалось бы по каждой строке отдельно."""
    merged: list = []
    index_by_key: dict = {}
    for detail in details:
        if not isinstance(detail, dict):
            merged.append(detail)
            continue
        key_id = detail.get("id") or detail.get("service_id")
        key_code = detail.get("code") or detail.get("service_code")
        key_name = detail.get("name") or detail.get("service_name")
        if key_id not in (None, ""):
            key = f"id:{key_id}"
        elif key_code:
            key = f"code:{str(key_code).upper()}"
        elif key_name:
            key = f"name:{str(key_name).lower()}"
        else:
            key = None
        if key is None or key not in index_by_key:
            if key is not None:
                index_by_key[key] = len(merged)
            merged.append(detail)
            continue
        existing = merged[index_by_key[key]]
        existing_qty = int(existing.get("quantity") or existing.get("qty") or 1)
        incoming_qty = int(detail.get("quantity") or detail.get("qty") or 1)
        total_qty = existing_qty + incoming_qty
        existing_price = float(existing.get("price") or 0)
        incoming_price = float(detail.get("price") or 0)
        weighted = (
            (existing_price * existing_qty + incoming_price * incoming_qty) / total_qty
            if total_qty > 0
            else existing_price
        )
        existing["quantity"] = total_qty
        existing["qty"] = total_qty
        existing["price"] = round(weighted, 2)
    return merged


_VISIT_STATUS_MAPPING = {
    "confirmed": "waiting",
    "pending_confirmation": "waiting",
    "in_progress": "called",
    "completed": "served",
    "cancelled": "no_show",
    "canceled": "no_show",
    "no_show": "no_show",
}


def _process_visit_entry(
    *,
    db: Session,
    entry_data: Any,
    entry_wrapper: dict,
    specialty: str,
) -> dict | None:
    """R-22 Phase 8: Process a Visit row into entry fields.

    Returns a dict with the populated fields, or None to signal "skip this entry"
    (caller should `continue` to the next iteration). Skipping happens when:
    - entry_data is None
    - ecg_only flag set but no ECG services found
    - non-ECG filter and visit has only ECG services
    """
    if entry_data is None:
        logger.warning("get_today_queues: visit entry with None data, skipping")
        return None

    from app.services.service_mapping import get_service_code

    visit = entry_data
    record_id = visit.id
    patient_id = visit.patient_id
    visit_time = visit.visit_time
    discount_mode = visit.discount_mode

    patient_name = "Неизвестный пациент"
    phone = "Не указан"
    patient_birth_year = None
    address = None

    patient = _cached_patient(db, visit.patient_id)
    if patient:
        patient_name = patient.short_name()
        phone = patient.phone or "Не указан"
        if patient.birth_date:
            patient_birth_year = patient.birth_date.year
        address = patient.address
    else:
        logger.warning(
            "get_today_queues: Пациент не найден для Visit ID=%d, patient_id=%s",
            visit.id,
            visit.patient_id,
        )
        patient_name = (
            f"Пациент ID={visit.patient_id}"
            if visit.patient_id
            else "Неизвестный пациент"
        )

    all_visit_services = _cached_visit_services(db, visit.id)

    ecg_only_flag = entry_wrapper.get("ecg_only", False)

    visit_services = []
    if ecg_only_flag:
        # Показываем только ЭКГ услуги (для очереди echokg)
        for vs in all_visit_services:
            if hasattr(vs, "service_id") and vs.service_id:
                service = _cached_service_by_id(db, vs.service_id)
                if service and service.queue_tag == "ecg":
                    visit_services.append(vs)
        if not visit_services:
            logger.warning(
                "get_today_queues: Флаг ecg_only=True, но ЭКГ услуг не найдено для Visit %d",
                visit.id,
            )
            return None
    else:
        # Исключаем ЭКГ услуги (для очереди cardiology)
        for vs in all_visit_services:
            if hasattr(vs, "service_id") and vs.service_id:
                service = _cached_service_by_id(db, vs.service_id)
                if service and service.queue_tag != "ecg":
                    visit_services.append(vs)
        if not visit_services:
            logger.debug(
                "get_today_queues: Пропущен Visit %d для specialty=%s: содержит только ЭКГ услуги",
                visit.id,
                specialty,
            )
            return None

    # Fallback на все услуги если фильтр пустой
    if not visit_services:
        visit_services = all_visit_services

    services: list = []
    service_codes: list = []
    service_details: list = []
    total_cost = 0.0

    for vs in visit_services:
        service_code_to_use = None
        svc = None
        if hasattr(vs, "service_id") and vs.service_id:
            svc = _cached_service_by_id(db, vs.service_id)
            if svc:
                service_code_to_use = get_service_code(
                    {
                        "service_code": getattr(svc, "service_code", None),
                    }
                )

        if service_code_to_use:
            services.append(service_code_to_use)
            service_codes.append(service_code_to_use)
        elif vs.name:
            services.append(vs.name)

        if svc:
            service_details.append(
                {
                    "id": svc.id,
                    "code": service_code_to_use or svc.code,
                    "name": svc.name,
                    "price": float(svc.price) if svc.price else 0,
                    # W2-PR1: исходное количество позиции — без него мастер в
                    # edit-режиме считает исходное количество равным 1 и не может
                    # ни показать, ни детектировать изменение количества.
                    "quantity": vs.qty or 1,
                }
            )

        if vs.price:
            total_cost += float(vs.price) * (vs.qty or 1)

    # Codex R12 PR 3118 (P1): слои LIFO одной услуги — одна строка read-модели.
    service_details = _merge_service_detail_layers(service_details)

    source = getattr(visit, "source", None) or "desk"
    entry_status = _VISIT_STATUS_MAPPING.get(visit.status, "waiting")
    discount_mode = _normalize_registration_discount_mode(
        getattr(visit, "discount_mode", None)
    )
    visit_department = getattr(visit, "department", None)

    return {
        "record_id": record_id,
        "patient_id": patient_id,
        "visit_time": visit_time,
        "patient_name": patient_name,
        "phone": phone,
        "patient_birth_year": patient_birth_year,
        "address": address,
        "services": services,
        "service_codes": service_codes,
        "service_details": service_details,
        "total_cost": total_cost,
        "entry_status": entry_status,
        "discount_mode": discount_mode,
        "source": source,
        "visit_department": visit_department,
    }


# ===================== ТЕКУЩИЕ ОЧЕРЕДИ =====================

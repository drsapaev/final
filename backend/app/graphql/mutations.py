"""
GraphQL мутации для API клиники

GQL-AUDIT-28 follow-up:
- P0-1: сессия берётся как ``with get_db_session() as db:`` (ранее
  ``db = get_db_session()`` без ``with`` ломал все мутации в рантайме,
  а try/except превращал AttributeError в тихий INTERNAL_ERROR).
- Логика выровнена с реальными моделями и CRUD-SSOT (soft delete,
  create_appointment, create_visit, get_or_create_daily_queue).
"""

import logging
from datetime import UTC, date, datetime
from decimal import Context, Decimal, localcontext
from zoneinfo import ZoneInfo

import strawberry
from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func
from strawberry import UNSET

from app.core.audit import extract_model_changes, log_critical_change
from app.core.i18n import t
from app.core.pii_masker import mask_pii

# NOTE: ``from app.crud import patient/appointment`` возвращает ИНСТАНСЫ
# CRUD-классов (star-import в app/crud/__init__.py), поэтому module-level
# SSOT-функции импортируем напрямую из модулей crud.
from app.crud.appointment import (
    appointment as appointment_crud,  # instance: update_status / cancel_appointment
)
from app.crud.appointment import (
    create_appointment as crud_create_appointment,
)
from app.crud.clinic import get_queue_settings
from app.crud.daily_queue_creation_policy import (
    ONLINE_ISSUANCES_V1_POLICY_VERSION,
    daily_queue_creation_snapshot,
    evaluate_online_admission_window,
    online_admission_window,
)
from app.crud.patient import soft_delete_patient
from app.crud.queue_resource_routing import (
    lock_daily_queue_creation,
    resource_start_number,
    tag_routes_to_resource,
)

# Backward-compatible monkeypatch seam for the registry deactivation regression.
from app.crud.queue_resource_routing import (
    resolve_tag_resource as _resolve_tag_resource,  # noqa: F401
)
from app.crud.queue_resource_routing import (
    resolve_tag_resource_locked as _resolve_tag_resource_locked,
)
from app.crud.visit import create_visit
from app.schemas.patient import PatientCreate, PatientUpdate
from app.services.appointment_eligibility import (
    ensure_doctor_eligible_for_appointment,
)
from app.services.appointment_slot_guard import lock_doctor_for_slot_reservation
from app.services.display_websocket import get_display_manager
from app.services.patient_service import PatientService
from app.services.qr_queue import QRQueueService
from app.services.queue_claim_service import (
    QueueClaimConflictError,
    lock_and_resolve_active_tag_claim,
)
from app.services.queue_position_notifications import notify_patient_called_sync
from app.services.queue_service import queue_service
from app.services.services_api_service import (
    ServicePriceRevisionError,
    ServicesApiService,
)
from app.services.visit_lifecycle_service import VisitLifecycleService

logger = logging.getLogger(__name__)
from app.graphql.resolvers import (
    _audit_patient_access,
    appointment_to_type,
    get_db_session,
    offloop,
    patient_to_type,
    queue_entry_to_type,
    service_to_type,
    visit_to_type,
)
from app.graphql.types import (
    AppointmentInput,
    AppointmentMutationResponse,
    MutationResponse,
    PatientInput,
    PatientMutationResponse,
    PatientUpdateInput,
    QueueEntryInput,
    QueueMutationResponse,
    ServiceInput,
    ServiceMutationResponse,
    VisitInput,
    VisitMutationResponse,
)
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.enums import AppointmentStatus
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.service import Service
from app.models.visit import Visit


def _create_standard_visit(
    info, input: VisitInput, discount_mode: str
) -> VisitMutationResponse:
    """Create a normal or repeat visit from locked server-owned prices."""
    from sqlalchemy.exc import DBAPIError

    from app.api.deps import require_active_roles, require_roles
    from app.core.config import settings
    from app.crud.clinic import clinic_today
    from app.db.trusted_schema import TrustedSchemaUnavailable, pin_application_schema
    from app.models.user import User
    from app.services.doctor_repeat_discount import (
        RepeatPolicyError,
        prepare_repeat_discount,
    )
    from app.services.encounter_creation import create_standalone_encounter
    from app.services.money_input import MAX_MONEY, MoneyInputError, parse_money
    from app.services.patient_access_audit import _build_patient_access_entry
    from app.services.patient_subject_lock import (
        PatientSubjectLockError,
        lock_patient_subject,
    )
    from app.services.profile_contact_security import (
        ProfileBearerInvalid,
        capture_profile_bearer,
        check_bearer_expiry,
        check_profile_bearer,
    )
    from app.services.service_mapping import get_service_code

    actor_context = getattr(info.context, "user", None) if info.context else None
    request = getattr(info.context, "request", None) if info.context else None
    if actor_context is None or request is None:
        return VisitMutationResponse(
            success=False, message=t("error.unauthorized"), errors=["UNAUTHENTICATED"]
        )

    try:
        bearer = capture_profile_bearer(request, actor_context)
        if bearer.patient_id is not None:
            raise ProfileBearerInvalid("Bearer session unavailable")
        with get_db_session() as db:
            pin_application_schema(
                db,
                schema=settings.TRUSTED_DB_SCHEMA,
                expected_owner=settings.TRUSTED_DB_SCHEMA_OWNER,
                expected_runtime_role=settings.TRUSTED_DB_RUNTIME_ROLE,
                trusted_owner_members=settings.TRUSTED_DB_OWNER_MEMBERS,
                expected_auth_owner=settings.TRUSTED_AUTH_TABLE_OWNER,
                trusted_auth_owner_members=settings.TRUSTED_AUTH_OWNER_MEMBERS,
                trusted_auth_read_roles=settings.TRUSTED_AUTH_READ_ROLES,
                trusted_auth_write_roles=settings.TRUSTED_AUTH_WRITE_ROLES,
                expected_users_owner=settings.TRUSTED_AUTH_USERS_OWNER,
                trusted_users_owner_members=settings.TRUSTED_AUTH_USERS_OWNER_MEMBERS,
                trusted_users_write_roles=settings.TRUSTED_AUTH_USERS_WRITE_ROLES,
            )
            # Probe only to determine which User rows to lock. Recheck the
            # Doctor after both actor and owner are locked in stable order.
            doctor_user_id = (
                db.query(Doctor.user_id).filter(Doctor.id == input.doctor_id).scalar()
                if input.doctor_id
                else None
            )
            user_ids = {bearer.user_id}
            if doctor_user_id is not None:
                user_ids.add(doctor_user_id)
            users = (
                db.query(User)
                .filter(User.id.in_(user_ids))
                .order_by(User.id)
                .with_for_update(nowait=True)
                .populate_existing()
                .all()
            )
            users_by_id = {user.id: user for user in users}
            actor, owner = (
                users_by_id.get(bearer.user_id),
                users_by_id.get(doctor_user_id),
            )
            if actor is None:
                raise ProfileBearerInvalid("Bearer session unavailable")
            check_profile_bearer(db, actor, bearer)
            gated = require_roles("Admin")(current_user=actor, db=db)
            require_active_roles("Admin")(current_user=actor, db=db, _role_gated=gated)
            doctor = None
            if input.doctor_id:
                doctor = (
                    db.query(Doctor)
                    .filter(Doctor.id == input.doctor_id)
                    .with_for_update(nowait=True)
                    .populate_existing()
                    .first()
                )
                if (
                    doctor is None
                    or not doctor.active
                    or doctor.user_id != doctor_user_id
                    or owner is None
                    or not owner.is_active
                ):
                    return VisitMutationResponse(
                        success=False,
                        message=t("doctor.not_found"),
                        errors=["DOCTOR_NOT_FOUND"],
                    )
            elif discount_mode == "repeat":
                raise RepeatPolicyError("Повторный визит требует назначенного врача")
            if not lock_patient_subject(db, input.patient_id):
                return VisitMutationResponse(
                    success=False,
                    message=t("patient.not_found"),
                    errors=["PATIENT_NOT_FOUND"],
                )

            today = clinic_today(db)
            visit_date = input.visit_date or today
            snapshot = (
                prepare_repeat_discount(
                    db,
                    patient_id=input.patient_id,
                    doctor_id=doctor.id,
                    doctor_user_id=doctor_user_id,
                    target_date=visit_date,
                    clinic_today=today,
                )
                if discount_mode == "repeat"
                else None
            )
            ids = input.service_ids or []
            if (
                (discount_mode == "repeat" and not ids)
                or any(type(item) is not int or item <= 0 for item in ids)
                or len(set(ids)) != len(ids)
            ):
                raise RepeatPolicyError("Услуги повторного визита недоступны")
            services = (
                (
                    db.query(Service)
                    .filter(Service.id.in_(ids))
                    .order_by(Service.id)
                    .with_for_update(nowait=True)
                    .populate_existing()
                    .all()
                )
                if ids
                else []
            )
            by_id = {service.id: service for service in services if service.active}
            if len(by_id) != len(ids):
                return VisitMutationResponse(
                    success=False,
                    message="Одна или несколько услуг не найдены",
                    errors=["SERVICES_NOT_FOUND"],
                )
            if snapshot is not None:
                snapshot.require_eligible(db, by_id, ids)
            total = Decimal("0.00")
            services_data = []
            currencies = {}
            for service_id in ids:
                service = by_id[service_id]
                currency = service.currency
                if (
                    not isinstance(currency, str)
                    or len(currency) != 3
                    or not currency.isascii()
                    or not currency.isalpha()
                    or not currency.isupper()
                ):
                    raise MoneyInputError("Валюта услуги недоступна")
                currencies[service_id] = currency
                base_price = parse_money(service.price)
                amount = (
                    snapshot.price(base_price, bool(service.is_consultation))
                    if snapshot
                    else base_price
                )
                # The surrounding worker's Decimal settings must not round
                # or trap a valid catalog sum before the database bound check.
                with localcontext(Context(prec=40)):
                    total += amount
                if total > MAX_MONEY:
                    raise MoneyInputError("Некорректная денежная сумма")
                services_data.append(
                    {
                        "service_id": service.id,
                        "code": service.service_code
                        or get_service_code(service.id, db),
                        "name": service.name,
                        "qty": 1,
                        "price": amount,
                    }
                )
            if len(set(currencies.values())) > 1:
                raise MoneyInputError("Валюты услуг не совпадают")
            encounter = create_standalone_encounter(db, patient_id=input.patient_id)
            visit = create_visit(
                db=db,
                patient_id=input.patient_id,
                doctor_id=doctor.id if doctor else None,
                visit_date=visit_date,
                visit_time=input.visit_time,
                discount_mode=discount_mode,
                notes=input.notes,
                services=services_data,
                status="pending_confirmation",
                approval_status="approved",
                auto_status=False,
                notify=False,
                log=True,
                commit=False,
                encounter_id=encounter.id,
                trusted_currency_by_service=currencies,
            )
            db.flush()
            projected = visit_to_type(visit)
            # Non-blocking audit is isolated by a savepoint; it must not
            # commit the clinical transaction or trigger post-commit reads.
            try:
                with db.begin_nested():
                    entry = _build_patient_access_entry(
                        db,
                        actor_user=actor,
                        subject_patient_id=input.patient_id,
                        resource_type="visit",
                        action="view",
                        request=request,
                    )
                    if entry is not None:
                        db.add(entry)
                    _, new_data = extract_model_changes(None, visit)
                    log_critical_change(
                        db=db,
                        user_id=actor.id,
                        action="CREATE",
                        table_name="visits",
                        row_id=visit.id,
                        old_data=None,
                        new_data=mask_pii(new_data),
                        request=request,
                        description="Создание визита (GraphQL createVisit)",
                    )
                    db.flush()
            except Exception as exc:  # audit remains non-blocking
                logger.warning(
                    "GraphQL repeat visit audit unavailable (%s)", type(exc).__name__
                )
            check_bearer_expiry(bearer)
            db.commit()
            return VisitMutationResponse(
                success=True, message="Визит успешно создан", visit=projected
            )
    except RepeatPolicyError as exc:
        return VisitMutationResponse(
            success=False,
            message=str(exc),
            errors=[
                (
                    "REPEAT_VISIT_NOT_ELIGIBLE"
                    if discount_mode == "repeat"
                    else "SERVICES_NOT_FOUND"
                )
            ],
        )
    except (ProfileBearerInvalid, HTTPException):
        return VisitMutationResponse(
            success=False, message=t("error.unauthorized"), errors=["UNAUTHENTICATED"]
        )
    except PatientSubjectLockError as exc:
        code = "RETRYABLE_CONFLICT" if exc.status_code == 409 else "SERVICE_UNAVAILABLE"
        return VisitMutationResponse(
            success=False, message="Сервис записи временно недоступен", errors=[code]
        )
    except (TrustedSchemaUnavailable, MoneyInputError):
        return VisitMutationResponse(
            success=False,
            message="Сервис записи временно недоступен",
            errors=["SERVICE_UNAVAILABLE"],
        )
    except DBAPIError as exc:
        code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)
        sqlite_code = getattr(exc.orig, "sqlite_errorcode", None)
        if code in {"55P03", "40P01"} or (
            sqlite_code is not None and sqlite_code & 0xFF in {5, 6}
        ):
            return VisitMutationResponse(
                success=False, message="Повторите запрос", errors=["RETRYABLE_CONFLICT"]
            )
        logger.error(
            "GraphQL repeat visit database error (%s)", type(exc.orig).__name__
        )
        return VisitMutationResponse(
            success=False, message=t("error.internal"), errors=["INTERNAL_ERROR"]
        )
    except Exception as exc:
        logger.error("GraphQL repeat visit unavailable (%s)", type(exc).__name__)
        return VisitMutationResponse(
            success=False, message=t("error.internal"), errors=["INTERNAL_ERROR"]
        )


@strawberry.type
class Mutation:
    """GraphQL Mutations"""

    # ===================== PATIENT MUTATIONS =====================

    @strawberry.mutation
    async def create_patient(
        self, info: strawberry.Info, input: PatientInput
    ) -> PatientMutationResponse:
        """Создать нового пациента (SSOT: PatientService.create_patient).

        Codex P2 (round-11): сервис вызывает asyncio.run для канонической
        нотификации — синхронный резолвер исполняется в активном event loop,
        asyncio.run падал с RuntimeError и нотификация молча пропускалась.
        DB-часть в worker-треде (нет активного loop) — нотификация
        доставляется, как в REST-пути.
        """
        return await run_in_threadpool(Mutation._create_patient_impl, info, input)

    @staticmethod
    def _create_patient_impl(
        info: strawberry.Info, input: PatientInput
    ) -> PatientMutationResponse:
        actor = getattr(info.context, "user", None) if info.context else None
        if not actor:
            return PatientMutationResponse(
                success=False,
                message=t("error.unauthorized"),
                errors=["UNAUTHENTICATED"],
            )
        try:
            with get_db_session() as db:
                # SSOT: валидация/санитизация, дубликаты телефона и документа,
                # аудит критичных изменений, уведомление о регистрации —
                # всё в каноническом сервисе (AGENTS.md L155-158).
                patient_in = PatientCreate(
                    last_name=input.last_name,
                    first_name=input.first_name,
                    middle_name=input.middle_name,
                    phone=input.phone,
                    email=input.email,
                    birth_date=input.birth_date,
                    sex=input.sex,
                    address=input.address,
                    doc_type=input.doc_type,
                    doc_number=input.doc_number,
                )
                patient = PatientService(db).create_patient(
                    request=getattr(info.context, "request", None),
                    patient_in=patient_in,
                    current_user=actor,
                )

                # M4-P0-1: ответ мутации отдаёт PHI пациента — пишем read-trail
                _audit_patient_access(info, db, [patient.id], "patient")

                return PatientMutationResponse(
                    success=True,
                    message="Пациент успешно создан",
                    patient=patient_to_type(patient),
                )

        except HTTPException as exc:
            detail = str(exc.detail)
            if "номером телефона" in detail:
                return PatientMutationResponse(
                    success=False, message=detail, errors=["PHONE_EXISTS"]
                )
            if "документа" in detail:
                return PatientMutationResponse(
                    success=False, message=detail, errors=["DOC_NUMBER_EXISTS"]
                )
            return PatientMutationResponse(
                success=False, message=detail, errors=["VALIDATION_ERROR"]
            )
        except Exception:
            return PatientMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    @strawberry.mutation
    @offloop
    def update_patient(
        self, info: strawberry.Info, id: int, input: PatientUpdateInput
    ) -> PatientMutationResponse:
        """Обновить пациента (SSOT: PatientService.update_patient)."""
        actor = getattr(info.context, "user", None) if info.context else None
        if not actor:
            return PatientMutationResponse(
                success=False,
                message=t("error.unauthorized"),
                errors=["UNAUTHENTICATED"],
            )
        try:
            with get_db_session() as db:
                # Codex P1: в PatientUpdateInput попадают ТОЛЬКО реально
                # переданные поля (опущенные = UNSET). Раньше все поля
                # уходили в PatientUpdate как None, и CRUDBase.update
                # (model_dump(exclude_unset=True)) затирал ими телефон,
                # email, документ и т.д. при частичном обновлении.
                update_fields = {}
                for field_name in (
                    "last_name",
                    "first_name",
                    "middle_name",
                    "phone",
                    "email",
                    "birth_date",
                    "sex",
                    "address",
                    "doc_type",
                    "doc_number",
                ):
                    value = getattr(input, field_name)
                    if value is not UNSET:
                        update_fields[field_name] = value

                # SSOT: duplicate-phone check, critical-change audit и т.д.
                updated_patient = PatientService(db).update_patient(
                    request=getattr(info.context, "request", None),
                    patient_id=id,
                    patient_in=PatientUpdate(**update_fields),
                    current_user=actor,
                )

                # M4-P0-1: ответ мутации отдаёт PHI пациента — пишем read-trail
                _audit_patient_access(info, db, [updated_patient.id], "patient")

                return PatientMutationResponse(
                    success=True,
                    message="Пациент успешно обновлен",
                    patient=patient_to_type(updated_patient),
                )

        except HTTPException as exc:
            # E-054 leftover 3: доменные дубли patients несут структурный
            # detail {code, message} — распознаём по машиночитаемому коду;
            # строковые детали (легаси и прочие 400/404) матчатся как раньше.
            raw_detail = exc.detail
            dup_code = raw_detail.get("code") if isinstance(raw_detail, dict) else None
            detail = (
                str(raw_detail.get("message"))
                if isinstance(raw_detail, dict)
                else str(raw_detail)
            )
            if "не найден" in detail or "not found" in detail.lower():
                return PatientMutationResponse(
                    success=False, message=detail, errors=["PATIENT_NOT_FOUND"]
                )
            if dup_code == "patient_phone_exists" or "номером телефона" in detail:
                return PatientMutationResponse(
                    success=False, message=detail, errors=["PHONE_EXISTS"]
                )
            if dup_code == "patient_doc_exists" or "документа" in detail:
                # Codex P1 (round-15): дубликат doc_number при обновлении
                return PatientMutationResponse(
                    success=False, message=detail, errors=["DOC_NUMBER_EXISTS"]
                )
            return PatientMutationResponse(
                success=False, message=detail, errors=["VALIDATION_ERROR"]
            )
        except Exception:
            return PatientMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    @strawberry.mutation
    @offloop
    def delete_patient(self, info: strawberry.Info, id: int) -> MutationResponse:
        """Удалить пациента"""
        try:
            with get_db_session() as db:
                patient = (
                    db.query(Patient)
                    .filter(Patient.id == id, Patient.is_deleted.is_(False))
                    .first()
                )
                if not patient:
                    return MutationResponse(
                        success=False,
                        message=t("patient.not_found"),
                        errors=["PATIENT_NOT_FOUND"],
                    )

                # Проверяем, есть ли связанные записи
                appointments_count = (
                    db.query(Appointment).filter(Appointment.patient_id == id).count()
                )
                visits_count = db.query(Visit).filter(Visit.patient_id == id).count()

                if appointments_count > 0 or visits_count > 0:
                    return MutationResponse(
                        success=False,
                        message="Нельзя удалить пациента с существующими записями или визитами",
                        errors=["HAS_RELATED_RECORDS"],
                    )

                # SSOT: soft delete; deleted_by — РЕАЛЬНЫЙ user.id
                # (FK users.id; user приходит из контекста роутера, None —
                # только в прямых тестах схемы без контекста)
                actor = getattr(info.context, "user", None) if info.context else None
                soft_delete_patient(
                    db, patient_id=id, deleted_by=actor.id if actor else None
                )

                # Codex P1 (round-7): канонический REST soft-delete пишет
                # log_critical_change (actor, before/after) — GraphQL-удаления
                # не выпадают из истории критичных изменений пациента.
                # Codex P1 (round-8): ID уже идентифицирует запись; полное
                # ФИО в description UserAuditLog нарушает initial-only режим
                # аудита (AGENTS.md) — маскируем до ID.
                # Codex P1 (round-16): soft_delete_patient уже ЗАКОММИТИЛА
                # удаление (crud/patient.py) -- отказ критичного аудита или
                # его коммита после этого НЕ должен возвращать
                # INTERNAL_ERROR (пациент исчез, а клиент получил бы
                # ошибку). Аудит -- best-effort: rollback + warning,
                # success-ответ сохраняется.
                try:
                    log_critical_change(
                        db=db,
                        user_id=actor.id if actor else None,
                        action="SOFT_DELETE",
                        table_name="patients",
                        row_id=id,
                        old_data={"is_deleted": False},
                        new_data={"is_deleted": True},
                        request=getattr(info.context, "request", None),
                        description=f"Мягкое удаление пациента #{id}",
                    )
                    db.commit()
                except Exception as audit_exc:  # noqa: BLE001 -- non-fatal by design
                    logger.warning(
                        "GraphQL deletePatient: critical audit failed after durable "
                        "soft delete (deletion preserved): %s",
                        audit_exc,
                    )
                    db.rollback()

                return MutationResponse(success=True, message="Пациент успешно удален")

        except Exception:
            return MutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    # ===================== APPOINTMENT MUTATIONS =====================

    @strawberry.mutation
    @offloop
    def create_appointment(
        self, info: strawberry.Info, input: AppointmentInput
    ) -> AppointmentMutationResponse:
        """Создать новую запись"""
        try:
            with get_db_session() as db:
                # Проверяем существование пациента и врача
                patient = (
                    db.query(Patient)
                    .filter(
                        Patient.id == input.patient_id,
                        Patient.is_deleted.is_(False),
                    )
                    .first()
                )
                if not patient:
                    return AppointmentMutationResponse(
                        success=False,
                        message=t("patient.not_found"),
                        errors=["PATIENT_NOT_FOUND"],
                    )

                doctor = None
                if input.doctor_id:
                    # Codex P1 (round-9): per-doctor FOR UPDATE lock ДО
                    # первого чтения врача — identity map уже держит объект
                    # после обычного SELECT, и поздний FOR UPDATE не
                    # перечитывает атрибуты: конкурентная деактивация врача
                    # осталась бы незамеченной в eligibility-проверке.
                    doctor = lock_doctor_for_slot_reservation(db, input.doctor_id)
                    if doctor is None:
                        return AppointmentMutationResponse(
                            success=False,
                            message=t("doctor.not_found"),
                            errors=["DOCTOR_NOT_FOUND"],
                        )

                    # SSOT: атомарная бронь слота (как в canonical endpoint) —
                    # врач уже залочен выше; eligibility читает свежую строку
                    ensure_doctor_eligible_for_appointment(db, input.doctor_id)

                # Создаем запись (SSOT: crud create_appointment)
                appointment_data = {
                    "patient_id": input.patient_id,
                    "doctor_id": input.doctor_id,
                    "appointment_date": input.appointment_date,
                    "appointment_time": input.appointment_time,
                    "notes": input.notes,
                    "services": input.services,
                    "status": AppointmentStatus.PENDING.value,
                    "payment_type": None,
                    "payment_amount": None,
                }
                duration_minutes_snapshot: int | None = None
                if input.service_ids is not None:
                    from app.services.appointment_duration_snapshot import (
                        InvalidServiceSelection,
                        resolve_exact_service_selection,
                    )

                    try:
                        selection = resolve_exact_service_selection(
                            db,
                            input.service_ids,
                            doctor_id=input.doctor_id,
                        )
                    except InvalidServiceSelection:
                        return AppointmentMutationResponse(
                            success=False,
                            message=t("error.validation"),
                            errors=["SERVICES_INVALID"],
                        )
                    appointment_data["services"] = list(selection.names)
                    duration_minutes_snapshot = selection.duration_minutes_snapshot
                    appointment_data["duration_minutes_snapshot"] = (
                        duration_minutes_snapshot
                    )

                if (
                    input.doctor_id
                    and input.appointment_time
                    and appointment_crud.is_time_slot_occupied(
                        db,
                        doctor_id=input.doctor_id,
                        appointment_date=input.appointment_date,
                        appointment_time=input.appointment_time,
                        duration_minutes_snapshot=duration_minutes_snapshot,
                    )
                ):
                    return AppointmentMutationResponse(
                        success=False,
                        message="Это время уже занято у выбранного врача",
                        errors=["SLOT_OCCUPIED"],
                    )

                appointment = crud_create_appointment(
                    db,
                    appointment_data,
                )

                # M4-P0-1: appointment_to_type включает patient (PHI) — read-trail
                if appointment.patient_id:
                    _audit_patient_access(
                        info, db, [appointment.patient_id], "appointment"
                    )

                return AppointmentMutationResponse(
                    success=True,
                    message="Запись успешно создана",
                    appointment=appointment_to_type(appointment),
                )

        except Exception:
            return AppointmentMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    @strawberry.mutation
    @offloop
    def update_appointment_status(
        self, info: strawberry.Info, id: int, status: str
    ) -> AppointmentMutationResponse:
        """Обновить статус записи"""
        try:
            with get_db_session() as db:
                # SSOT: канонические статусы AppointmentStatus (enum)
                valid_statuses = [s.value for s in AppointmentStatus]
                if status not in valid_statuses:
                    return AppointmentMutationResponse(
                        success=False,
                        message=f"Недопустимый статус. Допустимые: {', '.join(valid_statuses)}",
                        errors=["INVALID_STATUS"],
                    )

                # SSOT: CRUD-метод; state machine ВКЛЮЧЕНА — терминальные
                # статусы нельзя переоткрыть (completed -> pending и т.п.)
                try:
                    updated = appointment_crud.update_status(
                        db,
                        appointment_id=id,
                        new_status=status,
                        validate_transition=True,
                    )
                except HTTPException as exc:
                    return AppointmentMutationResponse(
                        success=False,
                        message=str(exc.detail),
                        errors=["INVALID_STATUS_TRANSITION"],
                    )
                if not updated:
                    return AppointmentMutationResponse(
                        success=False,
                        message=t("error.not_found"),
                        errors=["APPOINTMENT_NOT_FOUND"],
                    )

                # M4-P0-1: ответ включает patient (PHI) — read-trail
                if updated.patient_id:
                    _audit_patient_access(info, db, [updated.patient_id], "appointment")

                return AppointmentMutationResponse(
                    success=True,
                    message="Статус записи успешно обновлен",
                    appointment=appointment_to_type(updated),
                )

        except Exception:
            return AppointmentMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    @strawberry.mutation
    @offloop
    def cancel_appointment(
        self, info: strawberry.Info, id: int, reason: str | None = None
    ) -> AppointmentMutationResponse:
        """Отменить запись"""
        try:
            with get_db_session() as db:
                appointment = db.query(Appointment).filter(Appointment.id == id).first()
                if not appointment:
                    return AppointmentMutationResponse(
                        success=False,
                        message=t("error.not_found"),
                        errors=["APPOINTMENT_NOT_FOUND"],
                    )

                if appointment.status == "completed":
                    return AppointmentMutationResponse(
                        success=False,
                        message="Нельзя отменить завершенную запись",
                        errors=["CANNOT_CANCEL_COMPLETED"],
                    )

                # SSOT: CRUD-метод отмены (валидированный переход статуса)
                updated = appointment_crud.cancel_appointment(db, appointment_id=id)
                if reason:
                    updated.notes = (updated.notes or "") + f"\nОтменено: {reason}"
                    db.commit()
                    db.refresh(updated)

                # M4-P0-1: ответ включает patient (PHI) — read-trail
                if updated.patient_id:
                    _audit_patient_access(info, db, [updated.patient_id], "appointment")

                return AppointmentMutationResponse(
                    success=True,
                    message="Запись успешно отменена",
                    appointment=appointment_to_type(updated),
                )

        except Exception:
            return AppointmentMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    # ===================== VISIT MUTATIONS =====================

    @strawberry.mutation
    @offloop
    def create_visit(
        self, info: strawberry.Info, input: VisitInput
    ) -> VisitMutationResponse:
        """Создать новый визит"""
        from app.api.v1.endpoints.registrar_wizard._helpers import (
            _normalize_registration_discount_mode,
        )

        discount_mode = _normalize_registration_discount_mode(input.discount_mode)
        if discount_mode in {"none", "repeat"}:
            return _create_standard_visit(info, input, discount_mode)
        if discount_mode in {"benefit", "all_free"}:
            # WIP safety barrier: restore these modes only through the shared
            # benefit ledger/all-free policy, request and audit transaction.
            # This is not an implementation of the configured auto-approval.
            return VisitMutationResponse(
                success=False,
                message="Оформите льготу или бесплатный визит через регистратуру",
                errors=["REVIEW_WORKFLOW_REQUIRED"],
            )

    @strawberry.mutation
    @offloop
    def update_visit_status(
        self, info: strawberry.Info, id: int, status: str
    ) -> VisitMutationResponse:
        """Обновить статус визита (SSOT: VisitLifecycleService)."""
        actor = getattr(info.context, "user", None) if info.context else None
        if not actor:
            return VisitMutationResponse(
                success=False,
                message=t("error.unauthorized"),
                errors=["UNAUTHENTICATED"],
            )
        try:
            with get_db_session() as db:
                # Codex P1 (round-12): 'confirmed' — канонический
                # confirmation-workflow, а не обычный переход state machine:
                # expire-guard, confirmed_at/confirmed_by, номера очередей
                # для сегодняшнего визита + активация (confirmed -> open).
                if status == "confirmed":
                    from app.api.v1.endpoints.registrar_wizard._visits import (
                        ConfirmVisitRequest,
                        _confirm_visit_by_staff,
                    )

                    _, snapshot = _confirm_visit_by_staff(
                        visit_id=id,
                        request=ConfirmVisitRequest(
                            confirmed_by=f"admin_{actor.id}",
                        ),
                        http_request=info.context.request,
                        db=db,
                        current_user=actor,
                        projector=lambda visit: (
                            visit_to_type(visit),
                            visit.patient_id,
                        ),
                    )
                    projected, patient_id = snapshot
                    if patient_id:
                        try:
                            _audit_patient_access(info, db, [patient_id], "visit")
                        except Exception as exc:
                            logger.warning(
                                "GraphQL visit confirmation audit unavailable (%s)",
                                type(exc).__name__,
                            )
                    return VisitMutationResponse(
                        success=True,
                        message="Визит подтвержден (канонический confirmation-workflow)",
                        visit=projected,
                    )
                else:
                    visit = db.query(Visit).filter(Visit.id == id).first()
                    if not visit:
                        return VisitMutationResponse(
                            success=False,
                            message=t("visit.not_found"),
                            errors=["VISIT_NOT_FOUND"],
                        )
                    # SSOT: state machine жизненного цикла (терминальные
                    # статусы закрыты; timestamps и аудит ведёт сервис)
                    updated = VisitLifecycleService(db).transition_status(
                        id, status, actor, commit=True
                    )
                    message = "Статус визита успешно обновлен"

                # M4-P0-1: ответ включает patient (PHI) — read-trail
                if updated.patient_id:
                    _audit_patient_access(info, db, [updated.patient_id], "visit")

                return VisitMutationResponse(
                    success=True,
                    message=message,
                    visit=visit_to_type(updated),
                )

        except HTTPException as exc:
            return VisitMutationResponse(
                success=False,
                message=str(exc.detail),
                errors=[
                    (
                        "VISIT_NOT_FOUND"
                        if status == "confirmed" and exc.status_code == 404
                        else "INVALID_STATUS_TRANSITION"
                    )
                ],
            )
        except Exception:
            return VisitMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    # ===================== SERVICE MUTATIONS =====================

    @strawberry.mutation
    @offloop
    def create_service(
        self, info: strawberry.Info, input: ServiceInput
    ) -> ServiceMutationResponse:
        """Создать новую услугу (SSOT: ServicesApiService.create_service)"""
        # Codex P2 (round-16): аудит создания услуги указывает
        # аутентифицированного админа (как в updateServicePrice).
        actor = getattr(info.context, "user", None) if info.context else None
        if not actor:
            return ServiceMutationResponse(
                success=False,
                message=t("error.unauthorized"),
                errors=["UNAUTHENTICATED"],
            )
        try:
            with get_db_session() as db:
                # Codex P1: сырое Service(...) пропускало нормализацию кода,
                # категорию/префикс-валидацию и service-аудит, оставляя
                # service_code пустым — queue-домен не видел такую услугу.
                # Делегируем каноническому сервису REST-эндпоинта услуг.
                try:
                    service = ServicesApiService(db).create_service(
                        service_data={
                            "name": input.name,
                            "code": input.code,
                            "price": input.price,
                            "unit": input.unit,
                            "currency": input.currency,
                            "category_code": input.category_code,
                        },
                        user_id=actor.id,
                    )
                except ValueError as exc:
                    # канонический сервис: дубликат кода
                    return ServiceMutationResponse(
                        success=False,
                        message=str(exc),
                        errors=["CODE_EXISTS"],
                    )
                except HTTPException as exc:
                    # канонический сервис: prefix/payload валидация (422)
                    return ServiceMutationResponse(
                        success=False,
                        message=str(exc.detail),
                        errors=["VALIDATION_ERROR"],
                    )

                return ServiceMutationResponse(
                    success=True,
                    message="Услуга успешно создана",
                    service=service_to_type(service),
                )

        except Exception:
            return ServiceMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    @strawberry.mutation
    @offloop
    def update_service_price(
        self, info: strawberry.Info, id: int, price: float,
        expected_price_revision: int | None = None,
    ) -> ServiceMutationResponse:
        """Обновить цену услуги (SSOT: ServicesApiService.update_service)"""
        # Codex P2 (round-15): аудит изменения цены должен указывать
        # аутентифицированного админа (ServiceAuditLog.user_id), а не None.
        actor = getattr(info.context, "user", None) if info.context else None
        if not actor:
            return ServiceMutationResponse(
                success=False,
                message=t("error.unauthorized"),
                errors=["UNAUTHENTICATED"],
            )
        try:
            with get_db_session() as db:
                if price < 0:
                    return ServiceMutationResponse(
                        success=False,
                        message="Цена не может быть отрицательной",
                        errors=["INVALID_PRICE"],
                    )

                # Codex P2 (round-6): сырое присваивание service.price не
                # писало ServiceAuditLog (старое/новое значение), поэтому
                # GraphQL-изменения цены пропадали из истории услуг.
                # Делегируем каноническому update-сервису REST-эндпоинта.
                # Codex P2 (round-15): user_id — атрибуция аудита актору.
                try:
                    service = ServicesApiService(db).update_service(
                        service_id=id,
                        service_data={"price": price, "updated_at": datetime.now(UTC)},
                        user_id=actor.id,
                        expected_price_revision=expected_price_revision,
                    )
                except ServicePriceRevisionError as exc:
                    return ServiceMutationResponse(
                        success=False, message=exc.code, errors=[exc.code.upper()]
                    )
                except LookupError:
                    return ServiceMutationResponse(
                        success=False,
                        message="Услуга не найдена",
                        errors=["SERVICE_NOT_FOUND"],
                    )
                except ValueError as exc:
                    return ServiceMutationResponse(
                        success=False,
                        message=str(exc),
                        errors=["VALIDATION_ERROR"],
                    )
                except HTTPException as exc:
                    return ServiceMutationResponse(
                        success=False,
                        message=str(exc.detail),
                        errors=["VALIDATION_ERROR"],
                    )

                return ServiceMutationResponse(
                    success=True,
                    message="Цена услуги успешно обновлена",
                    service=service_to_type(service),
                )

        except Exception:
            return ServiceMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    # ===================== QUEUE MUTATIONS =====================

    @staticmethod
    def _join_queue_impl(
        info: strawberry.Info, input: QueueEntryInput
    ) -> QueueMutationResponse:
        """Синхронная транзакция joinQueue (запускается в threadpool)."""
        try:
            with get_db_session() as db:
                # Проверяем существование пациента и врача
                patient = (
                    db.query(Patient)
                    .filter(
                        Patient.id == input.patient_id,
                        Patient.is_deleted.is_(False),
                    )
                    .first()
                )
                if not patient:
                    return QueueMutationResponse(
                        success=False,
                        message=t("patient.not_found"),
                        errors=["PATIENT_NOT_FOUND"],
                    )

                # Preserve the public error precedence without taking a row
                # lock yet: an unknown target still returns DOCTOR_NOT_FOUND
                # before any patient-claim response. The fresh FOR UPDATE read
                # remains below the common tag/day lock.
                doctor_exists = (
                    db.query(Doctor.id).filter(Doctor.id == input.doctor_id).first()
                )
                if doctor_exists is None:
                    return QueueMutationResponse(
                        success=False,
                        message=t("doctor.not_found"),
                        errors=["DOCTOR_NOT_FOUND"],
                    )

                # Codex P1 (round-8): день очереди — по КОНФИГУРИРУЕМОЙ
                # таймзоне (Asia/Tashkent), а не по host-локали (UTC-контейнеры
                # между 19:00 и полуночью UTC получали вчерашнюю очередь).
                # QD-2C (round-21): вычисление перенесено ВЫШЕ гварда врача —
                # тег реестра резолвится по клинической дате до проверки.
                queue_settings = get_queue_settings(db)
                timezone = ZoneInfo(queue_settings.get("timezone", "Asia/Tashkent"))
                now_local = datetime.now(timezone)
                today = now_local.date()

                # QD-2E: один claim-lock на точный (day, queue_tag) берётся
                # ДО row-lock врача/ресурса/очереди. Поэтому два writer-а,
                # направляющие одного пациента к разным владельцам общего
                # тега, не могут оба пройти проверку и создать два талона.
                # Helper только читает и не завершает транзакцию; advisory
                # xact-lock живёт до единственного commit после INSERT ниже.
                active_tag_claim = None
                if input.queue_tag:
                    try:
                        active_tag_claim = lock_and_resolve_active_tag_claim(
                            db,
                            day=today,
                            queue_tag=input.queue_tag,
                            patient_id=input.patient_id,
                            phone=patient.phone,
                            # QD-2E review P1 (055a7c7ec): without the name
                            # a shared family phone would treat ANOTHER
                            # family member's legacy NULL-patient ticket as
                            # this patient's claim and block a valid join.
                            patient_name=patient.short_name(),
                        )
                    except QueueClaimConflictError:
                        return QueueMutationResponse(
                            success=False,
                            message=(
                                "У пациента уже есть активная запись в очереди "
                                "этого направления"
                            ),
                            errors=["QUEUE_CONFLICT"],
                        )
                else:
                    # Lock-parity follow-up to the #3511 review: untagged
                    # doctor creation must serialize on the SAME advisory
                    # key as the canonical
                    # queue_service.get_or_create_daily_queue. The legacy
                    # inline lock used a different key spelling
                    # (doctor-before-day plus a trailing ':'), so a GQL
                    # untagged join only serialized against ITSELF — a
                    # concurrent canonical writer (registrar cart,
                    # morning assignment) racing it for the same
                    # (day, doctor) forked two active NULL-tag rows and
                    # the partial unique then failed one writer with an
                    # unhandled IntegrityError. The shared key turns that
                    # race into clean block → re-read → reuse.
                    # Untagged doctor queues still have no shared tag
                    # scope — the helper does not collapse every NULL
                    # tag into one false cross-doctor claim scope (the
                    # scope stays per-doctor). Advisory-first ordering is
                    # preserved (the lock sits BEFORE the Doctor FOR SHARE
                    # row lock below), keeping the QD-2E no-inversion
                    # invariant against the cart's lock order. Helper is
                    # PostgreSQL-only — a no-op on SQLite, matching the
                    # previous dialect guard.
                    lock_daily_queue_creation(db, today, input.doctor_id)

                # Row-lock follows the common tag/day lock. It keeps doctor
                # eligibility stable through the final queue-entry commit.
                # QD-2E review P1 (cart/GQL lock-order inversion): the lock
                # mode is FOR SHARE, not FOR UPDATE. Concurrent cart saves
                # (/registrar/cart) insert visits whose doctors FK check
                # holds FOR KEY SHARE on this exact row until the cart's
                # single commit; FOR UPDATE conflicts with KEY SHARE, so a
                # joinQueue holding the tag/day advisory lock could wait on
                # the doctor row while the cart waited on the advisory lock —
                # a deadlock PostgreSQL breaks by aborting one business
                # operation. FOR SHARE still blocks every concurrent row
                # UPDATE (an eligibility-changing UPDATE takes at least FOR
                # NO KEY UPDATE), preserving the guard's purpose, while
                # staying compatible with FK KEY SHARE holders.
                doctor = (
                    db.query(Doctor)
                    .filter(Doctor.id == input.doctor_id)
                    .with_for_update(read=True)
                    .populate_existing()
                    .first()
                )
                if not doctor:
                    return QueueMutationResponse(
                        success=False,
                        message=t("doctor.not_found"),
                        errors=["DOCTOR_NOT_FOUND"],
                    )

                # QD-2C (Codex round-21 P1): joinQueue по тегу реестра
                # роутится на resource-ось ДО гварда врача — 0056/0057
                # перевели сиды lab/ECG на внутреннюю роль 'Resource', а
                # канонический eligibility-предикат (врач + doctor-family
                # роль владельца) отклонял их с DOCTOR_INACTIVE ещё ДО
                # crud-ветки реестра. Гвард — контракт ДОКТОРСКОЙ очереди
                # (владелец активен + doctor-family роль); resource-ось
                # несёт свои инварианты (очередь активна/не открыта/окно
                # часов/лимит) — они ниже не зависят от владельца.
                # Codex round-23 P2: решение о ветке — ПОД локом, а не по
                # unlocked-предчеку. Строка реестра перечитывается
                # LOCKED-резолвером (FOR UPDATE + populate_existing — in-flight
                # деактивация блокируется и видна свежим состоянием, лок
                # держится до конца транзакции), поэтому registry_routed
                # стабилен до самого коммита: деактивация в окне между
                # предчеком и get_or_create больше не может уронить
                # создание в ДОКТОРСКУЮ ветку с уже пропущенными гвардами
                # (невалидная очередь синтетика персистилась и после
                # реактивации реестра мешала resource-поверхности), а
                # fallback на реального врача не может пропустить round-15
                # FOR UPDATE-перепроверку по устаревшему true.
                # Деактивационно-устойчиво (round-3): живая resource-очередь
                # (day, tag) маршрутизирует и при деактивированной строке
                # реестра (tag_routes_to_resource), новая — только при
                # АКТИВНОЙ строке (locked-resolve).
                registry_surface = None
                registry_resource = None
                if input.queue_tag:
                    registry_surface = tag_routes_to_resource(
                        db, input.queue_tag, today
                    )
                    # An existing resource-owned queue remains routable after
                    # registry deactivation. Otherwise lock/re-read the active
                    # registry row before deciding that this is a resource
                    # claim. The common tag lock was already acquired above.
                    if (
                        registry_surface is None
                        or getattr(registry_surface, "queue_resource_id", None) is None
                    ):
                        registry_resource = _resolve_tag_resource_locked(
                            db, input.queue_tag
                        )
                registry_routed = (
                    registry_surface is not None or registry_resource is not None
                )

                if active_tag_claim is not None:
                    claim_queue = active_tag_claim.daily_queue
                    if registry_routed:
                        registry_surface_id = getattr(registry_surface, "id", None)
                        requested_resource_id = (
                            getattr(registry_surface, "queue_resource_id", None)
                            if registry_surface is not None
                            and getattr(registry_surface, "queue_resource_id", None)
                            is not None
                            else (
                                int(registry_resource.id)
                                if registry_resource is not None
                                else None
                            )
                        )
                        same_owner = (
                            registry_surface_id is not None
                            and claim_queue.id == registry_surface_id
                        ) or (
                            requested_resource_id is not None
                            and claim_queue.queue_resource_id == requested_resource_id
                        )
                    else:
                        same_owner = (
                            claim_queue.specialist_id == input.doctor_id
                            and claim_queue.queue_resource_id is None
                        )

                    if same_owner:
                        return QueueMutationResponse(
                            success=False,
                            message=(
                                "Пациент уже стоит в очереди к этому врачу сегодня"
                            ),
                            errors=["ALREADY_IN_QUEUE"],
                        )
                    return QueueMutationResponse(
                        success=False,
                        message=(
                            "У пациента уже есть активная запись в другой "
                            "очереди этого направления"
                        ),
                        errors=["QUEUE_CONFLICT"],
                    )

                if not registry_routed:
                    # Codex P1 (round-8): канонический eligibility-предикат (SSOT,
                    # тот же, что в createAppointment): Doctor.active + завершённый
                    # профиль + владелец существует/активен/с doctor-ролью —
                    # legacy-ghost строки (active Doctor с неактивным владельцем)
                    # больше не принимают онлайн-запись.
                    try:
                        ensure_doctor_eligible_for_appointment(db, input.doctor_id)
                    except HTTPException:
                        return QueueMutationResponse(
                            success=False,
                            message="Врач недоступен для онлайн-записи",
                            errors=["DOCTOR_INACTIVE"],
                        )

                # Preserve the legacy GraphQL response for an exact inactive
                # doctor-owned queue. QueueBusinessService intentionally only
                # reuses active doctor queues and would otherwise create a new
                # row, changing QUEUE_INACTIVE into a successful join.
                existing_doctor_queue = None
                if not registry_routed:
                    existing_doctor_queue_query = db.query(DailyQueue).filter(
                        DailyQueue.day == today,
                        DailyQueue.specialist_id == input.doctor_id,
                    )
                    if input.queue_tag:
                        existing_doctor_queue_query = (
                            existing_doctor_queue_query.filter(
                                DailyQueue.queue_tag == input.queue_tag
                            )
                        )
                    else:
                        existing_doctor_queue_query = (
                            existing_doctor_queue_query.filter(
                                DailyQueue.queue_tag.is_(None)
                            )
                        )
                    existing_doctor_queue = existing_doctor_queue_query.first()
                    if (
                        existing_doctor_queue is not None
                        and not existing_doctor_queue.active
                    ):
                        return QueueMutationResponse(
                            success=False,
                            message=(
                                "Очередь деактивирована. Обратитесь в регистратуру."
                            ),
                            errors=["QUEUE_INACTIVE"],
                        )

                # Reuse the exact doctor queue found above. For a new untagged
                # queue, create locally without commit: QueueBusinessService's
                # legacy doctor lookup deliberately omits a queue_tag filter
                # when the value is NULL and could reuse an unrelated tagged
                # queue. Tagged/resource creation uses the canonical service,
                # which flushes without ending the transaction.
                if existing_doctor_queue is not None:
                    daily_queue = existing_doctor_queue
                elif not input.queue_tag and not registry_routed:
                    daily_queue = DailyQueue(
                        day=today,
                        specialist_id=input.doctor_id,
                        queue_resource_id=None,
                        queue_tag=None,
                        cabinet_number=doctor.cabinet,
                        active=True,
                        max_online_entries=doctor.max_online_per_day,
                        # RQ-13.b (D-06, E-039): снимок эффективного
                        # стартового номера нового дня (владелец →
                        # клиника-уровень); тег отсутствует → клиника
                        # «default».
                        **daily_queue_creation_snapshot(
                            db,
                            day=today,
                            doctor=doctor,
                            queue_tag=None,
                            settings=queue_settings,
                        ),
                    )
                    db.add(daily_queue)
                    db.flush()
                else:
                    daily_queue = queue_service.get_or_create_daily_queue(
                        db,
                        day=today,
                        specialist_id=input.doctor_id,
                        queue_tag=input.queue_tag,
                        defaults={
                            "max_online_entries": doctor.max_online_per_day,
                        },
                    )

                # QD-2C (Codex round-22 P2, теперь пояс-надежности): проверяем
                # ФАКТ по возвращённой очереди после залоченного re-fetch.
                # QD-2E: гвард канонического врача задним числом выполняется
                # для ЛЮБОЙ очереди doctor-оси (queue_resource_id is None), а
                # не только для окна registry-misresolution — переход на
                # queue_service-сим убрал внутренний коммит crud-сема, и окно
                # «врач деактивирован между ранним гвардом и выдачей номера»
                # больше не прикрывалось ничем (пин round-15). Реальный врач,
                # прошедший ранний гвард, проходит и этот — семантика
                # байт-идентична; ресурсная ось (queue_resource_id set) гвард
                # врача не требует. Инстанс врача мог быть загружен ранним
                # гвардом ДО окна — expайрим его, чтобы канонический
                # предикат перечитал строку (plain query не перезаписывает
                # незакэкспайренный identity-map инстанс).
                if daily_queue.queue_resource_id is None:
                    if input.doctor_id is not None:
                        _doctor_inst = db.get(Doctor, input.doctor_id)
                        if _doctor_inst is not None:
                            db.expire(_doctor_inst)
                    try:
                        ensure_doctor_eligible_for_appointment(db, input.doctor_id)
                    except HTTPException:
                        return QueueMutationResponse(
                            success=False,
                            message="Врач недоступен для онлайн-записи",
                            errors=["DOCTOR_INACTIVE"],
                        )

                # P1: лочим строку очереди ДО проверок дубликата/лимита и
                # выдачи номера — параллельные joinQueue выстраиваются здесь
                # и заново проходят проверки после блокировки.
                # Codex P1 (round-14): get_or_create_daily_queue уже положил
                # очередь в identity map — with_for_update без refresh вернул
                # бы ЗАКЭШИРОВАННЫЙ инстанс со stale active/opened_at и пациент
                # попал бы в закрытую/деактивированную очередь.
                # populate_existing принудительно перечитывает атрибуты из
                # залоченной строки.
                daily_queue = (
                    db.query(DailyQueue)
                    .filter(DailyQueue.id == daily_queue.id)
                    .with_for_update()
                    .populate_existing()
                    .first()
                )

                # Правила онлайн-набора — как в SSOT join_online_queue:
                # приём открыт (opened_at) -> онлайн-запись закрыта.
                # Codex P1 (round-6): get_or_create_daily_queue возвращает
                # существующую (day, specialist, tag)-очередь БЕЗ фильтра
                # active — деактивированную очередь нельзя набирать, даже
                # если opened_at ещё не ставился. Отклоняем ДО вставки.
                if not daily_queue.active:
                    return QueueMutationResponse(
                        success=False,
                        message=("Очередь деактивирована. Обратитесь в регистратуру."),
                        errors=["QUEUE_INACTIVE"],
                    )

                if daily_queue.opened_at:
                    return QueueMutationResponse(
                        success=False,
                        message="Онлайн-набор закрыт. Обратитесь в регистратуру.",
                        errors=["QUEUE_CLOSED"],
                    )

                # The daily queue's version selects whether this is the
                # legacy start-only rule or its frozen v1 half-open window.
                admission_window = online_admission_window(
                    daily_queue=daily_queue,
                    settings=queue_settings,
                )
                # The clinic clock captured before the admission/row locks is
                # only suitable for selecting the queue identity. A request
                # can wait across the configured cutoff while those locks are
                # held, so make the admission decision from a fresh clock read
                # after the daily-queue lock and never retarget this request to
                # a different clinic day mid-flight.
                admission_now_local = datetime.now(timezone)
                if admission_now_local.date() != today:
                    return QueueMutationResponse(
                        success=False,
                        message=(
                            "Дата очереди изменилась. Обновите страницу "
                            "и повторите попытку."
                        ),
                        errors=["QUEUE_DAY_CHANGED"],
                    )
                window_result = evaluate_online_admission_window(
                    today, admission_now_local, admission_window
                )
                if window_result == "before_start":
                    return QueueMutationResponse(
                        success=False,
                        message=(
                            "Онлайн-запись доступна с "
                            f"{admission_window.start_time.strftime('%H:%M')}"
                        ),
                        errors=["OUTSIDE_HOURS"],
                    )
                if window_result == "after_end":
                    return QueueMutationResponse(
                        success=False,
                        message=(
                            "Онлайн-запись закрыта в "
                            f"{admission_window.end_time.strftime('%H:%M')}"
                        ),
                        errors=["ONLINE_BOOKING_CLOSED"],
                    )

                # Лимит: индивидуальный на очередь -> капа врача

                # Дубликат — ПОСЛЕ блокировки очереди: параллельный второй
                # joinQueue дождётся лока и увидит вставленную первым запись.
                # Codex P1 (round-6): дубликат проверяется В ВЫБРАННОЙ
                # (tagged) очереди, как в каноническом /queue/join — пациент
                # в соседней tagged-очереди того же врача не блокирует join.
                existing_entry = (
                    db.query(OnlineQueueEntry)
                    .filter(
                        OnlineQueueEntry.queue_id == daily_queue.id,
                        OnlineQueueEntry.patient_id == input.patient_id,
                        OnlineQueueEntry.status.in_(["waiting", "called"]),
                    )
                    .first()
                )

                if existing_entry:
                    return QueueMutationResponse(
                        success=False,
                        message="Пациент уже стоит в очереди к этому врачу сегодня",
                        errors=["ALREADY_IN_QUEUE"],
                    )

                # Legacy queues retain the waiting/called count contract.
                # V1 uses successful online issuances, so cancelled/removed
                # rows do not reopen capacity and staff entries stay outside
                # this online-only limit.
                if daily_queue.policy_version == ONLINE_ISSUANCES_V1_POLICY_VERSION:
                    quota_used = daily_queue.online_issued_count
                    max_slots = daily_queue.max_online_entries
                else:
                    quota_used = (
                        db.query(OnlineQueueEntry)
                        .filter(
                            OnlineQueueEntry.queue_id == daily_queue.id,
                            OnlineQueueEntry.status.in_(["waiting", "called"]),
                        )
                        .count()
                    )
                    max_slots = (
                        daily_queue.max_online_entries
                        if daily_queue.max_online_entries is not None
                        else doctor.max_online_per_day
                    )

                if quota_used >= max_slots:
                    return QueueMutationResponse(
                        success=False,
                        message="Превышен лимит онлайн записей на сегодня",
                        errors=["QUEUE_LIMIT_EXCEEDED"],
                    )

                # GQL-AUDIT-28 P0-3: race на выдаче номера — берём MAX(number)
                # внутри транзакции; у DailyQueue нет счётчика current_number.
                # Codex P1 (round-13): пустая очередь врача со сконфигурированным
                # start_number_online != 1 выдавала всегда билет #1 — пол врача
                # стал значением владельца.
                # RQ-13.b (D-06, E-039): ПЕРВИЧНЫЙ пол — снимок дня
                # (DailyQueue.start_number, 0067 — заморожен при создании);
                # живые рериды реестра/врача — defense для строк без
                # снапшота. Смена doctor.start_number_online в середине дня
                # больше не сдвигает базовую линию действующего дня.
                start_floor = getattr(daily_queue, "start_number", None)
                if not start_floor:
                    start_floor = resource_start_number(db, daily_queue)
                if start_floor is None:
                    start_floor = doctor.start_number_online
                next_number = max(
                    (
                        db.query(func.max(OnlineQueueEntry.number))
                        .filter(OnlineQueueEntry.queue_id == daily_queue.id)
                        .scalar()
                        or 0
                    )
                    + 1,
                    start_floor,
                )

                queue_entry = OnlineQueueEntry(
                    queue_id=daily_queue.id,
                    number=next_number,
                    patient_id=input.patient_id,
                    status="waiting",
                    source="online",
                    queue_time=datetime.now(UTC),
                )

                db.add(queue_entry)
                if daily_queue.policy_version == ONLINE_ISSUANCES_V1_POLICY_VERSION:
                    daily_queue.online_issued_count += 1
                db.commit()
                db.refresh(queue_entry)

                # M4-P0-1: queue_entry_to_type включает patient (PHI) — read-trail
                _audit_patient_access(info, db, [input.patient_id], "cabinet_summary")

                return QueueMutationResponse(
                    success=True,
                    message=f"Вы встали в очередь под номером {next_number}",
                    queue_entry=queue_entry_to_type(queue_entry),
                )

        except HTTPException as exc:
            detail = exc.detail
            if (
                isinstance(detail, dict)
                and detail.get("reason") == "profile_binding_changed"
            ):
                return QueueMutationResponse(
                    success=False,
                    message=detail.get("message")
                    or "Queue direction changed; refresh and retry.",
                    errors=["PROFILE_BINDING_CHANGED"],
                )
            return QueueMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )
        except Exception:
            return QueueMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )

    @strawberry.mutation
    async def join_queue(
        self, info: strawberry.Info, input: QueueEntryInput
    ) -> QueueMutationResponse:
        """Встать в очередь.

        Codex P2: после успешного (не дубликатного) join выполняются те же
        broadcast-ы, что и в каноническом /queue/join: queue.created на
        TV-табло + entry_added в админский /ws/queue. DB-часть — в
        threadpool (не блокируем event loop), broadcast-ы — после коммита.
        """
        # Strawberry может вызвать корневой резолвер с self=None —
        # вызываем staticmethod по классу, а не по инстансу.
        response = await run_in_threadpool(Mutation._join_queue_impl, info, input)
        if not (response.success and response.queue_entry):
            return response

        entry = response.queue_entry
        day = entry.queue.day if entry.queue else date.today()
        # QD-2C (Codex round-22 P2): routing-комнаты для WS-broadcast —
        # чистая ресурсная очередь адресуема через ЛЮБОГО same-specialty
        # doctor id (каждый queue manager подписан на свой выбранный id),
        # а не только через input.doctor_id; канонический хелпер
        # queue_update_departments (round-18) расширяет её до всех
        # routing-специалистов. Doctor/bridged очереди — легаси-комната
        # байт-идентично. Fallback до вычисления — прежняя комната.
        departments: list[str] = [f"specialist_{input.doctor_id}"]

        # 1) TV-табло: queue.created (payload строится при открытой сессии —
        # entry2.queue/patient lazy-load; после закрытия был бы DetachedInstanceError)
        try:
            manager = get_display_manager()
            with get_db_session() as db2:
                entry2 = (
                    db2.query(OnlineQueueEntry)
                    .filter(OnlineQueueEntry.id == entry.id)
                    .first()
                )
                if entry2:
                    from app.ws.queue_ws import queue_update_departments

                    departments = queue_update_departments(db2, entry2.queue)
                    await manager.broadcast_queue_update(
                        queue_entry=entry2, event_type="queue.created"
                    )
        except Exception as e:  # noqa: BLE001 — non-blocking
            logger.warning("GraphQL joinQueue: display broadcast failed: %s", e)

        # 2) админский WS /ws/queue: entry_added — в КАЖДУЮ routing-комнату
        try:
            from app.ws.queue_ws import broadcast_queue_update

            for _dept in departments:
                broadcast_queue_update(
                    department=_dept,
                    date=day.strftime("%Y-%m-%d"),
                    event_type="queue_update",
                    data={
                        "action": "entry_added",
                        "entry_id": entry.id,
                        "number": entry.number,
                    },
                )
        except Exception as e:  # noqa: BLE001 — non-blocking
            logger.warning("GraphQL joinQueue: queue WS broadcast failed: %s", e)

        return response

    @staticmethod
    def _call_next_patient_impl(
        info: strawberry.Info, doctor_id: int, queue_tag: str | None
    ) -> dict:
        """Синхронная транзакция callNextPatient (запускается в threadpool).

        Codex P2 (round-14): весь синхронный DB-флоу — настройки очереди,
        канонический вызов, критичный аудит, снапшот PHI, post-commit
        push-уведомление и сборка display-payload — исполняется в ОДНОМ
        worker-треде (run_in_threadpool); на event loop остаётся только
        network-отправка (broadcast) и формирование ответа.
        """
        actor = getattr(info.context, "user", None) if info.context else None
        if not actor:
            return {"success": False, "unauthorized": True}
        try:
            payload: dict = {
                "success": False,
                "message": "Нет пациентов в очереди",
                "entry_id": None,
                "snapshot": None,
                "cabinet": None,
                "broadcast_day": None,
                "display_message": None,
            }
            with get_db_session() as db:
                # Codex P1 (round-9): локальный день очереди по
                # конфигурированной таймзоне — None заставлял канонический
                # сервис падать на host date.today() (UTC-хост 19:00-24:00
                # искал вчерашнюю очередь -> QUEUE_NOT_ACTIVE).
                queue_settings = get_queue_settings(db)
                timezone = ZoneInfo(queue_settings.get("timezone", "Asia/Tashkent"))
                queue_day = datetime.now(timezone).date()
                payload["broadcast_day"] = queue_day

                # SSOT: with_for_update, called_by-аудит, канонические ответы;
                # queue_tag передаётся в канонический сервис (фильтр очереди),
                # queue_day — локальный день (round-9).
                result = QRQueueService(db).call_next_patient(
                    doctor_id, actor.id, queue_day, queue_tag
                )

                if not result.get("success"):
                    payload["message"] = result.get(
                        "message", "Нет пациентов в очереди"
                    )
                    return payload

                payload["success"] = True
                entry_id = result.get("patient", {}).get("id")
                payload["entry_id"] = entry_id
                payload["message"] = result.get("message") or "Пациент вызван"
                entry = (
                    db.query(OnlineQueueEntry)
                    .filter(OnlineQueueEntry.id == entry_id)
                    .first()
                    if entry_id
                    else None
                )
                # Codex P1 (round-7): called_by_user_id — транзиентный
                # атрибут (mapped-колонки нет), идентичность вызывавшего
                # терялась между сессиями. Persistим действие через
                # канонический критичный аудит (online_queue_entries теперь
                # в CRITICAL_TABLES). Без PHI в description (CodeQL).
                # Codex P1 (round-15): QRQueueService.call_next_patient уже
                # ЗАКОММИТИЛ переход waiting->called (_queue_ops) — отказ
                # критичного аудита/коммита ПОСЛЕ этого НЕ должен
                # возвращать INTERNAL_ERROR (retry клиента вызвал бы
                # ВТОРОГО пациента, пока первый остаётся durably called) и
                # не должен пропускать уведомления. Аудит — best-effort:
                # rollback + warning, success-ответ сохраняется.
                if entry_id:
                    try:
                        log_critical_change(
                            db=db,
                            user_id=actor.id,
                            action="CALL_NEXT",
                            table_name="online_queue_entries",
                            row_id=entry_id,
                            old_data={"status": "waiting"},
                            new_data={
                                "status": "called",
                                "called_by_user_id": actor.id,
                            },
                            request=getattr(info.context, "request", None),
                            description=(
                                "Вызов следующего пациента (GraphQL callNextPatient)"
                            ),
                        )
                        db.commit()
                    except Exception as audit_exc:  # noqa: BLE001 — non-fatal by design
                        logger.warning(
                            "GraphQL callNext: critical audit failed after committed "
                            "call (transition preserved): %s",
                            audit_exc,
                        )
                        db.rollback()
                if entry:
                    payload["snapshot"] = queue_entry_to_type(entry)
                    # M4-P0-1: снапшот включает patient (PHI) — read-trail
                    # (round-15: non-fatal — read-trail не влияет на исход
                    # уже закоммиченного вызова)
                    if entry.patient_id:
                        try:
                            _audit_patient_access(
                                info, db, [entry.patient_id], "cabinet_summary"
                            )
                        except Exception as trail_exc:  # noqa: BLE001 — non-fatal
                            logger.warning(
                                "GraphQL callNext: patient access trail failed: %s",
                                trail_exc,
                            )
                    if entry.queue:
                        # QD-2C (Codex round-13 P2): resource/bridged
                        # очередь — кабинет с оси ресурса (реестр), как в
                        # QR-метаданных (round-12): queue.cabinet_number,
                        # затем default_cabinet, НЕ кабинет отсутствующего
                        # специалиста
                        if entry.queue.queue_resource_id is not None:
                            _resource = entry.queue.queue_resource
                            payload["cabinet"] = entry.queue.cabinet_number or (
                                _resource.default_cabinet
                                if _resource is not None
                                else None
                            )
                        else:
                            payload["cabinet"] = entry.queue.cabinet_number or (
                                entry.queue.specialist.cabinet
                                if entry.queue.specialist
                                else None
                            )
                        # Codex P1 (round-9): день вызова — из ВЫБРАННОЙ очереди
                        # (загружен при снапшоте), не host date.today().
                        payload["broadcast_day"] = entry.queue.day
                        # QD-2C (Codex round-24 P2): routing-комнаты выбранной
                        # очереди — считаются ЗДЕСЬ, при живой сессии
                        # (обёртка/event loop сессии не имеет): resource-
                        # очередь адресуема через ЛЮБОЙ same-specialty
                        # doctor id (менеджеры подписаны на свой выбранный
                        # id) — call_next должен достичь каждую, как
                        # join/restore/no-show (round-18/22); doctor-
                        # очереди — легаси-комната байт-идентично.
                        from app.ws.queue_ws import queue_update_departments

                        payload["broadcast_departments"] = queue_update_departments(
                            db, entry.queue
                        )

                    # --- post-commit side effects с sync-DB (в этом же worker) ---
                    # 1) push-уведомление пациенту: sync-обёртка (asyncio.run
                    # в worker-треде — канонический механизм round-11/12),
                    # чтобы re-fetch/настройки не исполнялись на event loop.
                    try:
                        notify_patient_called_sync(
                            db, entry, cabinet_number=payload["cabinet"]
                        )
                    except Exception as e:  # noqa: BLE001 — non-blocking
                        logger.warning(
                            "GraphQL callNext: notify_patient_called failed: %s", e
                        )

                    # 2) TV-табло — payload собирается при открытой сессии
                    # (lazy queue/specialist), отправка — на event loop.
                    try:
                        # QD-2C (Codex round-13 P2): resource/bridged очередь
                        # — владелец объявления с оси ресурса (реестр), как
                        # display и legacy call пути (round-11/12); иначе
                        # табло говорит «Врач» при живом реестровом
                        # назначении
                        if entry.queue and entry.queue.queue_resource_id is not None:
                            _resource = entry.queue.queue_resource
                            specialist_name = (
                                _resource.display_name
                                if _resource is not None
                                else "Ресурс очереди"
                            )
                        else:
                            specialist_name = (
                                entry.queue.specialist.user.full_name
                                if entry.queue
                                and entry.queue.specialist
                                and entry.queue.specialist.user
                                else "Врач"
                            )
                        display_message = (
                            get_display_manager().build_patient_call_message(
                                entry, specialist_name, payload["cabinet"]
                            )
                        )
                        payload["display_message"] = display_message
                    except Exception as e:  # noqa: BLE001 — non-blocking
                        logger.warning(
                            "GraphQL callNext: display payload build failed: %s", e
                        )
            return payload
        except ValueError as exc:
            return {
                "success": False,
                "queue_not_active": True,
                "message": str(exc),
            }
        except Exception as exc:
            from app.services.queue_call_authorization import (
                QueueCallAuthorizationError,
            )

            if isinstance(exc, QueueCallAuthorizationError):
                return {
                    "success": False,
                    "forbidden": True,
                    "message": "Нет прав для вызова пациента из этой очереди",
                }
            logger.exception("GraphQL callNext: impl failure")
            return {"success": False, "internal": True}

    @strawberry.mutation
    async def call_next_patient(
        self,
        info: strawberry.Info,
        doctor_id: int,
        queue_tag: str | None = None,
    ) -> QueueMutationResponse:
        """Вызвать следующего пациента (SSOT: QRQueueService.call_next_patient
        + уведомления/бродкасты, как в canonical qr_queue endpoint)."""
        actor = getattr(info.context, "user", None) if info.context else None
        if not actor:
            return QueueMutationResponse(
                success=False,
                message=t("error.unauthorized"),
                errors=["UNAUTHENTICATED"],
            )

        # Codex P2 (round-14): вся транзакция — в одном worker-треде.
        payload = await run_in_threadpool(
            Mutation._call_next_patient_impl, info, doctor_id, queue_tag
        )

        if payload.get("unauthorized"):
            return QueueMutationResponse(
                success=False,
                message=t("error.unauthorized"),
                errors=["UNAUTHENTICATED"],
            )
        if payload.get("forbidden"):
            return QueueMutationResponse(
                success=False,
                message=payload.get("message") or "Нет прав для вызова пациента",
                errors=["FORBIDDEN"],
            )
        if payload.get("queue_not_active"):
            return QueueMutationResponse(
                success=False,
                message=payload.get("message") or "Очередь не активна",
                errors=["QUEUE_NOT_ACTIVE"],
            )
        if payload.get("internal"):
            return QueueMutationResponse(
                success=False,
                message=t("error.internal"),
                errors=["INTERNAL_ERROR"],
            )
        if not payload["success"]:
            return QueueMutationResponse(
                success=False,
                message=payload.get("message", "Нет пациентов в очереди"),
                errors=["NO_PATIENTS_IN_QUEUE"],
            )

        entry_id = payload["entry_id"]
        entry_snapshot = payload["snapshot"]

        # --- Side effects (canonical qr_queue endpoint semantics) ---
        if entry_id:
            # 1) push-уведомление уже отправлено в impl (worker-тред).

            # 2) TV-табло — только network-отправка собранного payload.
            if payload.get("display_message"):
                try:
                    manager = get_display_manager()
                    await manager.broadcast_patient_call_data(
                        payload["display_message"]
                    )
                except Exception as e:  # noqa: BLE001 — non-blocking
                    logger.warning("GraphQL callNext: display broadcast failed: %s", e)

            # 3) админский WS /ws/queue
            try:
                from app.ws.queue_ws import broadcast_queue_update

                broadcast_day = payload.get("broadcast_day")
                # QD-2C (Codex round-24 P2): routing-комнаты выбранной
                # очереди (посчитаны в impl при живой сессии) — broadcast
                # в КАЖДУЮ; fallback (нет очереди в payload) — прежняя
                # комната вызвавшего.
                departments = payload.get("broadcast_departments") or [
                    f"specialist_{doctor_id}"
                ]
                for _dept in departments:
                    broadcast_queue_update(
                        department=_dept,
                        date=(
                            broadcast_day.strftime("%Y-%m-%d")
                            if broadcast_day
                            else None
                        ),
                        event_type="queue_update",
                        data={"action": "call_next", "entry_id": entry_id},
                    )
            except Exception as e:  # noqa: BLE001 — non-blocking
                logger.warning("GraphQL callNext: queue WS broadcast failed: %s", e)

        return QueueMutationResponse(
            success=True,
            message=(
                f"Вызван пациент под номером {entry_snapshot.number}"
                if entry_snapshot
                else (payload.get("message") or "Пациент вызван")
            ),
            queue_entry=entry_snapshot,
        )

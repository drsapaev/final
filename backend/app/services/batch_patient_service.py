"""
Сервис для batch-операций с записями пациента.

Решает проблему UI Row ↔ API Entry mismatch:
- UI показывает пациента как одну строку
- API оперирует множеством entries (OnlineQueueEntry, Visit, Appointment)

Этот сервис обеспечивает атомарные операции над всеми записями пациента за день.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from datetime import date as date_type
from typing import Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Query, Session

from app.crud.queue_owner_policy import (
    eligible_real_doctor,
    owner_configuration_error,
)
from app.crud.queue_resource_routing import (
    resolve_tag_resource,
    tag_routes_to_resource,
)
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.service import Service
from app.models.visit import Visit
from app.services.patient_subject_lock import (
    PatientSubjectLockError,
    lock_patient_subject,
)
from app.services.queue_call_authorization import (
    QueueCallAuthorizationError,
    authorize_queue_call_by_user_id,
)
from app.services.queue_domain_service import QueueDomainService
from app.services.queue_service import get_queue_service
from app.services.queue_status import is_terminal_queue
from app.services.service_mapping import (
    get_default_service_by_specialty,
    normalize_service_code,
    normalize_specialty,
)
from app.services.visit_completion_evidence import RepeatEvidenceBusy

logger = logging.getLogger(__name__)

EntryActionType = Literal["online_queue", "visit"]


# ============================================================================
# SCHEMAS
# ============================================================================


class EntryAction(BaseModel):
    """Действие над одной записью в batch-операции"""

    id: int | None = None  # None для создания новой
    entry_type: EntryActionType | None = None
    action: Literal["update", "cancel", "create"]

    # Для update/create:
    service_id: int | None = None
    service_code: str | None = None
    doctor_id: int | None = None
    specialty: str | None = None
    status: str | None = None

    # Для cancel:
    reason: str | None = None


class CommonUpdates(BaseModel):
    """Общие обновления для всех записей пациента"""

    payment_type: str | None = None
    discount_mode: str | None = None
    approval_status: str | None = None
    notes: str | None = None


class BatchUpdateRequest(BaseModel):
    """Запрос на batch-обновление записей пациента"""

    entries: list[EntryAction] = Field(default_factory=list)
    common_updates: CommonUpdates | None = None


class EntryResult(BaseModel):
    """Результат операции над одной записью"""

    id: int
    status: Literal["updated", "cancelled", "created", "error"]
    error: str | None = None
    error_code: str | None = None


class BatchUpdateResponse(BaseModel):
    """Ответ на batch-обновление"""

    success: bool
    patient_id: int
    date: str
    updated_entries: list[EntryResult]
    aggregated_row: dict[str, Any] | None = None
    error: str | None = None
    error_code: str | None = None


# ============================================================================
# SERVICE
# ============================================================================


class BatchPatientService:
    """
    Сервис для атомарных batch-операций с записями пациента.

    Гарантирует:
    - Атомарность: все или ничего
    - Консистентность: проверка бизнес-правил
    - Изоляция: транзакционность
    """

    def __init__(self, db: Session):
        self.db = db
        # QF-1: operator attribution thread — set by batch_update from the
        # endpoint's authenticated user (was a latent always-None getattr).
        self._actor_user_id: int | None = None

    def get_patient_entries_for_date(
        self, patient_id: int, target_date: date_type
    ) -> dict[str, Any]:
        """
        Получает все записи пациента на указанную дату.

        Returns:
            Dict с entries из разных источников:
            - online_queue_entries: List[OnlineQueueEntry]
            - visits: List[Visit]
            - aggregated: Dict с агрегированными данными
        """
        result = {
            "patient_id": patient_id,
            "date": str(target_date),
            "online_queue_entries": [],
            "visits": [],
            "aggregated": {},
        }

        # Получаем OnlineQueueEntry
        online_entries = (
            self.db.query(OnlineQueueEntry)
            .filter(
                OnlineQueueEntry.patient_id == patient_id,
                OnlineQueueEntry.status.notin_(["cancelled", "completed"]),
            )
            .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
            .filter(DailyQueue.day == target_date)
            .all()
        )

        result["online_queue_entries"] = online_entries

        # Получаем Visit записи
        visits = (
            self.db.query(Visit)
            .filter(
                Visit.patient_id == patient_id,
                Visit.visit_date == target_date,
                Visit.status.notin_(["cancelled"]),
            )
            .all()
        )

        result["visits"] = visits

        # Агрегируем данные
        result["aggregated"] = self._aggregate_entries(
            online_entries, visits, patient_id
        )

        return result

    def batch_update(
        self,
        patient_id: int,
        target_date: date_type,
        request: BatchUpdateRequest,
        *,
        actor_user_id: int | None = None,
        confirmation_bearer=None,
    ) -> BatchUpdateResponse:
        """
        Выполняет batch-обновление записей пациента.

        Атомарная операция: если хотя бы одно действие не удалось,
        все изменения откатываются.

        QF-1 (operator attribution): the endpoint threads the authenticated
        user; _update_entry attributes called/served transitions and the
        visit branches (_BatchActor) finally get a real actor instead of
        the latent always-None _actor_user_id.
        """
        from app.services.profile_contact_security import (
            ProfileBearerInvalid,
            check_bearer_expiry,
        )
        from app.services.staff_confirmation_guard import (
            lock_staff_confirmation_actor,
            lock_staff_confirmation_subjects,
        )

        # Resolve and lock every potentially confirmed Visit before any batch
        # mutation. Entry IDs may overlap across tables; keep the established
        # ambiguity handling and never infer a Visit from an online entry.
        confirmation_actions = [
            a
            for a in request.entries
            if a.action == "update"
            and a.status == "confirmed"
            and a.entry_type != "online_queue"
        ]
        if confirmation_actions:
            if (
                confirmation_bearer is None
                or confirmation_bearer.user_id != actor_user_id
            ):
                raise HTTPException(status_code=401, detail="Сеанс недоступен")
            lock_staff_confirmation_actor(self.db, confirmation_bearer)
            visit_ids = []
            for action in confirmation_actions:
                kind, target, error = self._resolve_existing_entry_target(
                    patient_id=patient_id, target_date=target_date, action=action
                )
                if error is None and kind == "visit":
                    visit_ids.append(target.id)
            if visit_ids:
                lock_staff_confirmation_subjects(
                    self.db,
                    bearer=confirmation_bearer,
                    visit_ids=visit_ids,
                    patient_id=patient_id,
                )
        self._actor_user_id = actor_user_id
        results: list[EntryResult] = []

        try:
            if request.common_updates and request.common_updates.discount_mode:
                self._lock_common_discount_visits(
                    patient_id, target_date, request.common_updates.discount_mode
                )

            # Обрабатываем каждое действие
            for entry_action in request.entries:
                try:
                    if entry_action.action == "cancel":
                        result = self._cancel_entry(
                            patient_id, target_date, entry_action
                        )
                    elif entry_action.action == "update":
                        result = self._update_entry(
                            patient_id, target_date, entry_action
                        )
                    elif entry_action.action == "create":
                        result = self._create_entry(
                            patient_id, target_date, entry_action
                        )
                    else:
                        result = EntryResult(
                            id=entry_action.id or 0,
                            status="error",
                            error=f"Unknown action: {entry_action.action}",
                        )
                    results.append(result)
                except (DBAPIError, RepeatEvidenceBusy):
                    # A failed database transaction must not be reused for
                    # later batch items or expose SQL/clinical values.
                    raise
                except Exception as e:
                    logger.error(f"Error processing entry {entry_action.id}: {e}")
                    results.append(
                        EntryResult(
                            id=entry_action.id or 0, status="error", error=str(e)
                        )
                    )

            # Применяем общие обновления ко всем оставшимся записям
            if request.common_updates:
                self._apply_common_updates(
                    patient_id, target_date, request.common_updates
                )

            # Проверяем, есть ли ошибки
            has_errors = any(r.status == "error" for r in results)

            if has_errors:
                # Откатываем транзакцию
                self.db.rollback()
                # Find the first error code for the top-level response
                first_error_code = next(
                    (r.error_code for r in results if r.error_code), None
                )
                return BatchUpdateResponse(
                    success=False,
                    patient_id=patient_id,
                    date=str(target_date),
                    updated_entries=results,
                    error="One or more operations failed",
                    error_code=first_error_code,
                )

            # Коммитим транзакцию
            if confirmation_actions:
                check_bearer_expiry(confirmation_bearer)
            self.db.commit()

            # Получаем обновлённые агрегированные данные
            updated_data = self.get_patient_entries_for_date(patient_id, target_date)

            return BatchUpdateResponse(
                success=True,
                patient_id=patient_id,
                date=str(target_date),
                updated_entries=results,
                aggregated_row=updated_data.get("aggregated"),
            )

        except ProfileBearerInvalid:
            self.db.rollback()
            raise HTTPException(status_code=401, detail="Сеанс недоступен") from None
        except PatientSubjectLockError as exc:
            self.db.rollback()
            raise HTTPException(
                status_code=exc.status_code, detail=exc.detail
            ) from None
        except HTTPException:
            self.db.rollback()
            raise
        except RepeatEvidenceBusy:
            self.db.rollback()
            raise
        except DBAPIError as exc:
            self.db.rollback()
            code = getattr(exc.orig, "sqlstate", None) or getattr(
                exc.orig, "pgcode", None
            )
            if code in {"40P01", "55P03"} or getattr(
                exc.orig, "sqlite_errorcode", None
            ) in {5, 6}:
                raise HTTPException(
                    status_code=409, detail="Запись занята, повторите запрос"
                ) from None
            raise
        except Exception as e:
            logger.error(f"Batch update failed for patient {patient_id}: {e}")
            self.db.rollback()
            return BatchUpdateResponse(
                success=False,
                patient_id=patient_id,
                date=str(target_date),
                updated_entries=results,
                error=str(e),
            )

    def _cancel_entry(
        self,
        patient_id: int,
        target_date: date_type,
        action: EntryAction,
    ) -> EntryResult:
        """Отменяет запись"""
        if not action.id:
            return EntryResult(id=0, status="error", error="ID required for cancel")

        # Resolve within patient/date before mutating to avoid id collisions.
        entry_type, target, error = self._resolve_existing_entry_target(
            patient_id=patient_id,
            target_date=target_date,
            action=action,
        )
        if error:
            if isinstance(error, dict):
                return EntryResult(
                    id=action.id,
                    status="error",
                    error=error["message"],
                    error_code=error.get("code"),
                )
            return EntryResult(id=action.id, status="error", error=error)

        if entry_type == "online_queue":
            entry = target
            # P2-2 (post-merge stabilization): reject cancel on terminal
            # queue entries. A cancelled/served/no_show entry is already
            # in a final state — silently "cancelling" it again returns
            # success='cancelled' which misleads the caller into thinking
            # a real mutation happened. Return an explicit error instead.
            if is_terminal_queue(entry.status):
                return EntryResult(
                    id=action.id,
                    status="error",
                    error_code="entry_already_terminal",
                    error=(
                        f"Queue entry {action.id} is in terminal status "
                        f"'{entry.status}' and cannot be cancelled again."
                    ),
                )
            entry.status = "cancelled"
            entry.cancel_reason = action.reason
            return EntryResult(id=action.id, status="cancelled")

        if entry_type == "visit":
            visit = target
            # Issue #06 Phase 3 (Gate D): delegate to VisitLifecycleService
            # with commit=False to preserve batch atomicity.
            #
            # Original semantics: _cancel_entry does NOT commit — it only
            # mutates the ORM object. The batch process() method commits
            # ONCE at the end (line 245) or rolls back on exception (line 260).
            #
            # Migration: use commit=False so the service stages the mutation
            # without committing. The batch's single commit at the end will
            # persist ALL staged mutations atomically.
            from app.services.visit_lifecycle_service import VisitLifecycleService

            # Create a lightweight user-like object for audit logging.
            class _BatchActor:
                def __init__(self, user_id: int | None) -> None:
                    self.id = user_id or 0

            VisitLifecycleService(self.db).cancel_visit(
                visit_id=visit.id,
                current_user=_BatchActor(getattr(self, "_actor_user_id", None)),
                reason=f"Batch cancel: {action.reason or 'no reason provided'}",
                commit=False,  # CRITICAL: do not commit — batch owns the transaction
            )
            return EntryResult(id=action.id, status="cancelled")

        return EntryResult(id=action.id, status="error", error="Entry not found")

    def _update_entry(
        self,
        patient_id: int,
        target_date: date_type,
        action: EntryAction,
    ) -> EntryResult:
        """Обновляет запись"""
        if not action.id:
            return EntryResult(id=0, status="error", error="ID required for update")

        # Resolve within patient/date before mutating to avoid id collisions.
        entry_type, target, error = self._resolve_existing_entry_target(
            patient_id=patient_id,
            target_date=target_date,
            action=action,
        )
        if error:
            if isinstance(error, dict):
                return EntryResult(
                    id=action.id,
                    status="error",
                    error=error["message"],
                    error_code=error.get("code"),
                )
            return EntryResult(id=action.id, status="error", error=error)

        if entry_type == "online_queue":
            entry = target
            if action.status and action.status.strip().casefold() == "called":
                if action.status != "called":
                    return EntryResult(
                        id=action.id,
                        status="error",
                        error_code="invalid_status",
                        error="Invalid queue status.",
                    )
                try:
                    authorize_queue_call_by_user_id(
                        self.db,
                        actor_user_id=self._actor_user_id,
                        queue=entry.queue,
                        resource_allowed_roles=("Admin", "Registrar"),
                    )
                except QueueCallAuthorizationError:
                    return EntryResult(
                        id=action.id,
                        status="error",
                        error_code="queue_call_forbidden",
                        error="Only the owning doctor can call patients from this queue.",
                    )
            # P2-2 (post-merge stabilization): reject update on terminal
            # queue entries. Before this check, _find_online_queue_entry_for_action
            # returned cancelled/served/no_show entries (no status filter),
            # and _update_entry directly set entry.status = action.status,
            # RESURRECTING terminal queue entries. This violated the
            # invariant: terminal queue statuses must not be silently
            # regressed by a batch update.
            #
            # Note: we reject ANY update on a terminal entry, even a
            # non-status field update (service_id, service_code), because
            # a terminal entry is immutable by definition — its audit
            # trail must be preserved.
            if is_terminal_queue(entry.status):
                return EntryResult(
                    id=action.id,
                    status="error",
                    error_code="entry_already_terminal",
                    error=(
                        f"Queue entry {action.id} is in terminal status "
                        f"'{entry.status}' and cannot be updated."
                    ),
                )
            if action.service_id:
                entry.service_id = action.service_id
            if action.service_code:
                entry.service_code = action.service_code
            if action.status:
                entry.status = action.status
                # QF-1 (operator attribution, Codex round-2 P1): a batch
                # update can set status="called" (documented example) —
                # the operator who made that call must be attributed, or
                # real registrar actions would leave durable NULLs.
                # "served" gets the same treatment for symmetry. None
                # (unknown actor) keeps NULL — never fabricated.
                changed_at = datetime.now(UTC)
                if action.status == "called":
                    entry.called_at = changed_at
                    entry.called_by_user_id = self._actor_user_id
                elif action.status == "served":
                    entry.served_at = changed_at
                    entry.served_by_user_id = self._actor_user_id
            return EntryResult(id=action.id, status="updated")

        if entry_type == "visit":
            visit = target
            if action.doctor_id:
                visit.doctor_id = action.doctor_id
            if action.status:
                # Issue #06 Phase 3 (Gate D): delegate status mutation to
                # VisitLifecycleService with commit=False to preserve
                # batch atomicity.
                #
                # The batch update action can specify an arbitrary target
                # status. The state machine validates the transition — if
                # the transition is invalid (e.g. closed → open), the
                # service raises 409 and the batch item is recorded as
                # an error (the caller catches the exception).
                from app.services.visit_lifecycle_service import VisitLifecycleService

                class _BatchActor:
                    def __init__(self, user_id: int | None) -> None:
                        self.id = user_id or 0

                try:
                    VisitLifecycleService(self.db).transition_status(
                        visit_id=visit.id,
                        target_status=action.status,
                        current_user=_BatchActor(getattr(self, "_actor_user_id", None)),
                        commit=False,  # CRITICAL: batch owns the transaction
                    )
                except (DBAPIError, RepeatEvidenceBusy):
                    raise
                except Exception as exc:
                    # State machine rejected the transition — record as
                    # error but do NOT raise (batch continues with other items).
                    return EntryResult(
                        id=action.id,
                        status="error",
                        error=f"Invalid status transition: {exc}",
                    )
            return EntryResult(id=action.id, status="updated")

        return EntryResult(id=action.id, status="error", error="Entry not found")

    def _resolve_existing_entry_target(
        self,
        patient_id: int,
        target_date: date_type,
        action: EntryAction,
    ) -> tuple[EntryActionType | None, Any | None, str | None]:
        entry = self._find_online_queue_entry_for_action(
            patient_id=patient_id,
            target_date=target_date,
            action=action,
        )
        visit = self._find_visit_for_action(
            patient_id=patient_id,
            target_date=target_date,
            action=action,
        )

        if action.entry_type == "online_queue":
            if entry:
                return "online_queue", entry, None
            return None, None, "Entry not found"

        if action.entry_type == "visit":
            if visit:
                return "visit", visit, None
            return None, None, "Entry not found"

        if entry and visit:
            return (
                None,
                None,
                {
                    "code": "ambiguous_entry_id",
                    "message": "Ambiguous entry id; include entry_type",
                },
            )
        if entry:
            return "online_queue", entry, None
        if visit:
            return "visit", visit, None
        return None, None, {"code": "entry_not_found", "message": "Entry not found"}

    def _find_online_queue_entry_for_action(
        self,
        patient_id: int,
        target_date: date_type,
        action: EntryAction,
    ) -> OnlineQueueEntry | None:
        query = (
            self.db.query(OnlineQueueEntry)
            .filter(
                OnlineQueueEntry.id == action.id,
                OnlineQueueEntry.patient_id == patient_id,
            )
            .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
            .filter(
                DailyQueue.day == target_date,
            )
        )
        if action.status == "called":
            query = query.populate_existing().with_for_update(of=OnlineQueueEntry)
        return query.first()

    def _find_visit_for_action(
        self,
        patient_id: int,
        target_date: date_type,
        action: EntryAction,
    ) -> Visit | None:
        return (
            self.db.query(Visit)
            .filter(
                Visit.id == action.id,
                Visit.patient_id == patient_id,
                Visit.visit_date == target_date,
            )
            .first()
        )

    def _create_entry(
        self, patient_id: int, target_date: date_type, action: EntryAction
    ) -> EntryResult:
        """Создаёт новую запись"""
        try:
            patient = self._get_patient_or_raise(patient_id)
            service = self._resolve_create_action_service(action)
            queue_tag = self._resolve_create_action_queue_tag(
                action=action,
                service=service,
            )
            daily_queue = self._resolve_create_action_daily_queue(
                action=action,
                target_date=target_date,
                queue_tag=queue_tag,
                service=service,
            )
            service_codes = self._build_create_action_service_codes(
                action=action,
                service=service,
            )
            services_payload = self._build_create_action_services_payload(
                service=service,
                service_codes=service_codes,
            )

            created_entry = QueueDomainService(self.db).allocate_ticket(
                allocation_mode="create_entry",
                daily_queue=daily_queue,
                patient_id=patient.id,
                patient_name=patient.short_name(),
                phone=patient.phone,
                source="batch_update",
                status="waiting",
                services=services_payload,
                service_codes=service_codes,
                auto_number=True,
                commit=False,
            )

            return EntryResult(id=created_entry.id, status="created")
        except DBAPIError:
            raise
        except Exception as e:
            logger.error(f"Failed to create entry: {e}")
            return EntryResult(id=0, status="error", error=str(e))

    def _get_patient_or_raise(self, patient_id: int) -> Patient:
        patient = self.db.query(Patient).filter(Patient.id == patient_id).first()
        if not patient:
            raise ValueError(f"Пациент с ID {patient_id} не найден")
        return patient

    def _resolve_create_action_service(self, action: EntryAction) -> Service | None:
        service = None

        if action.service_id:
            service = (
                self.db.query(Service).filter(Service.id == action.service_id).first()
            )

        if service is None and action.service_code:
            normalized_code = normalize_service_code(action.service_code)
            candidate_codes = {
                code for code in {action.service_code, normalized_code} if code
            }
            service = (
                self.db.query(Service)
                .filter(
                    or_(
                        Service.service_code.in_(candidate_codes),
                        Service.code.in_(candidate_codes),
                    )
                )
                .first()
            )

        if service is None and action.specialty:
            default_service = get_default_service_by_specialty(
                self.db, action.specialty
            )
            if default_service:
                service = (
                    self.db.query(Service)
                    .filter(Service.id == default_service["id"])
                    .first()
                )

        return service

    def _resolve_create_action_queue_tag(
        self,
        *,
        action: EntryAction,
        service: Service | None,
    ) -> str:
        if service and service.queue_tag:
            return service.queue_tag

        normalized_specialty = normalize_specialty(action.specialty or "")
        if normalized_specialty:
            return normalized_specialty

        raise ValueError(
            "Не удалось определить queue_tag для create-action "
            "(ожидались service_id, service_code или specialty)"
        )

    def _resolve_create_action_daily_queue(
        self,
        *,
        action: EntryAction,
        target_date: date_type,
        queue_tag: str,
        service: Service | None,
    ) -> DailyQueue:
        queue_service = get_queue_service()

        # Review round 4 (P2): the RESOURCE path is decided FIRST. The
        # canonical get_or_create_daily_queue ignores specialist_id
        # entirely when the tag routes on the resource axis (an existing
        # resource-owned (day, tag) surface, or an ACTIVE registry row) —
        # so a stale service.doctor_id (a deactivated/synthetic doctor
        # left on a lab service) or an unnecessary action.doctor_id must
        # NOT fail the operation on a doctor that never owns the queue.
        # The doctor eligibility contract below applies only when the
        # resulting queue is actually DOCTOR-owned.
        routes_to_resource = queue_tag and (
            tag_routes_to_resource(self.db, queue_tag, target_date) is not None
            or resolve_tag_resource(self.db, queue_tag) is not None
        )
        if routes_to_resource:
            return queue_service.get_or_create_daily_queue(
                self.db,
                day=target_date,
                specialist_id=None,
                queue_tag=queue_tag,
            )

        explicit_specialist_id = action.doctor_id or getattr(service, "doctor_id", None)
        if explicit_specialist_id:
            # QD-2E (PR review thread 3995711803, P2): явный источник
            # назначения (action.doctor_id / service.doctor_id) проходит
            # тот же ОБЩИЙ контракт пригодности ДО создания очереди —
            # непригодный явный врач (неактивный Doctor, отсутствующий/
            # неактивный User, внутренний Resource) не строит
            # doctor-owned очередь, которой некому управлять; отказ
            # происходит до любых записей (без сирот queue-entry/визита).
            if not eligible_real_doctor(self.db, int(explicit_specialist_id)):
                raise owner_configuration_error(
                    queue_tag=queue_tag,
                    detail=(
                        f"explicit doctor id={int(explicit_specialist_id)} is "
                        "not an eligible real owner (inactive doctor, "
                        "missing/inactive user link, an internal resource "
                        "account or an incomplete profile) — the batch "
                        "create-action fails closed before any queue row "
                        "is written"
                    ),
                )
            return queue_service.get_or_create_daily_queue(
                self.db,
                day=target_date,
                specialist_id=explicit_specialist_id,
                queue_tag=queue_tag,
            )

        # QD-2E surface-reuse ruling (PR review thread 3995689410, P1 —
        # the FINAL business decision): the owner of a NEW record is
        # NEVER derived from the existence of queues with the same
        # queue_tag/day. The former block returned the single existing
        # (day, tag) queue as this patient's queue — adopting a foreign
        # doctor's surface — and raised on multiple doctor queues of one
        # tag (which is NOT an error per se: PR-26 keeps them separate).
        # The owner comes from the action/service contract above or from
        # the resolver's shared contracts (registry resource axis / the
        # tag's single service doctor / the specialty fallback); anything
        # else is the D-08 configuration error.
        resolved_specialist_id = self._resolve_create_action_specialist_id(
            action=action,
            queue_tag=queue_tag,
            service=service,
        )
        return queue_service.get_or_create_daily_queue(
            self.db,
            day=target_date,
            specialist_id=resolved_specialist_id,
            queue_tag=queue_tag,
        )

    def _resolve_create_action_specialist_id(
        self,
        *,
        action: EntryAction,
        queue_tag: str,
        service: Service | None,
    ) -> int | None:
        """Владелец-врач для create-action или None для тега реестра.

        QD-2C runtime switch: тег со строкой в queue_resources (сиды
        0059 — lab/ecg) — докторлесс: возвращаем None, очередь создаёт
        get_or_create_daily_queue на ресурсной оси (см.
        queue_svc/_operations.py).

        QD-2E (RQ-15.b): для остальных тегов порядок — единственный
        врач услуг → специальность → конфигурационная ошибка.
        Маппинг ``_BATCH_CREATE_RESOURCE_MAPPING`` (fallback на
        general_resource для general/cardiology_common/dermatology/
        procedures) УДАЛЁН: неизвестный владелец = явная ошибка
        конфигурации (D-08), а не тихий маршрут на синтетика."""
        # QD-2C: тег реестра — ресурсная ось, врач не нужен
        if resolve_tag_resource(self.db, queue_tag) is not None:
            return None
        service_doctor_ids = [
            doctor_id
            for (doctor_id,) in (
                self.db.query(Service.doctor_id)
                .filter(
                    Service.active == True,
                    Service.queue_tag == queue_tag,
                    Service.doctor_id.isnot(None),
                )
                .distinct()
                .all()
            )
            if doctor_id is not None
        ]
        if len(service_doctor_ids) == 1:
            # QD-2E (PR review thread 3995711803, P2): единый врач услуг
            # обязан быть пригодным реальным владельцем — ОБЩИЙ контракт
            # eligible_real_doctor (активный Doctor + связанный активный
            # User + не внутренний Resource), как во всех прочих путях
            # owner-resolution. Стухшая привязка услуги к врачу не строит
            # тихую очередь, которой никто не может управлять (D-08).
            candidate_id = int(service_doctor_ids[0])
            if not eligible_real_doctor(self.db, candidate_id):
                raise owner_configuration_error(
                    queue_tag=queue_tag,
                    detail=(
                        f"the tag's single service doctor id={candidate_id} "
                        "is not an eligible real owner (inactive doctor, "
                        "missing/inactive user link or an internal "
                        "resource account) — a stale catalog assignment "
                        "fails closed"
                    ),
                )
            return candidate_id
        if len(service_doctor_ids) > 1:
            raise ValueError(
                "Неоднозначный владелец очереди по услугам " f"(queue_tag={queue_tag})"
            )

        specialty_candidates = {
            candidate.lower()
            for candidate in {
                action.specialty or "",
                normalize_specialty(action.specialty or ""),
                queue_tag,
                getattr(service, "queue_tag", "") or "",
            }
            if candidate
        }
        matching_doctors = [
            doctor
            for doctor in self.db.query(Doctor).filter(Doctor.active == True).all()
            # QD-2E (PR review thread 3995711803, P2): specialty-fallback
            # применяет ПОЛНЫЙ общий контракт пригодности, а не его часть:
            # раньше is_internal_resource_doctor отсеивал только
            # внутренние аккаунты и возвращал False при отсутствии User —
            # активный Doctor с неактивным/отсутствующим User молча
            # становился владельцем очереди, которой некому управлять.
            # eligible_real_doctor — тот же shared-предикат, что и во всех
            # новых owner-resolution путях (D-08: синтетики недостижимы
            # и через specialty-матчинг, каким бы путём он ни шёл).
            if eligible_real_doctor(self.db, doctor.id)
            and (
                (doctor.specialty or "").strip().lower() in specialty_candidates
                or normalize_specialty((doctor.specialty or "").strip())
                in specialty_candidates
            )
        ]

        if len(matching_doctors) == 1:
            return int(matching_doctors[0].id)
        if len(matching_doctors) > 1:
            raise ValueError(
                "Неоднозначный врач для create-action "
                f"(queue_tag={queue_tag}, specialty={action.specialty})"
            )

        # QD-2E (RQ-15.b): fail-closed — нет реестра, нет врача услуг,
        # нет врача специальности. Раньше здесь молча вставал
        # general_resource-синтетик; теперь это явная конфигурационная
        # ошибка (D-08): оператор решает (assign_doctor / retag_resource
        # / disable_service по operator map).
        raise owner_configuration_error(queue_tag=queue_tag)

    def _build_create_action_service_codes(
        self,
        *,
        action: EntryAction,
        service: Service | None,
    ) -> list[str] | None:
        if action.service_code:
            normalized_code = normalize_service_code(action.service_code)
            return [normalized_code] if normalized_code else [action.service_code]

        if service:
            service_code = service.service_code or service.code
            if service_code:
                normalized_code = normalize_service_code(service_code)
                return [normalized_code] if normalized_code else [service_code]

        return None

    def _build_create_action_services_payload(
        self,
        *,
        service: Service | None,
        service_codes: list[str] | None,
    ) -> list[dict[str, Any]] | None:
        if not service:
            return None

        code = None
        if service_codes:
            code = service_codes[0]
        elif service.service_code or service.code:
            code = normalize_service_code(service.service_code or service.code)

        return [
            {
                "id": service.id,
                "code": code,
                "name": service.name,
                "price": float(service.price) if service.price else 0,
            }
        ]

    def _common_visit_query(
        self, patient_id: int, target_date: date_type
    ) -> Query[Visit]:
        return self.db.query(Visit).filter(
            Visit.patient_id == patient_id,
            Visit.visit_date == target_date,
            Visit.status.notin_(["cancelled"]),
        )

    def _lock_common_discount_visits(
        self, patient_id: int, target_date: date_type, requested_mode: str
    ) -> None:
        """Reserve the patient and affected visits before any batch changes."""
        mode = requested_mode.strip().casefold()
        if mode in {"all_free", "benefit"}:
            raise HTTPException(
                status_code=409, detail="Для этого режима скидки требуется согласование"
            )
        if not lock_patient_subject(self.db, patient_id):
            raise HTTPException(status_code=409, detail="Карточка пациента недоступна")
        current_modes = (
            self._common_visit_query(patient_id, target_date)
            .with_entities(Visit.discount_mode)
            .order_by(Visit.id)
            .with_for_update(of=Visit, nowait=True)
            .all()
        )
        if any(
            (current_mode or "").strip().casefold() == "all_free"
            for (current_mode,) in current_modes
        ):
            raise HTTPException(
                status_code=409,
                detail="Скидка визита All Free защищена заявкой на согласование",
            )

    def _apply_common_updates(
        self, patient_id: int, target_date: date_type, updates: CommonUpdates
    ) -> None:
        """Применяет общие обновления ко всем записям пациента за день"""
        # Обновляем OnlineQueueEntry
        entries = (
            self.db.query(OnlineQueueEntry)
            .filter(
                OnlineQueueEntry.patient_id == patient_id,
                OnlineQueueEntry.status.notin_(["cancelled", "completed"]),
            )
            .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
            .filter(DailyQueue.day == target_date)
            .all()
        )

        for entry in entries:
            if updates.notes:
                entry.notes = updates.notes

        # Обновляем Visit записи
        visits = self._common_visit_query(patient_id, target_date).all()

        for visit in visits:
            if updates.payment_type:
                visit.payment_type = updates.payment_type
            if updates.discount_mode:
                visit.discount_mode = updates.discount_mode
            if updates.notes:
                visit.notes = updates.notes

    def _aggregate_entries(
        self,
        online_entries: list[OnlineQueueEntry],
        visits: list[Visit],
        patient_id: int,
    ) -> dict[str, Any]:
        """Агрегирует данные из разных источников в единую структуру"""
        # Получаем данные пациента
        patient = self.db.query(Patient).filter(Patient.id == patient_id).first()

        services = []
        queue_numbers = []
        total_cost = 0

        # Собираем данные из OnlineQueueEntry
        for entry in online_entries:
            legacy_service_code = getattr(entry, "service_code", None)
            if legacy_service_code:
                services.append(legacy_service_code)
            elif entry.service_codes:
                services.extend(code for code in entry.service_codes if code)

            queue_tag = getattr(entry, "queue_tag", None)
            if queue_tag is None and getattr(entry, "queue", None):
                queue_tag = entry.queue.queue_tag
            queue_numbers.append(
                {
                    "id": entry.id,
                    "number": entry.number,
                    "queue_tag": queue_tag,
                    "status": entry.status,
                    "queue_time": (
                        entry.queue_time.isoformat() if entry.queue_time else None
                    ),  # ⭐ FIX 13
                }
            )

        # Собираем данные из Visit
        for visit in visits:
            if hasattr(visit, "service") and visit.service:
                services.append(
                    visit.service.code
                    if hasattr(visit.service, "code")
                    else str(visit.service_id)
                )
            if hasattr(visit, "cost") and visit.cost:
                total_cost += visit.cost

        return {
            "patient_id": patient_id,
            "patient_fio": (patient.short_name() if patient else ""),
            "patient_phone": patient.phone if patient else "",
            "services": list(set(services)),  # Unique
            "queue_numbers": queue_numbers,
            "total_cost": total_cost,
            "entry_count": len(online_entries) + len(visits),
        }


# Factory function
def get_batch_patient_service(db: Session) -> BatchPatientService:
    """Получить экземпляр BatchPatientService"""
    return BatchPatientService(db)

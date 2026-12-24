# app/api/v1/endpoints/visits.py
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import time
from datetime import UTC, date, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, StrictBool, field_validator
from sqlalchemy import Table, or_, select, text, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api.deps import get_db, require_active_roles, require_roles
from app.core.config import settings
from app.core.roles import (
    DOCTOR_FAMILY_GATE_ROLES,
    is_doctor_role_spelling,
    normalize_role_value,
)
from app.models.audit import AuditLog
from app.models.clinic import Doctor
from app.models.user import User
from app.models.visit import Visit
from app.services.derma_history_projection import resync_derma_history_for_visits
from app.services.patient_access_audit import (
    _build_patient_access_entry,
    log_patient_access,
    log_patient_access_many,
)
from app.services.profile_contact_security import (
    ProfileBearerContext,
    ProfileBearerInvalid,
    capture_profile_bearer,
    check_bearer_expiry,
    check_profile_bearer,
)
from app.services.visit_state_checks import (
    ACCEPTED_VISIT_STATUSES,
    RESCHEDULE_VISIT_ROLES,
    force_reopen_target_allowed,
    is_valid_visit_transition,
    visit_reschedule_conflict,
)
from app.services.visits_api_service import VisitsApiService

router = APIRouter()
# Alias router for the mobile-client (Android) contract paths. Mounted in
# api.py AFTER visit_confirmation_router so the static GET /visits/info/{token}
# keeps winning by registration order over the parametric detail alias below.
alias_router = APIRouter()
logger = logging.getLogger(__name__)
# RBAC unification (D-3): admit the whole doctor family, not only the exact
# "Doctor" spelling — legacy doctor accounts (cardio/derma/dentist/...) must
# get the same treatment EMR v2 and the specialist panels already give them.
VISIT_READ_ROLES = (
    "Admin",
    "Registrar",
    *DOCTOR_FAMILY_GATE_ROLES,
    "Cashier",
    "Lab",
)


# Pydantic fallbacks (если полноценные схемы уже есть в app.schemas, в следующих шагах заменим)
class VisitCreate(BaseModel):
    patient_id: int | None = None
    doctor_id: int | None = None
    notes: str | None = None
    planned_date: date | None = None  # <-- новая поддержка
    department: str | None = None
    source: str | None = Field(default="desk", max_length=20)


class VisitOut(BaseModel):
    id: int
    patient_id: int | None = None
    doctor_id: int | None = None
    status: str
    created_at: datetime | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    notes: str | None = None
    planned_date: date | None = None  # <-- новая поддержка
    source: str | None = None
    patient_name: str | None = None
    patient_fio: str | None = None
    patient_phone: str | None = None
    patient_birth_year: int | None = None
    birth_year: int | None = None
    address: str | None = None
    patient: dict[str, Any] | None = None
    doctor_name: str | None = None
    room: str | None = None
    doctor: dict[str, Any] | None = None


def _visit_read_model(row: dict[str, Any]) -> VisitOut:
    # The persisted column is visit_date; the public read contract already
    # calls it planned_date. Keep legacy rows that lack the canonical column.
    return VisitOut.model_validate(
        {**row, "planned_date": row.get("visit_date", row.get("planned_date"))}
    )


class VisitServiceIn(BaseModel):
    code: str | None = Field(default=None, max_length=32)
    name: str = Field(max_length=255)
    price: float = 0.0
    qty: int = 1


class RepeatConsultationAttestation(BaseModel):
    doctor_user_id: int = Field(gt=0, strict=True)
    reviewed_record: StrictBool
    expected_generation: int = Field(gt=0, strict=True)
    review_expires_at: int = Field(gt=0, strict=True)
    token: str

    @field_validator("reviewed_record")
    @classmethod
    def require_review(cls, value: bool) -> bool:
        if value is not True:
            raise ValueError("Требуется подтвердить проверку исторического приёма")
        return value


class RepeatConsultationAttestationResponse(BaseModel):
    success: bool
    visit_id: int


class RepeatConsultationReviewRequest(BaseModel):
    doctor_user_id: int = Field(gt=0, strict=True)


class RepeatConsultationReviewResponse(BaseModel):
    visit_id: int
    patient_id: int
    doctor_id: int | None
    current_doctor_user_id: int | None
    doctor_user_id: int
    visit_date: date | None
    status: str
    evidence_generation: int
    review_expires_at: int
    token: str


class VisitServiceOut(BaseModel):
    """Row-level visit service. Exposes service_id (catalog Service.id) —
    mobile-contract gap #8: the Android client re-books via the batch
    queue-registration endpoint, which needs the catalog id, not the
    visit-service row id. Additive fields are backward-compatible for
    existing web consumers."""

    id: int
    visit_id: int
    service_id: int
    code: str | None = None
    name: str
    price: float = 0.0
    qty: int = 1
    created_at: datetime | None = None


class VisitWithServices(BaseModel):
    visit: VisitOut
    services: list[VisitServiceOut]


# PR-1 (Codex round 11+13, P1): the lease-coordination refusal detail —
# shared by both reschedule routes (wait-budget expiry AND the atomic
# conditional UPDATE losing the race to a claim). Round 14: the literal
# moved to app/tasks/lease.py (REMINDER_IN_PROGRESS_DETAIL) so the
# lifecycle service and the reschedule paths share one source of truth.
from app.tasks.lease import REMINDER_IN_PROGRESS_DETAIL as _REMINDER_IN_PROGRESS

# Round 14, P1: the conditional-UPDATE race guard can also lose because
# the SCHEDULE (generation) moved on between the row read and the UPDATE
# — a concurrent reschedule committed. That is a different condition from
# an in-flight delivery and gets its own refusal detail.
_SCHEDULE_MOVED_DETAIL = "Visit schedule was modified concurrently; refresh and retry"


def _visits(db: Session) -> Table:
    """
    Return reflected visits table. Использует autoload_with, не bind.

    Perf (2026-09-03): shares the process-level _REFLECTED_META cache —
    per-call MetaData() re-reflected the schema on every request.
    """
    from app.services.visits_api_service import _REFLECTED_META

    return Table("visits", _REFLECTED_META, autoload_with=db.get_bind())


def _vservices(db: Session) -> Table:
    from app.services.visits_api_service import _REFLECTED_META

    return Table("visit_services", _REFLECTED_META, autoload_with=db.get_bind())


def _isValid_time_str(value: str) -> bool:
    """R-27 fix: validate HH:MM time string (24-hour, leading zeros required)."""
    if not value or len(value) != 5 or value[2] != ":":
        return False
    try:
        hours = int(value[:2])
        minutes = int(value[3:])
    except (ValueError, TypeError):
        return False
    return 0 <= hours <= 23 and 0 <= minutes <= 59


def _update_queue_entries_for_visit_owner(
    db: Session,
    *,
    visit_id: int,
    patient_id: int | None,
    status_value: str,
) -> None:
    if patient_id is None:
        return

    db.execute(
        text(
            """
            UPDATE queue_entries
            SET status = :status_value
            WHERE visit_id = :visit_id
              AND patient_id = :patient_id
            """
        ),
        {
            "status_value": status_value,
            "visit_id": visit_id,
            "patient_id": patient_id,
        },
    )


def _ensure_visit_doctor_access(db: Session, visit: Visit, current_user) -> None:
    if getattr(current_user, "role", None) == "Admin" or getattr(
        current_user, "is_superuser", False
    ):
        return
    if not is_doctor_role_spelling(getattr(current_user, "role", None)):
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
    # Some legacy visit writers stored User.id in doctor_id. Allow that only
    # when the value does not target another real Doctor row.
    if not assigned_doctor and visit.doctor_id == current_user.id:
        return
    if assigned_doctor and assigned_doctor.user_id == current_user.id:
        return

    raise HTTPException(status_code=403, detail="Access denied")


def _doctor_allowed_visit_doctor_ids(db: Session, current_user) -> set[int]:
    doctor = (
        db.query(Doctor)
        .filter(Doctor.user_id == current_user.id, Doctor.active.is_(True))
        .first()
    )
    if not doctor:
        raise HTTPException(status_code=403, detail="Access denied")

    allowed_ids = {doctor.id}
    assigned_doctor = db.query(Doctor).filter(Doctor.id == current_user.id).first()
    # Some legacy visit writers stored User.id in doctor_id. Allow that only
    # when the value does not target another real Doctor row.
    if not assigned_doctor:
        allowed_ids.add(current_user.id)
    return allowed_ids


def _ensure_doctor_can_create_visit_for_payload(
    db: Session,
    payload: VisitCreate,
    current_user,
) -> None:
    if getattr(current_user, "role", None) == "Admin" or getattr(
        current_user, "is_superuser", False
    ):
        return
    if not is_doctor_role_spelling(getattr(current_user, "role", None)):
        return

    doctor_id = getattr(payload, "doctor_id", None)
    if doctor_id is None or doctor_id not in _doctor_allowed_visit_doctor_ids(
        db, current_user
    ):
        raise HTTPException(status_code=403, detail="Access denied")


@router.get(
    "", response_model=list[VisitOut], summary="Список визитов (мобильный алиас)"
)
@router.get("/visits", response_model=list[VisitOut], summary="Список визитов")
def list_visits(
    request: Request,
    patient_id: int | None = Query(default=None),
    doctor_id: int | None = Query(default=None),
    status_q: str | None = Query(default=None),
    planned: date | None = Query(default=None, alias="planned_date"),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    current_user=Depends(require_roles(*VISIT_READ_ROLES)),
):
    if is_doctor_role_spelling(getattr(current_user, "role", None)):
        if doctor_id is None:
            raise HTTPException(status_code=403, detail="Access denied")
        if doctor_id not in _doctor_allowed_visit_doctor_ids(db, current_user):
            raise HTTPException(status_code=403, detail="Access denied")

    rows = VisitsApiService(db).list_visits(
        patient_id=patient_id,
        doctor_id=doctor_id,
        status_q=status_q,
        planned=planned,
        limit=limit,
        offset=offset,
    )

    # Threat model (AGENTS.md "Threat model"): "Audit log on every patient
    # read" — list rows carry patient_id + clinical notes, so each returned
    # row is a per-patient PHI read by a staff actor. Batch trail covers both
    # the canonical and the mobile alias route (one transaction).
    subject_ids = sorted(
        {row["patient_id"] for row in rows if row.get("patient_id") is not None}
    )
    if subject_ids:
        log_patient_access_many(
            db,
            actor_user=current_user,
            subject_patient_ids=subject_ids,
            resource_type="visit",
            action="view",
            request=request,
        )

    return [_visit_read_model(row) for row in rows]  # type: ignore[arg-type]


_REPEAT_REVIEW_TTL_SECONDS = 600
_REPEAT_NO_STORE = {"Cache-Control": "no-store"}


class _RepeatEvidenceRoute(APIRoute):
    """Never cache or echo a review capability, including error responses."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def safe_handler(request: Request):
            try:
                result = await handler(request)
            except RequestValidationError:
                return JSONResponse(
                    status_code=422,
                    content={
                        "error": "validation_error",
                        "message": "Ошибка валидации запроса",
                        "detail": [],
                    },
                    headers=_REPEAT_NO_STORE,
                )
            except StarletteHTTPException as exc:
                exc.headers = {**(exc.headers or {}), **_REPEAT_NO_STORE}
                raise
            result.headers.update(_REPEAT_NO_STORE)
            return result

        return safe_handler


repeat_evidence_router = APIRouter(route_class=_RepeatEvidenceRoute)


def _lock_repeat_review_context(
    db: Session, bearer: ProfileBearerContext, visit_id: int
):
    """Lock actor, Doctor then Visit; reject an owner changed during lookup."""
    actor = (
        db.query(User)
        .filter(User.id == bearer.user_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if (
        not actor
        or not actor.is_active
        or (not actor.is_superuser and normalize_role_value(actor.role) != "admin")
    ):
        raise HTTPException(
            status_code=403, detail="Доступ запрещён", headers=_REPEAT_NO_STORE
        )
    check_profile_bearer(db, actor, bearer)
    doctor_hint = db.query(Visit.doctor_id).filter(Visit.id == visit_id).first()
    if doctor_hint is None:
        raise HTTPException(
            status_code=404, detail="Визит не найден", headers=_REPEAT_NO_STORE
        )
    doctor = None
    if doctor_hint[0] is not None:
        doctor = (
            db.query(Doctor)
            .filter(Doctor.id == doctor_hint[0])
            .with_for_update()
            .populate_existing()
            .first()
        )
    visit = (
        db.query(Visit)
        .filter(Visit.id == visit_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if visit is None:
        raise HTTPException(
            status_code=404, detail="Визит не найден", headers=_REPEAT_NO_STORE
        )
    if visit.doctor_id != doctor_hint[0] or (
        visit.doctor_id is not None and doctor is None
    ):
        raise HTTPException(
            status_code=409,
            detail="Контекст визита изменился",
            headers=_REPEAT_NO_STORE,
        )
    return actor, doctor, visit


def _repeat_review_token(
    actor: User,
    doctor: Doctor | None,
    visit: Visit,
    candidate_user_id: int,
    expires_at: int,
) -> str:
    """Bind a review to this actor/epoch and exact visit/physician context."""
    if not settings.SECRET_KEY:
        raise HTTPException(
            status_code=503, detail="Подтверждение недоступно", headers=_REPEAT_NO_STORE
        )
    values = [
        "repeat-consultation-review-v1",
        actor.id,
        actor.auth_epoch,
        visit.id,
        visit.patient_id,
        visit.doctor_id,
        visit.visit_date.isoformat() if visit.visit_date else None,
        visit.status,
        visit.repeat_evidence_generation,
        doctor.user_id if doctor else None,
        doctor.repeat_owner_generation if doctor else None,
        candidate_user_id,
        expires_at,
    ]
    key = hmac.new(
        settings.SECRET_KEY.encode(), b"repeat-consultation-review-v1", hashlib.sha256
    ).digest()
    return hmac.new(
        key, json.dumps(values, separators=(",", ":")).encode(), hashlib.sha256
    ).hexdigest()


@repeat_evidence_router.post(
    "/{visit_id}/repeat-evidence/review",
    summary="Проверить контекст исторической консультации",
    response_model=RepeatConsultationReviewResponse,
)
def review_repeat_consultation(
    visit_id: int,
    payload: RepeatConsultationReviewRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_active_roles("Admin")),
) -> RepeatConsultationReviewResponse:
    """Start an audited review; the returned capability is not a login token."""
    try:
        bearer = capture_profile_bearer(request, current_user)
        actor, doctor, visit = _lock_repeat_review_context(db, bearer, visit_id)
        if visit.status not in {"completed", "closed"}:
            raise HTTPException(
                status_code=409,
                detail="Исторический визит не завершён",
                headers=_REPEAT_NO_STORE,
            )
        if (
            visit.repeat_proof_generation == visit.repeat_evidence_generation
            and visit.repeat_proof_consultation is not None
        ):
            raise HTTPException(
                status_code=409,
                detail="Подтверждение уже существует",
                headers=_REPEAT_NO_STORE,
            )
        if db.query(User.id).filter(User.id == payload.doctor_user_id).first() is None:
            raise HTTPException(
                status_code=404,
                detail="Указанный врач не найден",
                headers=_REPEAT_NO_STORE,
            )
        expires_at = int(time.time()) + _REPEAT_REVIEW_TTL_SECONDS
        result = RepeatConsultationReviewResponse(
            visit_id=visit.id,
            patient_id=visit.patient_id,
            doctor_id=visit.doctor_id,
            current_doctor_user_id=doctor.user_id if doctor else None,
            doctor_user_id=payload.doctor_user_id,
            visit_date=visit.visit_date,
            status=visit.status,
            evidence_generation=visit.repeat_evidence_generation,
            review_expires_at=expires_at,
            token=_repeat_review_token(
                actor, doctor, visit, payload.doctor_user_id, expires_at
            ),
        )
        audit = _build_patient_access_entry(
            db,
            actor_user=actor,
            subject_patient_id=visit.patient_id,
            resource_type="visit",
            resource_id=str(visit.id),
            action="view",
            request=request,
        )
        if audit is None:
            raise RuntimeError("patient access audit unavailable")
        db.add(audit)
        check_bearer_expiry(bearer)
        db.commit()
        response.headers.update(_REPEAT_NO_STORE)
        return result
    except ProfileBearerInvalid:
        db.rollback()
        raise HTTPException(
            status_code=401, detail="Сеанс недоступен", headers=_REPEAT_NO_STORE
        ) from None
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail="Не удалось проверить визит",
            headers=_REPEAT_NO_STORE,
        ) from None


@router.post(
    "/visits",
    response_model=VisitOut,
    status_code=status.HTTP_201_CREATED,
    dependencies=[
        Depends(require_roles("Admin", "Registrar", *DOCTOR_FAMILY_GATE_ROLES))
    ],
    summary="Создать визит",
)
def create_visit(
    request: Request,
    payload: VisitCreate,
    db: Session = Depends(get_db),
    current_user=Depends(
        require_roles("Admin", "Registrar", *DOCTOR_FAMILY_GATE_ROLES)
    ),
):
    _ensure_doctor_can_create_visit_for_payload(db, payload, current_user)
    result = VisitsApiService(db).create_visit(
        request=request,
        payload=payload,
        current_user=current_user,
    )
    return VisitOut(**result)


@router.get(
    "/visits/{visit_id}", response_model=VisitWithServices, summary="Карточка визита"
)
def get_visit(
    visit_id: int,
    request: Request,
    db: Session = Depends(get_db),
    current_user=Depends(require_roles(*VISIT_READ_ROLES)),
):
    visit = db.query(Visit).filter(Visit.id == visit_id).first()
    if not visit:
        raise HTTPException(404, "Visit not found")
    _ensure_visit_doctor_access(db, visit, current_user)

    payload = VisitsApiService(db).get_visit(visit_id=visit_id)

    # Threat model (AGENTS.md "Threat model"): "Audit log on every patient
    # read" — the card carries patient name/phone/birth year/address, so the
    # response is a per-patient PHI read by a staff actor. The mobile alias
    # delegates here, so both routes share one attributable trail.
    log_patient_access(
        db,
        actor_user=current_user,
        subject_patient_id=visit.patient_id,
        resource_type="visit",
        resource_id=str(visit_id),
        action="view",
        request=request,
        extra_data={"operation": "visit_card_view"},
    )

    return VisitWithServices(
        visit=_visit_read_model(payload["visit"]),
        services=[VisitServiceOut(**item) for item in payload["services"]],
    )


@alias_router.get(
    "/visits/{visit_id}",
    response_model=VisitWithServices,
    summary="Карточка визита (мобильный алиас)",
)
def get_visit_mobile_alias(
    visit_id: int,
    request: Request,
    db: Session = Depends(get_db),
    current_user=Depends(require_roles(*VISIT_READ_ROLES)),
):
    """Мобильный контракт (Android-клиент): GET /api/v1/visits/{visit_id}.
    Делегирует каноническому обработчику (включая PHI-аудит) — ответ
    идентичен байт-в-байт."""
    return get_visit(
        visit_id=visit_id, request=request, db=db, current_user=current_user
    )


@router.post(
    "/visits/{visit_id}/services",
    summary="Добавить услугу к визиту",
    response_model=dict[str, Any],
)
def add_service(
    visit_id: int,
    item: VisitServiceIn,
    db: Session = Depends(get_db),
    current_user=Depends(
        require_roles("Admin", "Registrar", *DOCTOR_FAMILY_GATE_ROLES, "Cashier")
    ),
):
    visit = db.query(Visit).filter(Visit.id == visit_id).first()
    if not visit:
        raise HTTPException(404, "Visit not found")
    _ensure_visit_doctor_access(db, visit, current_user)
    return VisitsApiService(db).add_service(visit_id=visit_id, item=item)


@router.post(
    "/visits/{visit_id}/status",
    summary="Смена статуса визита",
    response_model=VisitOut,
)
def set_status(
    visit_id: int,
    status_new: str,
    db: Session = Depends(get_db),
    current_user=Depends(
        require_roles("Admin", *DOCTOR_FAMILY_GATE_ROLES, "Registrar")
    ),
):
    # H-3 (Launch Blockers Audit): visit state machine.
    # Previously this endpoint validated ONLY the target status (it
    # had to be one of {open, in_progress, closed, canceled}) but
    # did NOT check the current status. This allowed arbitrary
    # transitions like ``closed → in_progress`` (reopening a closed
    # visit after payment was collected and change given) or
    # ``canceled → open`` (reviving a canceled visit), which silently
    # broke financial/EMR invariants.
    #
    # Now the transition is validated against
    # ``ALLOWED_VISIT_TRANSITIONS`` in visit_state_checks.py. Terminal
    # statuses (``closed``, ``canceled``) can only be left via the
    # dedicated admin ``force_reopen`` endpoint, which logs the
    # override with an explicit reason.
    if status_new not in ACCEPTED_VISIT_STATUSES:
        raise HTTPException(400, "Invalid status")
    visit = db.query(Visit).filter(Visit.id == visit_id).first()
    if not visit:
        raise HTTPException(404, "Visit not found")

    # PR-1 (Codex round 14, P2): a lifecycle transition out of
    # ``pending_confirmation`` (confirm/cancel) must not commit while a
    # reminder delivery holds the lease — otherwise the in-flight provider
    # dispatch would be an obsolete confirmation request the moment it
    # lands (the finalize predicate can only refuse to RECORD it, not
    # retract the message). Same contract as the reschedule paths: wait
    # for the live lease to resolve, refuse with 409 when it survives the
    # whole wait budget. A stale lease (dead worker) never blocks.
    lifecycle_guard = visit.status == "pending_confirmation" and hasattr(
        Visit, "reminder_claimed_at"
    )
    if lifecycle_guard:
        from app.tasks.lease import wait_for_reminder_lease_clear

        if not wait_for_reminder_lease_clear(db, visit_id):
            raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)

    _ensure_visit_doctor_access(db, visit, current_user)

    allowed, reason = is_valid_visit_transition(visit.status, status_new)
    if not allowed:
        # 409 Conflict: the transition itself is well-formed but
        # violates the state machine. Distinct from 400 (malformed
        # request) so the frontend can render a specific message.
        logger.warning(
            "visit.set_status rejected transition visit_id=%s "
            "current=%s target=%s reason=%s user_id=%s",
            visit_id,
            visit.status,
            status_new,
            reason,
            getattr(current_user, "id", None),
        )
        raise HTTPException(
            status_code=409,
            detail={
                "reason": reason,
                "message": (
                    f"Недопустимый переход статуса визита: "
                    f"'{visit.status}' → '{status_new}'. "
                    "Используйте force-reopen (только для Admin) для "
                    "операционного восстановления закрытого/отменённого визита."
                ),
                "current_status": visit.status,
                "target_status": status_new,
            },
        )

    # PR-1 (Codex round 15, P1): the status mutation is bound ATOMICALLY to
    # the no-live-lease predicate — the round-14 wait alone leaves a window
    # where a reminder worker claims the visit after the wait returns but
    # before this request commits its status change. The conditional UPDATE
    # (same shape as the reschedule mutations) makes such a claim lose the
    # race: the route answers 409 and the worker's dispatch stays grounded
    # in the state that existed when it claimed. Bound to the READ status
    # too, so a concurrent transition cannot be double-applied.
    old_status = visit.status
    status_values: dict = {"status": status_new}
    if status_new == "in_progress" and hasattr(visit, "started_at"):
        status_values["started_at"] = datetime.now(UTC)
    if status_new in {"closed", "canceled"} and hasattr(visit, "finished_at"):
        status_values["finished_at"] = datetime.now(UTC)
    status_conditions = [Visit.id == visit_id, Visit.status == visit.status]
    if lifecycle_guard:
        from app.tasks.lease import LEASE_TTL

        status_conditions.append(
            or_(
                Visit.reminder_claimed_at.is_(None),
                Visit.reminder_claimed_at < datetime.now(UTC) - LEASE_TTL,
            )
        )
    try:
        claimed = db.execute(
            update(Visit)
            .where(*status_conditions)
            .values(**status_values)
            # SQLite timestamps are naive; do not evaluate the lease
            # predicate in Python while synchronizing this identity map.
            .execution_options(synchronize_session=False)
        )
    except DBAPIError as exc:
        # The CAS occurs before evidence capture reserves SQLite's writer.
        # Map only actual SQLite contention; all other errors propagate.
        sqlite_code = getattr(getattr(exc, "orig", None), "sqlite_errorcode", None)
        if (
            status_new == "completed"
            and db.get_bind().dialect.name == "sqlite"
            and sqlite_code is not None
            and sqlite_code & 0xFF in {5, 6}
        ):
            from app.services.visit_completion_evidence import RepeatEvidenceBusy

            db.rollback()
            raise RepeatEvidenceBusy() from None
        raise
    if claimed.rowcount == 0:
        # A reminder claim landed after the wait loop's last poll — the
        # dispatch is in flight for the still-pending visit.
        raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)
    # Keep the ORM instance in sync with the row for the VisitOut below
    # (the conditional UPDATE bypasses the identity map).
    db.expire(visit)

    if status_new == "completed" and old_status != "completed":
        # The CAS above now holds the Visit lock. Recheck the owner and the
        # same completion policy used by lifecycle callers against the
        # locked record before creating clinical evidence or committing.
        try:
            _ensure_visit_doctor_access(db, visit, current_user)
            from app.services.emr_completion_policy import require_saved_emr_for_visit
            from app.services.visit_completion_evidence import (
                capture_completion_evidence,
            )

            require_saved_emr_for_visit(db, visit)
            capture_completion_evidence(db, visit)
        except Exception:
            # The conditional UPDATE has already executed; do not leave a
            # failed completion staged in a reused session.
            db.rollback()
            raise

    # [FIX] Также обновляем статус в очереди, если есть связанная запись
    if status_new == "canceled":
        try:
            _update_queue_entries_for_visit_owner(
                db,
                visit_id=visit_id,
                patient_id=visit.patient_id,
                status_value="canceled",
            )
        except Exception:
            # Ошибка обновления очереди не должна блокировать обновление визита
            pass

    db.commit()
    db.refresh(visit)

    # Convert ORM object to Pydantic model
    return VisitOut(
        id=visit.id,
        patient_id=visit.patient_id,
        doctor_id=visit.doctor_id,
        status=visit.status,
        created_at=visit.created_at,
        started_at=getattr(visit, "started_at", None),
        finished_at=getattr(visit, "finished_at", None),
        notes=visit.notes,
        planned_date=visit.visit_date,
    )


@repeat_evidence_router.post(
    "/{visit_id}/repeat-evidence/attest",
    summary="Подтвердить историческую консультацию для повторного визита",
    response_model=RepeatConsultationAttestationResponse,
)
def attest_repeat_consultation(
    visit_id: int,
    payload: RepeatConsultationAttestation,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_active_roles("Admin")),
) -> RepeatConsultationAttestationResponse:
    """Record an administrator's review of a historical clinical record.

    The physician identity must come from that reviewed record, not from
    today's mutable Doctor profile. The proof and append-only audit record
    commit together under the Visit lock.
    """
    try:
        bearer = capture_profile_bearer(request, current_user)
        actor, doctor, visit = _lock_repeat_review_context(db, bearer, visit_id)
        if visit.status not in {"completed", "closed"}:
            raise HTTPException(
                status_code=409,
                detail="Исторический визит не завершён",
                headers=_REPEAT_NO_STORE,
            )
        now = int(time.time())
        if (
            payload.expected_generation != visit.repeat_evidence_generation
            or payload.review_expires_at <= now
            or payload.review_expires_at > now + _REPEAT_REVIEW_TTL_SECONDS
            or len(payload.token) != 64
            or not payload.token.isascii()
            or not hmac.compare_digest(
                payload.token,
                _repeat_review_token(
                    actor,
                    doctor,
                    visit,
                    payload.doctor_user_id,
                    payload.review_expires_at,
                ),
            )
        ):
            raise HTTPException(
                status_code=409,
                detail="Контекст проверки устарел",
                headers=_REPEAT_NO_STORE,
            )
        if (
            visit.repeat_proof_generation == visit.repeat_evidence_generation
            and visit.repeat_proof_consultation is not None
        ):
            raise HTTPException(
                status_code=409,
                detail="Подтверждение уже существует",
                headers=_REPEAT_NO_STORE,
            )
        if db.query(User.id).filter(User.id == payload.doctor_user_id).first() is None:
            raise HTTPException(
                status_code=404,
                detail="Указанный врач не найден",
                headers=_REPEAT_NO_STORE,
            )

        visit.repeat_proof_generation = visit.repeat_evidence_generation
        visit.repeat_proof_consultation = True
        visit.repeat_proof_doctor_user_id = payload.doctor_user_id
        db.add(
            AuditLog(
                action="repeat_consultation_attested",
                event_type="repeat_consultation_attested",
                entity_type="visit",
                entity_id=visit.id,
                actor_user_id=actor.id,
                actor_role=str(getattr(actor.role, "value", actor.role)),
                actor_type="staff",
                outcome="success",
                payload={
                    "doctor_user_id": payload.doctor_user_id,
                    "evidence_generation": visit.repeat_evidence_generation,
                },
                reason_code={"code": "admin_reviewed_historical_record"},
            )
        )
        check_bearer_expiry(bearer)
        db.commit()
        response.headers.update(_REPEAT_NO_STORE)
        return RepeatConsultationAttestationResponse(success=True, visit_id=visit_id)
    except ProfileBearerInvalid:
        db.rollback()
        raise HTTPException(
            status_code=401, detail="Сеанс недоступен", headers=_REPEAT_NO_STORE
        ) from None
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail="Не удалось сохранить подтверждение",
            headers=_REPEAT_NO_STORE,
        ) from None


router.include_router(repeat_evidence_router)


# ─── H-3: Admin force-reopen ─────────────────────────────────────────────
#
# Break-glass endpoint for operational recovery: move a visit OUT of
# a terminal status (``closed`` or ``canceled``) back to a
# non-terminal status. Required because the regular ``set_status``
# endpoint now rejects terminal → non-terminal transitions (see
# ``visit_state_checks.py``).
#
# Use cases (real examples from clinic operations):
# - A registrar accidentally clicked "Close visit" before the doctor
#   finished the EMR. The EMR is still unsigned; the visit must be
#   reopened to ``in_progress``.
# - A visit was marked ``canceled`` due to a no-show, but the patient
#   arrived 10 minutes later and the doctor agrees to see them.
# - A cashier closed the visit, then realised the wrong patient was
#   selected and the real visit needs to be reopened.
#
# Constraints:
# - Admin-only (NOT Doctor/Registrar) — this is an operational
#   override, not a routine workflow.
# - ``reason`` is REQUIRED (≥10 chars) and is logged at WARNING
#   level. Future improvement: write to the unified ``audit_logs``
#   table once coverage is added (see H-5).
# - ``target_status`` must be a non-terminal status (``open``,
#   ``in_progress``, or ``completed``). Reopening to another terminal
#   status makes no sense (and would be a no-op).
# - ``finished_at`` is cleared when reopening, so the visit's
#   duration metrics are not corrupted by the gap.
class ForceReopenRequest(BaseModel):
    target_status: str = Field(
        ...,
        description="Non-terminal target status: open | in_progress | completed",
    )
    reason: str = Field(
        ...,
        min_length=10,
        max_length=512,
        description="Operational reason for the override (≥10 chars). Logged.",
    )


@router.post(
    "/visits/{visit_id}/force-reopen",
    summary="Admin override: reopen a closed/canceled visit (H-3 break-glass)",
    response_model=VisitOut,
)
def force_reopen_visit(
    visit_id: int,
    payload: ForceReopenRequest,
    db: Session = Depends(get_db),
    current_user=Depends(require_roles("Admin")),
):
    visit = db.query(Visit).filter(Visit.id == visit_id).first()
    if not visit:
        raise HTTPException(404, "Visit not found")

    # Target must be a non-terminal status.
    if not force_reopen_target_allowed(payload.target_status):
        raise HTTPException(
            status_code=400,
            detail={
                "reason": "invalid_target_status",
                "message": (
                    f"target_status must be one of: open, in_progress, completed. "
                    f"Got: {payload.target_status!r}"
                ),
            },
        )

    # Current status must be terminal — otherwise the regular
    # set_status endpoint should be used, not the override.
    # BUG 6 fix (Codex P2): accept 'expired' as a valid terminal status
    # for force_reopen. Previously only 'closed' and 'canceled' were
    # accepted, but 'expired' is also terminal — admin should be able to
    # reopen accidentally expired visits.
    if visit.status not in ("closed", "canceled", "expired"):
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "visit_not_terminal",
                "message": (
                    f"Visit {visit_id} is in status '{visit.status}' — "
                    "force-reopen is only for closed/canceled visits. "
                    "Use POST /visits/{id}/status for non-terminal transitions."
                ),
                "current_status": visit.status,
            },
        )

    # P1 #2 fix (PR 2723): remove reason from application log.
    # Reason is AUDIT DATA — stored in visit.notes (DB) below.
    # WARNING level auto-captured as Sentry breadcrumb → PII risk.
    logger.warning(
        "visit.force_reopen visit_id=%s current=%s target=%s admin_id=%s",
        visit_id,
        visit.status,
        payload.target_status,
        getattr(current_user, "id", None),
    )

    visit.status = payload.target_status
    # P1 #2 fix (PR 2723): store reason in visit.notes (DB audit).
    # Atomic with the status change — same db.commit() below.
    # Append (not overwrite) to preserve existing clinical notes.
    if payload.reason and hasattr(visit, "notes"):
        existing_notes = visit.notes or ""
        visit.notes = (
            existing_notes + f"\n[Force reopen: → {payload.target_status}] "
            f"Reason: {payload.reason}"
        )
    # Clear the finished_at timestamp so the visit's duration metrics
    # are not corrupted by the gap between close and reopen.
    if hasattr(visit, "finished_at"):
        visit.finished_at = None

    db.commit()
    db.refresh(visit)

    return VisitOut(
        id=visit.id,
        patient_id=visit.patient_id,
        doctor_id=visit.doctor_id,
        status=visit.status,
        created_at=visit.created_at,
        started_at=getattr(visit, "started_at", None),
        finished_at=getattr(visit, "finished_at", None),
        notes=visit.notes,
        planned_date=visit.visit_date,
    )


#
# Reschedule endpoints — перенос визита
#
@router.post(
    "/visits/{visit_id}/reschedule",
    dependencies=[Depends(require_roles(*RESCHEDULE_VISIT_ROLES))],
    summary="Перенести визит на конкретную дату (new_date в формате YYYY-MM-DD)",
    response_model=VisitOut,
)
@router.post(
    "/{visit_id}/reschedule",
    dependencies=[Depends(require_roles(*RESCHEDULE_VISIT_ROLES))],
    summary="Перенести визит на конкретную дату (legacy alias)",
    response_model=VisitOut,
)
def reschedule_visit(
    visit_id: int,
    new_date: date = Query(..., alias="new_date"),
    new_time: str | None = Query(
        None, alias="new_time", description="Опциональное новое время в формате HH:MM"
    ),
    db: Session = Depends(get_db),
):
    """
    Перенос визита на указанную дату (записывается в visit_date).
    Опционально обновляет visit_time, если передан new_time (формат HH:MM).
    """
    t = _visits(db)
    # Проверка наличия колонки visit_date
    if not hasattr(t.c, "visit_date"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="visits table has no visit_date column; check your schema.",
        )

    vrow = db.execute(select(t).where(t.c.id == visit_id)).mappings().first()
    if not vrow:
        raise HTTPException(404, "Visit not found")

    if conflict := visit_reschedule_conflict(
        vrow.get("status"), vrow.get("started_at")
    ):
        raise HTTPException(status_code=409, detail=conflict)

    # R-27 fix: обновляем и дату, и опционально время
    new_time_str = new_time.strip() if new_time is not None else None
    # PR-1 (Codex round 5, P2): a NO-OP reschedule (client retry, same
    # date/time re-submitted) must PRESERVE the reminder state — clearing
    # it would let a later job duplicate a reminder for the identical
    # appointment. Invalidate only when the effective schedule changes.
    schedule_changed = new_date != vrow.get("visit_date") or (
        new_time_str is not None and new_time_str != vrow.get("visit_time")
    )
    if not schedule_changed:
        # Round 14, P1: the no-op decision can become STALE — a concurrent
        # reschedule may commit between the read above and the write below.
        # A no-op therefore performs NO write at all: it re-reads the row
        # and echoes the CURRENT committed state, so it can never restore
        # an old schedule value over a newer commit (lost update), never
        # clear a stamp and never touch a live lease.
        fresh = db.execute(select(t).where(t.c.id == visit_id)).mappings().first()
        if not fresh:
            raise HTTPException(404, "Visit not found")
        return VisitOut(**fresh)  # type: ignore[arg-type]
    update_values: dict = {"visit_date": new_date}
    if "calendar_rescheduled" in t.c:
        update_values["calendar_rescheduled"] = True
    if schedule_changed:
        # PR-1 (Codex round 2, P1): the reminder stamp is only valid for
        # the CURRENT schedule — rescheduling must invalidate it, otherwise
        # the next reminder job silently no-ops on the stale stamp and the
        # patient never gets a reminder for the new date. The generation
        # bump makes the schedule version immutable and never-repeating
        # (Codex round 7, P1). The lease is deliberately PRESERVED (Codex
        # round 8, P1): a delivery already in flight keeps its finalize
        # binding; the live lease defers new-generation jobs until the old
        # attempt resolves (or the TTL expires), preventing duplicates.
        if hasattr(t.c, "reminder_sent_at"):
            update_values["reminder_sent_at"] = None
        if hasattr(t.c, "reminder_generation"):
            update_values["reminder_generation"] = t.c.reminder_generation + 1
    if new_time is not None:
        # Валидация формата HH:MM
        if not _isValid_time_str(new_time_str):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="new_time must be in HH:MM format (e.g. 09:30)",
            )
        update_values["visit_time"] = new_time_str

    # PR-1 (Codex round 11+13, P1): a schedule mutation must never COMMIT
    # under a LIVE reminder lease — the in-flight old-generation worker
    # would dispatch the obsolete appointment details (its finalize is
    # generation-guarded, so the reminder would then be sent AGAIN for
    # the new generation and the patient would receive two messages,
    # the first describing an appointment that no longer exists). Wait
    # for the dispatch to resolve, refuse with 409 when the lease
    # survives the whole wait budget, and bind the mutation ITSELF to
    # the no-live-lease predicate (round 13: the wait alone is not
    # atomic — a claim can land between the last poll and the UPDATE).
    # A stale lease (dead worker) never blocks — same reclaim contract
    # as the worker's claim predicate. A no-op reschedule preserves the
    # reminder state and needs no coordination.
    lease_free = None
    race_guards = []
    if hasattr(t.c, "reminder_generation"):
        # Round 14, P1: bind the mutation to the generation READ above —
        # two overlapping reschedules (A stale, B fresh) can no longer
        # double-bump the generation (which would strand B's already-
        # enqueued job against a version that no longer matches).
        race_guards.append(
            t.c.reminder_generation == (vrow.get("reminder_generation") or 0)
        )
    if schedule_changed and hasattr(t.c, "reminder_claimed_at"):
        from datetime import datetime

        from app.tasks.lease import LEASE_TTL, wait_for_reminder_lease_clear

        if not wait_for_reminder_lease_clear(db, visit_id):
            raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)
        lease_free = or_(
            t.c.reminder_claimed_at.is_(None),
            t.c.reminder_claimed_at < datetime.now(UTC) - LEASE_TTL,
        )

    upd = t.update().where(t.c.id == visit_id, *race_guards)
    if lease_free is not None:
        upd = upd.where(lease_free)
    row = db.execute(upd.values(**update_values).returning(t)).mappings().first()
    if not row:
        current = db.execute(select(t).where(t.c.id == visit_id)).mappings().first()
        if current:
            # The visit exists — the conditional UPDATE lost the race.
            # Distinguish the loser's cause: a claim that landed after the
            # wait loop's last poll (in-progress delivery) vs a concurrent
            # schedule change (the generation no longer matches the one
            # read above). Different detail, same 409 status.
            live_lease = (
                lease_free is not None
                and current.get("reminder_claimed_at") is not None
            )
            if live_lease:
                from datetime import datetime

                from app.tasks.lease import LEASE_TTL

                claimed = current["reminder_claimed_at"]
                if claimed.tzinfo is None:
                    claimed = claimed.replace(tzinfo=UTC)
                live_lease = datetime.now(UTC) - claimed < LEASE_TTL
            if live_lease:
                raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)
            raise HTTPException(status_code=409, detail=_SCHEDULE_MOVED_DETAIL)
        raise HTTPException(404, "Visit not found")

    # [FIX] Обновляем статус в очереди для старой даты
    try:
        from sqlalchemy import text

        # Помечаем старую запись очереди как перенесенную
        db.execute(
            text(
                """
                UPDATE queue_entries
                SET status = 'rescheduled'
                WHERE visit_id = :visit_id
                  AND patient_id = :patient_id
                """
            ),
            {"visit_id": visit_id, "patient_id": vrow.get("patient_id")},
        )
    except Exception:
        pass

    # P1 (owner fact-check 5625c8f1b): visit_date пишется Core-UPDATE'ом по
    # рефлектированной таблице — after_flush listener read model его не
    # видит. Пересчёт строк визита в ТОЙ ЖЕ транзакции: откат reschedule
    # откатывает и проекцию (иначе derma_history_entries молча остаётся
    # на старой дате, расходясь с ответами GET /derma/*).
    resync_derma_history_for_visits(db, [visit_id])

    db.commit()
    return VisitOut(**row)  # type: ignore[arg-type]


@router.post(
    "/visits/{visit_id}/reschedule/tomorrow",
    dependencies=[Depends(require_roles(*RESCHEDULE_VISIT_ROLES))],
    summary="Перенести визит на завтра (planned_date = today + 1)",
    response_model=VisitOut,
)
@router.post(
    "/{visit_id}/reschedule/tomorrow",
    dependencies=[Depends(require_roles(*RESCHEDULE_VISIT_ROLES))],
    summary="Перенести визит на завтра (legacy alias)",
    response_model=VisitOut,
)
def reschedule_visit_tomorrow(visit_id: int, db: Session = Depends(get_db)):
    t = _visits(db)
    if not hasattr(t.c, "visit_date"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="visits table has no visit_date column; check your schema.",
        )

    vrow = db.execute(select(t).where(t.c.id == visit_id)).mappings().first()
    if not vrow:
        raise HTTPException(404, "Visit not found")

    if conflict := visit_reschedule_conflict(
        vrow.get("status"), vrow.get("started_at")
    ):
        raise HTTPException(status_code=409, detail=conflict)

    tomorrow = date.today() + timedelta(days=1)
    # PR-1 (Codex rounds 2+5): invalidate the reminder state only when the
    # schedule actually changes — a no-op move to the existing date must
    # preserve it. Round 14, P1: a stale no-op decision must never WRITE —
    # a concurrent reschedule may have committed between the read and the
    # write; the no-op echoes the freshly re-read row instead of restoring
    # an old value over it.
    if tomorrow == vrow.get("visit_date"):
        fresh = db.execute(select(t).where(t.c.id == visit_id)).mappings().first()
        if not fresh:
            raise HTTPException(404, "Visit not found")
        return VisitOut(**fresh)  # type: ignore[arg-type]
    tomorrow_values: dict = {"visit_date": tomorrow}
    if "calendar_rescheduled" in t.c:
        tomorrow_values["calendar_rescheduled"] = True
    if hasattr(t.c, "reminder_sent_at"):
        tomorrow_values["reminder_sent_at"] = None
    if hasattr(t.c, "reminder_generation"):
        tomorrow_values["reminder_generation"] = t.c.reminder_generation + 1
    # The lease is preserved — see the /reschedule route comment
    # (Codex round 8, P1) — and the mutation below is lease-coordinated
    # (Codex round 11+13, P1).
    lease_free = None
    race_guards = []
    if hasattr(t.c, "reminder_generation"):
        # Round 14, P1: bind the mutation to the generation read above.
        race_guards.append(
            t.c.reminder_generation == (vrow.get("reminder_generation") or 0)
        )
    if hasattr(t.c, "reminder_claimed_at"):
        from datetime import datetime

        from app.tasks.lease import LEASE_TTL, wait_for_reminder_lease_clear

        if not wait_for_reminder_lease_clear(db, visit_id):
            raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)
        lease_free = or_(
            t.c.reminder_claimed_at.is_(None),
            t.c.reminder_claimed_at < datetime.now(UTC) - LEASE_TTL,
        )

    upd = t.update().where(t.c.id == visit_id, *race_guards)
    if lease_free is not None:
        upd = upd.where(lease_free)
    row = db.execute(upd.values(**tomorrow_values).returning(t)).mappings().first()
    if not row:
        current = db.execute(select(t).where(t.c.id == visit_id)).mappings().first()
        if current:
            # Same loser-cause distinction as the /reschedule route.
            live_lease = (
                lease_free is not None
                and current.get("reminder_claimed_at") is not None
            )
            if live_lease:
                from datetime import datetime

                from app.tasks.lease import LEASE_TTL

                claimed = current["reminder_claimed_at"]
                if claimed.tzinfo is None:
                    claimed = claimed.replace(tzinfo=UTC)
                live_lease = datetime.now(UTC) - claimed < LEASE_TTL
            if live_lease:
                raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)
            raise HTTPException(status_code=409, detail=_SCHEDULE_MOVED_DETAIL)
        raise HTTPException(404, "Visit not found")

    # [FIX] Обновляем статус в очереди для старой даты
    try:
        from sqlalchemy import text

        # Помечаем старую запись очереди как перенесенную
        db.execute(
            text(
                """
                UPDATE queue_entries
                SET status = 'rescheduled'
                WHERE visit_id = :visit_id
                  AND patient_id = :patient_id
                """
            ),
            {"visit_id": visit_id, "patient_id": vrow.get("patient_id")},
        )
    except Exception:
        pass

    # P1 (owner fact-check 5625c8f1b): visit_date пишется Core-UPDATE'ом по
    # рефлектированной таблице — after_flush listener read model его не
    # видит. Пересчёт строк визита в ТОЙ ЖЕ транзакции: откат reschedule
    # откатывает и проекцию (иначе derma_history_entries молча остаётся
    # на старой дате, расходясь с ответами GET /derma/*).
    resync_derma_history_for_visits(db, [visit_id])

    db.commit()
    return VisitOut(**row)  # type: ignore[arg-type]

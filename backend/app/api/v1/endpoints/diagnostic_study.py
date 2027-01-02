"""Imaging rooms use the shared station workflow with dedicated staff assignments."""

from typing import Annotated

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
)
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_active_roles
from app.api.v1.endpoints.nurse_serving import _run, notify_station_call
from app.core.audit import audit_log_dependency
from app.models.user import User
from app.schemas import diagnostic_study as dto
from app.schemas.nurse_serving import (
    NurseServingCallNextResponse,
    NurseServingEntryActionResponse,
    NurseServingEntryIncompleteRequest,
    NurseServingExecutionCreateRequest,
    NurseServingExecutionIncompleteRequest,
    NurseServingExecutionResponse,
    NurseServingStartResponse,
    NurseServingStationResponse,
)
from app.services import diagnostic_study as service
from app.services.patient_access_audit import (
    PatientAccessAuditError,
    log_patient_access_many,
)

router = APIRouter()
DB = Annotated[Session, Depends(get_db)]
PageLimit = Annotated[int, Query(ge=1, le=100)]
Cursor = Annotated[str | None, Query(min_length=1, max_length=80)]
Admin = Annotated[User, Depends(require_active_roles("Admin"))]
Physician = Annotated[User, Depends(require_active_roles("Doctor"))]
Registrar = Annotated[User, Depends(require_active_roles("Registrar", "Admin"))]
Audit = Annotated[dict, Depends(audit_log_dependency)]


@router.get("/assignments", response_model=dto.Assignments)
def get_assignments(db: DB, actor: Admin):
    return service.assignments(db)


@router.put("/assignments", response_model=dto.Assignments)
def assign(data: dto.Assignment, db: DB, actor: Admin):
    return service.assign(db, actor, data)


@router.get("/services", response_model=list[dto.StudyService])
def services(db: DB, actor: Physician):
    return service.services(db, actor)


@router.post("/referrals", response_model=dto.Referral)
def refer(data: dto.Order, db: DB, actor: Physician):
    return service.order(db, actor, data)


@router.post("/referrals/{referral_id}/repeat", response_model=dto.RepeatReferral)
def repeat_diagnostic_referral(
    referral_id: int, data: dto.RepeatOrder, db: DB, actor: Physician
):
    return service.repeat_order(db, actor, referral_id, data)


def _audit_reads(
    db: Session,
    actor: User,
    request: Request,
    response: Response,
    kind: str,
    entries: list[tuple[int, str | None]],
) -> None:
    response.headers["Cache-Control"] = "private, no-store"
    if not entries:
        return
    try:
        log_patient_access_many(
            db,
            actor_user=actor,
            resource_entries=entries,
            resource_type=kind,
            action="read",
            request=request,
            required=True,
        )
    except PatientAccessAuditError:
        raise HTTPException(
            status_code=503,
            detail="Не удалось зарегистрировать просмотр. Повторите позже.",
            headers={"Cache-Control": "no-store"},
        ) from None


def _results(
    db: Session,
    actor: User,
    request: Request,
    response: Response,
    visit_id: int | None,
    limit: int,
    cursor: str | None,
) -> list[dto.Result]:
    rows = service.inbox(db, actor, visit_id, limit=limit, cursor=cursor)
    # A referral can have several signed versions, including amendments.
    _audit_reads(
        db,
        actor,
        request,
        response,
        "diagnostic_result",
        [(row.patient_id, f"{row.id}:{row.version}") for row in rows],
    )
    return rows


@router.get("/pending", response_model=list[dto.Pending])
def pending(db: DB, actor: Registrar, request: Request, response: Response):
    rows = service.pending(db)
    _audit_reads(
        db,
        actor,
        request,
        response,
        "diagnostic_referral",
        [(row.patient_id, str(row.id)) for row in rows],
    )
    return rows


@router.get("/inbox", response_model=list[dto.Result])
def inbox(
    db: DB,
    actor: Physician,
    request: Request,
    response: Response,
    limit: PageLimit = 25,
    cursor: Cursor = None,
):
    return _results(db, actor, request, response, None, limit, cursor)


@router.get("/visits/{visit_id}/results", response_model=list[dto.Result])
def visit_results(
    visit_id: int,
    db: DB,
    actor: Physician,
    request: Request,
    response: Response,
    limit: PageLimit = 25,
    cursor: Cursor = None,
):
    return _results(db, actor, request, response, visit_id, limit, cursor)


@router.post("/referrals/{referral_id}/acknowledge", response_model=dto.Version)
def acknowledge(referral_id: int, data: dto.Version, db: DB, actor: Physician):
    return service.acknowledge(db, actor, referral_id, data)


@router.get("/rooms", response_model=list[dto.Person])
def rooms(db: DB, actor: Physician):
    return service.my_rooms(db, actor)


@router.get("/rooms/{room_id}/queue", response_model=NurseServingStationResponse)
def queue(room_id: int, db: DB, actor: Physician, request: Request, response: Response):
    state = _run(
        lambda: service.DiagnosticStation(db).get_station_state(actor.id, room_id)
    )
    # my_entry is an alias of an active claim. Anonymous tickets have no subject.
    _audit_reads(
        db,
        actor,
        request,
        response,
        "diagnostic_queue_entry",
        [
            (entry["patient_id"], str(entry["id"]))
            for group in ("waiting", "active", "late_pending")
            for entry in state[group]
            if entry["patient_id"] is not None
        ],
    )
    return state


@router.post("/rooms/{room_id}/call", response_model=NurseServingCallNextResponse)
async def call(
    room_id: int,
    db: DB,
    actor: Physician,
    audit: Audit,
    background_tasks: BackgroundTasks,
):
    result = await run_in_threadpool(
        lambda: _run(
            lambda: service.DiagnosticStation(db).call_next(
                actor.id, room_id, acting_username=actor.username, audit_context=audit
            )
        )
    )
    return await notify_station_call(
        db, result, background_tasks=background_tasks, surface="diagnostics"
    )


@router.post(
    "/rooms/{room_id}/no-show/{entry_id}",
    response_model=NurseServingEntryActionResponse,
)
def absent(room_id: int, entry_id: int, db: DB, actor: Physician, audit: Audit):
    return _run(
        lambda: service.DiagnosticStation(db).mark_called_absent(
            actor, room_id, entry_id, audit
        )
    )


@router.post(
    "/rooms/{room_id}/start/{entry_id}", response_model=NurseServingStartResponse
)
def start(room_id: int, entry_id: int, db: DB, actor: Physician, audit: Audit):
    return _run(
        lambda: service.DiagnosticStation(db).start_entry(
            actor.id,
            room_id,
            entry_id,
            acting_username=actor.username,
            audit_context=audit,
        )
    )


@router.post(
    "/rooms/{room_id}/executions", response_model=NurseServingExecutionResponse
)
def execute(
    room_id: int,
    data: NurseServingExecutionCreateRequest,
    db: DB,
    actor: Physician,
    audit: Audit,
):
    return _run(
        lambda: service.DiagnosticStation(db).create_execution(
            actor.id,
            room_id,
            queue_entry_id=data.queue_entry_id,
            visit_service_id=data.visit_service_id,
            acting_username=actor.username,
            audit_context=audit,
        )
    )


@router.post(
    "/executions/{execution_id}/complete", response_model=NurseServingExecutionResponse
)
def complete(execution_id: int, db: DB, actor: Physician, audit: Audit):
    return _run(
        lambda: service.DiagnosticStation(db).complete_execution(
            actor.id, execution_id, acting_username=actor.username, audit_context=audit
        )
    )


@router.post(
    "/executions/{execution_id}/incomplete",
    response_model=NurseServingExecutionResponse,
)
def interrupt_execution(
    execution_id: int,
    data: NurseServingExecutionIncompleteRequest,
    db: DB,
    actor: Physician,
    audit: Audit,
):
    return _run(
        lambda: service.DiagnosticStation(db).incomplete_execution(
            actor.id,
            execution_id,
            data.reason,
            acting_username=actor.username,
            audit_context=audit,
        )
    )


@router.post(
    "/rooms/{room_id}/entries/{entry_id}/incomplete",
    response_model=NurseServingEntryActionResponse,
)
def interrupt_entry(
    room_id: int,
    entry_id: int,
    data: NurseServingEntryIncompleteRequest,
    db: DB,
    actor: Physician,
    audit: Audit,
):
    return _run(
        lambda: service.DiagnosticStation(db).interrupt_entry(
            actor, room_id, entry_id, data.reason, audit
        )
    )


@router.get("/rooms/{room_id}/studies", response_model=list[dto.Study])
def studies(
    room_id: int,
    db: DB,
    actor: Physician,
    request: Request,
    response: Response,
    limit: PageLimit = 25,
    cursor: Cursor = None,
):
    rows = service.studies(db, actor, room_id, limit=limit, cursor=cursor)
    _audit_reads(
        db,
        actor,
        request,
        response,
        "diagnostic_study",
        [(row.patient_id, str(row.execution_id)) for row in rows],
    )
    return rows


@router.post("/rooms/{room_id}/studies/{execution_id}/sign", response_model=dto.Version)
def sign(room_id: int, execution_id: int, data: dto.Sign, db: DB, actor: Physician):
    return service.sign(db, actor, room_id, execution_id, data)

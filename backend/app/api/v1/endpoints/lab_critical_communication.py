"""Laboratory follow-through and explicit clinical acknowledgment."""

from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, PositiveInt
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_active_roles
from app.api.v1.endpoints.lab_reporting import _doctor_allowed_visit_ids
from app.core.roles import DOCTOR_FAMILY_GATE_ROLES, normalize_role_value
from app.models.lab import LabReportInstance
from app.models.lab_critical_communication import (
    LabCriticalCommunication,
    LabCriticalCommunicationEvent,
)
from app.models.user import User
from app.services.lab_critical_communication import (
    acknowledge,
    assign_responsible_doctor,
    clinical_visit_id,
    escalate,
)
from app.services.lab_reporting import LabReportingDomainError
from app.services.patient_access_audit import (
    PatientAccessAuditError,
    log_patient_access_many,
)

router = APIRouter(
    prefix="/lab/critical-communications", tags=["lab-critical-communications"]
)
Db = Annotated[Session, Depends(get_db)]
Staff = Annotated[User, Depends(require_active_roles("Admin", "Lab", *DOCTOR_FAMILY_GATE_ROLES))]
Admin = Annotated[User, Depends(require_active_roles("Admin"))]
Doctor = Annotated[User, Depends(require_active_roles(*DOCTOR_FAMILY_GATE_ROLES))]


class CommunicationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    report_instance_id: int
    supersedes_communication_id: int | None
    state: Literal[
        "needs_assignment",
        "pending",
        "inbox_recorded",
        "escalated",
        "acknowledged",
        "superseded",
    ]
    attempts: int
    created_at: datetime
    inbox_recorded_at: datetime | None
    acknowledged_at: datetime | None
    escalated_at: datetime | None
    available_actions: list[Literal["assign", "escalate", "acknowledge"]] = Field(
        default_factory=list
    )


def _out(
    task: LabCriticalCommunication, user: User, doctor_attempts: int,
) -> CommunicationOut:
    actions = []
    if task.state not in {"acknowledged", "superseded"}:
        if user.is_superuser or normalize_role_value(user.role) == "admin":
            actions.append("assign")
            if task.state != "escalated":
                actions.append("escalate")
        elif user.id == task.recipient_user_id:
            actions.append("acknowledge")
    return CommunicationOut.model_validate(task).model_copy(
        update={"available_actions": actions, "attempts": task.attempts + doctor_attempts}
    )


def _out_many(
    db: Session, tasks: list[LabCriticalCommunication], user: User,
) -> list[CommunicationOut]:
    if not tasks:
        return []
    counts = dict(db.execute(
        select(
            LabCriticalCommunicationEvent.communication_id,
            func.count(LabCriticalCommunicationEvent.id),
        )
        .where(
            LabCriticalCommunicationEvent.communication_id.in_([task.id for task in tasks]),
            LabCriticalCommunicationEvent.event_type == "doctor_attempted",
        )
        .group_by(LabCriticalCommunicationEvent.communication_id)
    ).all())
    return [_out(task, user, counts.get(task.id, 0)) for task in tasks]


@router.get("", response_model=list[CommunicationOut])
def list_communications(
    db: Db,
    user: Staff,
    request: Request,
    response: Response,
    visit_id: Annotated[int | None, Query(gt=0)] = None,
    visit_ids: Annotated[list[PositiveInt] | None, Query(min_length=1, max_length=50)] = None,
    before_id: Annotated[int | None, Query(gt=0)] = None,
    open_only: bool = True,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
):
    if visit_ids is not None and visit_id is not None:
        raise HTTPException(422, "Choose one visit filter")
    visits = visit_ids if visit_id is None else [visit_id]
    query = select(LabCriticalCommunication, LabReportInstance.patient_id).join(
        LabReportInstance,
        LabReportInstance.id == LabCriticalCommunication.report_instance_id,
    )
    if not user.is_superuser and normalize_role_value(user.role) not in {"admin", "lab"}:
        if not visits:
            raise HTTPException(422, "Visit is required")
        _doctor_allowed_visit_ids(db, user, requested_visit_ids=visits)
        query = query.where(
            LabCriticalCommunication.recipient_user_id == user.id,
            clinical_visit_id().in_(visits),
        )
    elif visits:
        query = query.where(LabReportInstance.visit_id.in_(visits))
    if before_id is not None:
        query = query.where(LabCriticalCommunication.id < before_id)
    if open_only:
        query = query.where(
            LabCriticalCommunication.state.notin_(["acknowledged", "superseded"])
        )
    rows = db.execute(query.order_by(LabCriticalCommunication.id.desc()).limit(limit)).all()
    items = _out_many(db, [task for task, _ in rows], user)
    if rows:
        try:
            log_patient_access_many(
                db,
                actor_user=user,
                resource_entries=[(patient_id, str(task.id)) for task, patient_id in rows],
                resource_type="lab_critical_communication",
                action="read",
                request=request,
                required=True,
            )
        except PatientAccessAuditError:
            raise HTTPException(
                503, "Unable to record access", headers={"Cache-Control": "no-store"}
            ) from None
    response.headers["Cache-Control"] = "private, no-store"
    return items


@router.post("/{task_id}/assign", response_model=CommunicationOut)
def assign_communication(task_id: int, db: Db, user: Admin):
    try:
        task = assign_responsible_doctor(db, task_id, actor_user_id=user.id)
        return _out_many(db, [task], user)[0]
    except LabReportingDomainError as exc:
        raise HTTPException(exc.status_code, exc.detail) from exc


@router.post("/{task_id}/escalate", response_model=CommunicationOut)
def escalate_communication(task_id: int, db: Db, user: Admin):
    try:
        task = escalate(db, task_id, actor_user_id=user.id)
        return _out_many(db, [task], user)[0]
    except LabReportingDomainError as exc:
        raise HTTPException(exc.status_code, exc.detail) from exc


@router.post("/{task_id}/acknowledge", response_model=CommunicationOut)
def acknowledge_communication(task_id: int, db: Db, user: Doctor):
    try:
        task = acknowledge(db, task_id, actor_user_id=user.id)
        return _out_many(db, [task], user)[0]
    except LabReportingDomainError as exc:
        raise HTTPException(exc.status_code, exc.detail) from exc

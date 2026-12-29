"""Dated posters for reception. A scan starts the existing QueueJoin flow."""

from datetime import date, datetime
from typing import Literal

from fastapi import Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_roles
from app.core.rate_limiter import RATE_LIMITS, limiter
from app.crud.queue_resource_routing import prefer_registry_surface
from app.models.online_queue import DailyQueue
from app.models.user import User
from app.services import morning_qr
from app.services.appointment_eligibility import ensure_doctor_eligible_for_appointment
from app.services.qr_queue_service import QRQueueService
from app.services.queue_service import QueueError, queue_service

from ._helpers import (
    JoinSessionStartRequest,
    JoinSessionStartResponse,
    QRTokenInfoResponse,
    router,
)


class MorningPosterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target_date: date
    scope: Literal["clinic", "doctor"]
    specialist_id: int | None = Field(default=None, gt=0, le=2147483647, strict=True)

    @model_validator(mode="after")
    def check_scope(self):
        if (self.scope == "doctor") != (self.specialist_id is not None):
            raise ValueError("The doctor scope requires exactly one doctor")
        return self


class MorningPosterResponse(MorningPosterRequest):
    opens_at: datetime
    qr_url: str
    qr_code_base64: str


@router.post("/admin/morning-qr", response_model=MorningPosterResponse)
def print_morning_qr(
    data: MorningPosterRequest,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    """Print for today or a later clinic date, without opening or creating a queue."""
    if data.target_date < morning_qr.now().date():
        raise HTTPException(422, "Выберите сегодняшний или будущий день по Ташкенту.")
    if data.specialist_id is not None:
        ensure_doctor_eligible_for_appointment(db, data.specialist_id)
    poster = morning_qr.Poster(data.target_date, data.specialist_id)
    service = QRQueueService(db)
    url = (
        f"{service._get_frontend_url().rstrip('/')}/queue/join?token={poster.address()}"
    )
    response.headers["Cache-Control"] = "no-store"
    return MorningPosterResponse(
        **data.model_dump(),
        opens_at=datetime.combine(poster.day, morning_qr.START, morning_qr.TASHKENT),
        qr_url=url,
        qr_code_base64=service._generate_qr_code(url),
    )


def _resolve(address: str) -> morning_qr.Poster:
    try:
        return morning_qr.Poster.resolve(address)
    except ValueError:
        raise HTTPException(404, "Недействительный QR-код.") from None


def morning_preview(address: str, db: Session) -> QRTokenInfoResponse:
    """Read-only landing step. Never create a queue, token or session here."""
    poster = _resolve(address)
    now = morning_qr.now()
    starts = datetime.combine(poster.day, morning_qr.START, morning_qr.TASHKENT)
    reason = morning_qr.refusal(poster.day, at=now)
    status = (
        "before_start_time" if now < starts else "date_past" if reason else "available"
    )
    if not reason and poster.specialist_id is not None:
        row = (
            db.query(DailyQueue)
            .filter_by(
                day=poster.day,
                specialist_id=poster.specialist_id,
                active=True,
            )
            .first()
        )
        queue = prefer_registry_surface(db, row, poster.day, poster.specialist_id)
        reason = morning_qr.refusal(poster.day, queue, at=now)
        if reason:
            status = "closed_reception_opened"
    return QRTokenInfoResponse(
        token=address,
        specialist_id=poster.specialist_id,
        specialist_name="",
        department="",
        department_name="",
        queue_length=0,
        queue_active=reason is None,
        is_clinic_wide=poster.specialist_id is None,
        target_date=poster.day.isoformat(),
        allowed=reason is None,
        status=status,
        start_time="07:00",
        opens_at_datetime=starts.isoformat(),
        minutes_until_open=(
            max(1, int((starts - now).total_seconds() + 59) // 60)
            if now < starts
            else None
        ),
        message=reason or "",
    )


@router.post("/morning-qr/start", response_model=JoinSessionStartResponse)
@limiter.limit(RATE_LIMITS["public_direction_start"])
def start_morning_qr(
    request: Request,
    data: JoinSessionStartRequest,
    response: Response,
    db: Session = Depends(get_db),
):
    poster = _resolve(data.token)
    reason = morning_qr.refusal(poster.day)
    if reason:
        raise HTTPException(409, reason)
    if poster.specialist_id is not None:
        try:
            ensure_doctor_eligible_for_appointment(db, poster.specialist_id)
        except HTTPException:
            raise HTTPException(409, "Утренняя запись недоступна.") from None
    try:
        private_token, _ = queue_service.assign_queue_token(
            db,
            specialist_id=poster.specialist_id,
            department=None,
            generated_by_user_id=None,
            target_date=poster.day,
            is_clinic_wide=poster.specialist_id is None,
            morning=True,
            commit=False,
        )
        queue_service.validate_queue_token(db, private_token)
        result = QRQueueService(db).start_join_session(
            token=private_token,
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("User-Agent"),
        )
    except (QueueError, ValueError):
        db.rollback()
        raise HTTPException(
            409, "Утренняя запись недоступна. Обратитесь в регистратуру."
        ) from None
    # The public locator remains stable for reload / replay. Never disclose
    # the separate admission credential consumed by the server on submit.
    result["queue_info"]["token"] = data.token
    response.headers["Cache-Control"] = "no-store"
    return JoinSessionStartResponse(**result)

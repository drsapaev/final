"""
API endpoints для batch-операций с записями пациента.

Решает проблему UI Row ↔ API Entry mismatch:
- UI показывает пациента как одну строку
- API оперирует множеством entries

Этот endpoint обеспечивает атомарные операции над всеми записями.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_roles
from app.models.user import User
from app.services.batch_patient_service import (
    BatchUpdateRequest,
    BatchUpdateResponse,
    get_batch_patient_service,
)

router = APIRouter(prefix="/batch", tags=["registrar-batch"])


# ============================================================================
# SCHEMAS
# ============================================================================


class PatientEntriesResponse(BaseModel):
    """Ответ с записями пациента за день"""

    patient_id: int
    date: str
    online_queue_entries: list[dict[str, Any]]
    visits: list[dict[str, Any]]
    aggregated: dict[str, Any]


class StructuredErrorResponse(BaseModel):
    """Structured error response for batch operations.

    Returned as HTTP 400 detail when error_code is present (e.g.
    ambiguous_entry_id, entry_not_found). When error_code is None,
    the detail is a plain string for backward compatibility.
    """

    code: str = Field(..., description="Machine-readable error code")
    message: str = Field(..., description="Human-readable error message")


# ============================================================================
# ENDPOINTS
# ============================================================================


@router.get(
    "/patients/{patient_id}/entries/{date}",
    response_model=PatientEntriesResponse,
    summary="Получить все записи пациента за день",
)
async def get_patient_entries(
    patient_id: int = Path(..., description="ID пациента"),
    date: str = Path(..., description="Дата в формате YYYY-MM-DD"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar", "Doctor")),
):
    """
    Получить все записи пациента на указанную дату.

    Возвращает:
    - online_queue_entries: записи OnlineQueueEntry
    - visits: записи Visit
    - aggregated: агрегированные данные (как показывается в UI)

    Доступно: Admin, Registrar, Doctor
    """
    try:
        target_date = datetime.strptime(date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid date format. Use YYYY-MM-DD",
        )

    service = get_batch_patient_service(db)
    result = service.get_patient_entries_for_date(patient_id, target_date)

    # Конвертируем ORM объекты в dict
    response = {
        "patient_id": result["patient_id"],
        "date": result["date"],
        "online_queue_entries": [
            {
                "id": e.id,
                "entry_type": "online_queue",
                "number": e.number,
                "status": e.status,
                "queue_tag": e.queue_tag,
                "service_code": e.service_code,
                "service_id": e.service_id,
                "queue_time": e.queue_time.isoformat() if e.queue_time else None,
            }
            for e in result["online_queue_entries"]
        ],
        "visits": [
            {
                "id": v.id,
                "entry_type": "visit",
                "status": v.status,
                "doctor_id": v.doctor_id,
                "visit_date": str(v.visit_date) if v.visit_date else None,
                "cost": float(v.cost) if hasattr(v, "cost") and v.cost else 0,
            }
            for v in result["visits"]
        ],
        "aggregated": result["aggregated"],
    }

    return PatientEntriesResponse(**response)


@router.patch(
    "/patients/{patient_id}/entries/{date}",
    response_model=BatchUpdateResponse,
    summary="Batch-обновление записей пациента",
    responses={
        400: {
            "description": "Batch operation failed — structured error with code and message",
            "model": StructuredErrorResponse,
        },
        409: {
            "description": "Запись занята или для режима скидки требуется согласование",
            "content": {
                "application/json": {
                    "schema": {
                        "type": "object",
                        "properties": {"detail": {"type": "string"}},
                        "required": ["detail"],
                    }
                }
            },
        },
    },
)
async def batch_update_patient_entries(
    http_request: Request,
    patient_id: int = Path(..., description="ID пациента"),
    date: str = Path(..., description="Дата в формате YYYY-MM-DD"),
    request: BatchUpdateRequest = ...,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    """
    ⭐ Атомарное batch-обновление всех записей пациента за день.

    Поддерживаемые действия для каждой записи:
    - update: обновить поля записи
    - cancel: отменить запись
    - create: создать новую запись

    Также можно применить common_updates ко всем записям:
    - payment_type
    - discount_mode
    - notes

    All Free и льготы оформляются отдельной заявкой на согласование.

    Атомарность: если хотя бы одна операция не удалась,
    все изменения откатываются.

    Доступно: Admin, Registrar

    Example Request:
    ```json
    {
      "entries": [
        {"id": 123, "action": "update", "status": "called"},
        {"id": 124, "action": "cancel", "reason": "Patient request"},
        {"id": null, "action": "create", "specialty": "cardiology"}
      ],
      "common_updates": {
        "payment_type": "card",
        "discount_mode": "percent_10"
      }
    }
    ```
    """
    try:
        target_date = datetime.strptime(date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid date format. Use YYYY-MM-DD",
        )

    service = get_batch_patient_service(db)
    # QF-1 (operator attribution, Codex round-2 P1): thread the operator so
    # batch status updates (e.g. the documented {"action":"update",
    # "status":"called"} example) attribute the caller.
    confirmation_bearer = None
    if any(
        a.action == "update"
        and a.status == "confirmed"
        and a.entry_type != "online_queue"
        for a in request.entries
    ):
        from app.services.profile_contact_security import (
            ProfileBearerInvalid,
            capture_profile_bearer,
        )

        try:
            confirmation_bearer = capture_profile_bearer(http_request, current_user)
        except ProfileBearerInvalid:
            db.rollback()
            raise HTTPException(status_code=401, detail="Сеанс недоступен") from None
    result = service.batch_update(
        patient_id,
        target_date,
        request,
        actor_user_id=current_user.id,
        confirmation_bearer=confirmation_bearer,
    )

    if not result.success:
        error_detail = result.error or "Batch update failed"
        if result.error_code:
            error_detail = {"code": result.error_code, "message": error_detail}
        raise HTTPException(
            status_code=(
                status.HTTP_403_FORBIDDEN
                if result.error_code == "queue_call_forbidden"
                else status.HTTP_400_BAD_REQUEST
            ),
            detail=error_detail,
        )

    return result


@router.delete(
    "/patients/{patient_id}/entries/{date}",
    summary="Отменить все записи пациента за день",
    response_model=dict[str, Any],
)
async def cancel_all_patient_entries(
    patient_id: int = Path(..., description="ID пациента"),
    date: str = Path(..., description="Дата в формате YYYY-MM-DD"),
    reason: str = Query("bulk_cancel", description="Причина отмены"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    """
    Отменить ВСЕ записи пациента на указанную дату.

    Это эквивалент вызова batch_update с action="cancel" для всех записей.
    Используется для полной отмены визита пациента.

    Доступно: Admin, Registrar
    """
    try:
        target_date = datetime.strptime(date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid date format. Use YYYY-MM-DD",
        )

    service = get_batch_patient_service(db)

    # Получаем все записи
    entries_data = service.get_patient_entries_for_date(patient_id, target_date)

    # Формируем запрос на отмену всех
    cancel_actions = []

    for entry in entries_data["online_queue_entries"]:
        cancel_actions.append(
            {
                "id": entry.id,
                "entry_type": "online_queue",
                "action": "cancel",
                "reason": reason,
            }
        )

    for visit in entries_data["visits"]:
        cancel_actions.append(
            {
                "id": visit.id,
                "entry_type": "visit",
                "action": "cancel",
                "reason": reason,
            }
        )

    if not cancel_actions:
        return {
            "success": True,
            "message": "No entries to cancel",
            "cancelled_count": 0,
        }

    # Выполняем batch-отмену
    from app.services.batch_patient_service import EntryAction

    request = BatchUpdateRequest(entries=[EntryAction(**a) for a in cancel_actions])

    result = service.batch_update(patient_id, target_date, request)

    return {
        "success": result.success,
        "message": f"Cancelled {len(cancel_actions)} entries",
        "cancelled_count": len(cancel_actions),
        "details": result.updated_entries,
    }

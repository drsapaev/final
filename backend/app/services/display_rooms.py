"""Device-specific routing by the same cabinet strings as display_destination."""

from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.crud.clinic import clinic_today
from app.models.clinic import ClinicSettings, Doctor
from app.models.nurse_workplace import NurseWorkplaceAssignment
from app.models.online_queue import DailyQueue, QueueResource


def cabinet_catalog(db: Session) -> list[str]:
    rows = (
        db.query(Doctor.cabinet)
        .filter(Doctor.active.is_(True))
        .union(
            db.query(QueueResource.default_cabinet).filter(
                QueueResource.active.is_(True)
            ),
            db.query(NurseWorkplaceAssignment.cabinet_override).filter(
                NurseWorkplaceAssignment.is_active.is_(True)
            ),
            db.query(DailyQueue.cabinet_number).filter(
                DailyQueue.active.is_(True), DailyQueue.day == clinic_today(db)
            ),
        )
    )
    return sorted({room.strip() for (room,) in rows if room and room.strip()})


def validate_rooms(db: Session, rooms: list[str] | None) -> None:
    if rooms is not None and (
        not rooms or not set(rooms).issubset(cabinet_catalog(db))
    ):
        raise HTTPException(422, "Select active cabinets")


def _key(device_id: int) -> str:
    return f"display.device.{device_id}.cabinets"


def save_rooms(
    db: Session, device_id: int, rooms: list[str] | None, admin_id: int
) -> None:
    # Caller locks the device or has just inserted it. Commit with the device.
    key = _key(device_id)
    row = db.query(ClinicSettings).filter_by(key=key).first()
    if row is None:
        row = ClinicSettings(key=key, category="display")
        db.add(row)
    row.value = {"cabinets": rooms}
    row.updated_by = admin_id


def load_rooms(db: Session, device_ids: set[int]) -> dict[int, list[str] | None]:
    if not device_ids:
        return {}
    keys = {_key(device_id): device_id for device_id in device_ids}
    # Legacy monitors without a setting keep their existing hall-wide scope.
    result: dict[int, list[str] | None] = dict.fromkeys(device_ids)
    for key, value in db.query(ClinicSettings.key, ClinicSettings.value).filter(
        ClinicSettings.key.in_(keys)
    ):
        rooms = value.get("cabinets", []) if isinstance(value, dict) else []
        if rooms is not None and (
            not isinstance(rooms, list)
            or not all(isinstance(r, str) and r.strip() for r in rooms)
        ):
            rooms = []
        result[keys[key]] = rooms
    return result


def allowed(cabinet: Any, rooms: list[str] | None) -> bool:
    return rooms is None or (isinstance(cabinet, str) and cabinet.strip() in rooms)


def scoped_message(message: dict, rooms: list[str] | None) -> dict | None:
    if rooms is None or message.get("type") in {"announcement", "display_test"}:
        return message
    if message.get("type") == "patient_call":
        return message if allowed(message["data"].get("cabinet"), rooms) else None
    if message.get("type") in {"queue_update", "call_completed"}:
        # Invalidate even when a queue moves OUT of scope. No row data on this path.
        return {"type": "queue_update", "data": {}}
    return None

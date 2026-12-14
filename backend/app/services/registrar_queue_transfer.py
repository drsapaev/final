"""Explicit, audited transfer of a waiting entry between doctor queues."""

from __future__ import annotations

from dataclasses import dataclass

from fastapi import HTTPException
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.crud import appointment as appointment_crud
from app.crud.clinic import clinic_today
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.queue_entry_transfer import QueueEntryTransfer
from app.models.user import User
from app.models.visit import Visit
from app.schemas.registrar_queue_transfer import (
    QueueTransferResponse,
    QueueTransferTarget,
    QueueTransferTargetsResponse,
)
from app.services.appointment_eligibility import ensure_doctor_eligible_for_appointment
from app.services.appointment_slot_guard import lock_doctor_for_slot_reservation
from app.services.queue_service import queue_service


@dataclass(slots=True)
class QueueTransferError(Exception):
    status_code: int
    code: str


_ALLOWED_ROLES = {"admin", "registrar"}
_WAITING = {"waiting", "queued"}
_ACTIVE_APPOINTMENT_STATUSES = {"scheduled", "pending", "paid", "confirmed", "arrived"}


def _require_registrar_role(user: User) -> None:
    role = _role_value(user)
    if role.strip().casefold() not in _ALLOWED_ROLES:
        raise QueueTransferError(403, "transfer_forbidden")


def _role_value(user: User) -> str:
    raw_role = getattr(user, "role", "")
    return str(getattr(raw_role, "value", raw_role) or "").strip()


def _doctor_name(db: Session, doctor: Doctor) -> str:
    user = db.get(User, doctor.user_id) if doctor.user_id else None
    full_name = str(getattr(user, "full_name", "") or "").strip()
    return full_name or f"Врач #{doctor.id}"


def _same_specialty(left: Doctor, right: Doctor) -> bool:
    return str(left.specialty or "").strip().casefold() == str(
        right.specialty or ""
    ).strip().casefold()


def _load_transferable_source(
    db: Session, entry_id: int
) -> tuple[OnlineQueueEntry, DailyQueue, Doctor]:
    entry = db.get(OnlineQueueEntry, entry_id)
    if entry is None:
        raise QueueTransferError(404, "queue_entry_not_found")
    source_queue = db.get(DailyQueue, entry.queue_id)
    if (
        source_queue is None
        or not source_queue.active
        or source_queue.specialist_id is None
        or source_queue.queue_resource_id is not None
    ):
        raise QueueTransferError(409, "source_queue_not_transferable")
    if source_queue.day != clinic_today(db):
        raise QueueTransferError(409, "transfer_only_today")
    if str(entry.status or "").strip().casefold() not in _WAITING:
        raise QueueTransferError(409, "entry_not_waiting")
    source_doctor = db.get(Doctor, source_queue.specialist_id)
    if source_doctor is None:
        raise QueueTransferError(409, "source_doctor_unavailable")
    return entry, source_queue, source_doctor


def _find_targets(
    db: Session, source_queue: DailyQueue, source_doctor: Doctor
) -> list[tuple[DailyQueue, Doctor]]:
    query = (
        db.query(DailyQueue, Doctor)
        .join(Doctor, Doctor.id == DailyQueue.specialist_id)
        .filter(
            DailyQueue.day == source_queue.day,
            DailyQueue.active.is_(True),
            DailyQueue.specialist_id.is_not(None),
            Doctor.active.is_(True),
            Doctor.id != source_doctor.id,
        )
    )
    if source_queue.queue_tag is None:
        query = query.filter(DailyQueue.queue_tag.is_(None))
    else:
        query = query.filter(DailyQueue.queue_tag == source_queue.queue_tag)
    targets: list[tuple[DailyQueue, Doctor]] = []
    for queue, doctor in query.order_by(Doctor.id, DailyQueue.id).all():
        if not _same_specialty(source_doctor, doctor) or not doctor.user_id:
            continue
        try:
            ensure_doctor_eligible_for_appointment(db, doctor.id)
        except HTTPException:
            continue
        targets.append((queue, doctor))
    return targets


class RegistrarQueueTransferService:
    def list_targets(
        self, db: Session, *, entry_id: int, user: User
    ) -> QueueTransferTargetsResponse:
        _require_registrar_role(user)
        entry, source_queue, source_doctor = _load_transferable_source(db, entry_id)
        return QueueTransferTargetsResponse(
            entry_id=entry.id,
            queue_id=source_queue.id,
            number=entry.number,
            doctor_id=source_doctor.id,
            doctor_name=_doctor_name(db, source_doctor),
            cabinet=source_queue.cabinet_number or source_doctor.cabinet,
            queue_tag=source_queue.queue_tag,
            targets=[
                QueueTransferTarget(
                    queue_id=queue.id,
                    doctor_id=doctor.id,
                    doctor_name=_doctor_name(db, doctor),
                    cabinet=queue.cabinet_number or doctor.cabinet,
                )
                for queue, doctor in _find_targets(db, source_queue, source_doctor)
            ],
        )

    def transfer(
        self,
        db: Session,
        *,
        entry_id: int,
        target_queue_id: int,
        user: User,
        expected_source_id: int | None = None,
        expected_number: int | None = None,
        reason_code: str = "doctor_replacement",
    ) -> QueueTransferResponse:
        _require_registrar_role(user)
        entry, initial_source, initial_doctor = _load_transferable_source(db, entry_id)
        if (expected_source_id is not None and initial_source.id != expected_source_id
                or expected_number is not None and entry.number != expected_number):
            raise QueueTransferError(409, "entry_queue_changed")
        if target_queue_id == initial_source.id:
            raise QueueTransferError(422, "target_queue_must_differ")

        # Lock both queue rows in stable order before re-reading the entry.
        # The same row locks serialize number allocation with ordinary queue
        # writers and avoid deadlocks for concurrent opposite-direction moves.
        locked_queues = (
            db.query(DailyQueue)
            .filter(DailyQueue.id.in_([initial_source.id, target_queue_id]))
            .order_by(DailyQueue.id.asc())
            .populate_existing()
            .with_for_update()
            .all()
        )
        queues = {queue.id: queue for queue in locked_queues}
        source_queue = queues.get(initial_source.id)
        target_queue = queues.get(target_queue_id)
        if source_queue is None or target_queue is None:
            raise QueueTransferError(409, "target_queue_unavailable")

        entry = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.id == entry_id)
            .populate_existing()
            .with_for_update()
            .first()
        )
        if entry is None:
            raise QueueTransferError(404, "queue_entry_not_found")
        if (entry.queue_id != source_queue.id
                or (expected_source_id is not None and entry.queue_id != expected_source_id)
                or (expected_number is not None and entry.number != expected_number)):
            raise QueueTransferError(409, "entry_queue_changed")
        if str(entry.status or "").strip().casefold() not in _WAITING:
            raise QueueTransferError(409, "entry_not_waiting")

        source_doctor = db.get(Doctor, source_queue.specialist_id)
        target_doctor = db.get(Doctor, target_queue.specialist_id)
        if (
            not source_queue.active
            or not target_queue.active
            or source_queue.day != clinic_today(db)
            or target_queue.day != source_queue.day
            or source_queue.specialist_id is None
            or target_queue.specialist_id is None
            or source_queue.queue_resource_id is not None
            or target_queue.queue_resource_id is not None
            or target_queue.queue_tag != source_queue.queue_tag
            or source_doctor is None
            or target_doctor is None
            or not source_doctor.active
            or not target_doctor.active
            or not _same_specialty(source_doctor, target_doctor)
            or target_doctor.user_id is None
        ):
            raise QueueTransferError(409, "target_queue_unavailable")
        lock_doctor_for_slot_reservation(db, target_doctor.id)
        try:
            ensure_doctor_eligible_for_appointment(db, target_doctor.id)
        except HTTPException as exc:
            raise QueueTransferError(409, "target_doctor_unavailable") from exc

        # A Visit and its exact linked appointment follow the entry in the
        # same transaction. Ambiguous/finalized records are refused instead
        # of leaving queue ownership and booking ownership disagreeing.
        visit = None
        linked_appointments: list[Appointment] = []
        if entry.visit_id is not None:
            visit = (
                db.query(Visit)
                .filter(Visit.id == entry.visit_id)
                .populate_existing()
                .with_for_update()
                .first()
            )
            if visit is None:
                raise QueueTransferError(409, "linked_visit_unavailable")
            if visit.status.strip().casefold() not in {"open", "waiting", "pending", "confirmed"}:
                raise QueueTransferError(409, "linked_visit_not_waiting")
            if getattr(visit, "started_at", None) or getattr(visit, "started_appointment_id", None):
                raise QueueTransferError(409, "linked_visit_already_started")
            if visit.visit_date is not None and visit.visit_date != source_queue.day:
                raise QueueTransferError(409, "linked_visit_date_mismatch")
            if visit.doctor_id not in (None, source_doctor.id):
                raise QueueTransferError(409, "linked_visit_doctor_mismatch")

            linked_appointments = (
                db.query(Appointment)
                .filter(
                    or_(
                        Appointment.source_visit_id == visit.id,
                        Appointment.id == visit.started_appointment_id,
                    )
                )
                .populate_existing()
                .with_for_update()
                .all()
            )
            for appointment in linked_appointments:
                status = str(appointment.status or "").strip().casefold()
                if status in {"cancelled", "canceled", "completed", "done", "served"}:
                    continue
                if status not in _ACTIVE_APPOINTMENT_STATUSES:
                    raise QueueTransferError(409, "linked_appointment_not_waiting")
                if appointment.appointment_date != source_queue.day:
                    raise QueueTransferError(409, "linked_appointment_date_mismatch")
                if appointment.doctor_id not in (None, source_doctor.id):
                    raise QueueTransferError(409, "linked_appointment_doctor_mismatch")

            active_appointments = [
                appointment
                for appointment in linked_appointments
                if str(appointment.status or "").strip().casefold()
                in _ACTIVE_APPOINTMENT_STATUSES
            ]
            if active_appointments:
                for appointment in active_appointments:
                    if appointment.appointment_time and appointment_crud.is_time_slot_occupied(
                        db,
                        doctor_id=target_doctor.id,
                        appointment_date=appointment.appointment_date,
                        appointment_time=appointment.appointment_time,
                        exclude_appointment_id=appointment.id,
                        duration_minutes_snapshot=appointment.duration_minutes_snapshot,
                    ):
                        raise QueueTransferError(409, "target_appointment_slot_occupied")

        source_number = entry.number
        target_number = queue_service.get_next_queue_number(
            db, daily_queue=target_queue, live_numbering=True
        )
        transfer_record = QueueEntryTransfer(
            entry_id=entry.id,
            queue_day=source_queue.day,
            queue_tag=source_queue.queue_tag,
            source_queue_id=source_queue.id,
            target_queue_id=target_queue.id,
            source_doctor_id=source_doctor.id,
            target_doctor_id=target_doctor.id,
            source_number=source_number,
            target_number=target_number,
            actor_user_id=user.id,
            actor_role_snapshot=_role_value(user),
            reason_code=reason_code,
        )
        db.add(transfer_record)
        entry.queue_id = target_queue.id
        entry.number = target_number
        from datetime import UTC, datetime
        entry.queue_time = datetime.now(UTC)
        if visit is not None:
            visit.doctor_id = target_doctor.id
            for appointment in linked_appointments:
                if str(appointment.status or "").strip().casefold() in _ACTIVE_APPOINTMENT_STATUSES:
                    appointment.doctor_id = target_doctor.id

        try:
            db.flush()
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise QueueTransferError(409, "queue_transfer_conflict") from exc

        return QueueTransferResponse(
            entry_id=entry.id,
            source_queue_id=source_queue.id,
            target_queue_id=target_queue.id,
            source_doctor_id=source_doctor.id,
            target_doctor_id=target_doctor.id,
            source_number=source_number,
            target_number=target_number,
        )


registrar_queue_transfer_service = RegistrarQueueTransferService()

"""Explicit, audited transfer of a waiting entry between doctor queues."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError, IntegrityError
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
from app.services.queue_svc._ticket_visibility import QueueNumberVisibilityError


@dataclass(slots=True)
class QueueTransferError(Exception):
    status_code: int
    code: str


_ALLOWED_ROLES = {"admin", "registrar"}
_WAITING = {"waiting", "queued"}
_ACTIVE_APPOINTMENT_STATUSES = {"scheduled", "pending", "paid", "confirmed", "arrived"}


def _require_registrar_role(user: User) -> None:
    role = _role_value(user)
    if not user.is_active or role.casefold() not in _ALLOWED_ROLES:
        raise QueueTransferError(403, "transfer_forbidden")


def _role_value(user: User) -> str:
    raw_role = getattr(user, "role", "")
    return str(getattr(raw_role, "value", raw_role) or "").strip()


def _doctor_name(db: Session, doctor: Doctor) -> str:
    user = db.get(User, doctor.user_id) if doctor.user_id else None
    full_name = str(getattr(user, "full_name", "") or "").strip()
    return full_name or f"Врач #{doctor.id}"


def _same_specialty(left: Doctor, right: Doctor) -> bool:
    specialty = str(left.specialty or "").strip().casefold()
    return (
        bool(specialty) and specialty == str(right.specialty or "").strip().casefold()
    )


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
    if source_doctor is None or not source_doctor.active:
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
            DailyQueue.queue_resource_id.is_(None),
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
        expected_source_id: int,
        expected_number: int,
        reason_code: str = "doctor_replacement",
    ) -> QueueTransferResponse:
        try:
            return self._transfer(
                db,
                entry_id=entry_id,
                target_queue_id=target_queue_id,
                user=user,
                expected_source_id=expected_source_id,
                expected_number=expected_number,
                reason_code=reason_code,
            )
        except QueueNumberVisibilityError as exc:
            db.rollback()
            raise QueueTransferError(exc.status_code, exc.code) from exc
        except DBAPIError as exc:
            # Locking linked rows or writing history may be denied independently.
            state = getattr(exc.orig, "sqlstate", None) or getattr(
                exc.orig, "pgcode", None
            )
            if state != "42501":
                raise
            db.rollback()
            raise QueueTransferError(503, "queue_transfer_unavailable") from exc

    def _transfer(
        self,
        db: Session,
        *,
        entry_id: int,
        target_queue_id: int,
        user: User,
        expected_source_id: int,
        expected_number: int,
        reason_code: str,
    ) -> QueueTransferResponse:
        _require_registrar_role(user)
        entry, initial_source, _ = _load_transferable_source(db, entry_id)
        if initial_source.id != expected_source_id or entry.number != expected_number:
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
        if entry.queue_id != expected_source_id or entry.number != expected_number:
            raise QueueTransferError(409, "entry_queue_changed")
        if str(entry.status or "").strip().casefold() not in _WAITING:
            raise QueueTransferError(409, "entry_not_waiting")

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
            or target_queue.specialist_id == source_queue.specialist_id
        ):
            raise QueueTransferError(409, "target_queue_unavailable")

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
            if str(visit.status or "").strip().casefold() not in {
                "open",
                "waiting",
                "pending",
                "confirmed",
            }:
                raise QueueTransferError(409, "linked_visit_not_waiting")
            if getattr(visit, "started_at", None) or getattr(
                visit, "started_appointment_id", None
            ):
                raise QueueTransferError(409, "linked_visit_already_started")
            if visit.visit_date is not None and visit.visit_date != source_queue.day:
                raise QueueTransferError(409, "linked_visit_date_mismatch")
            if entry.patient_id is None or entry.patient_id != visit.patient_id:
                raise QueueTransferError(409, "linked_visit_patient_mismatch")
            if visit.doctor_id not in (None, source_queue.specialist_id):
                raise QueueTransferError(409, "linked_visit_doctor_mismatch")
            other_ticket = (
                db.query(OnlineQueueEntry.id)
                .filter(
                    OnlineQueueEntry.visit_id == visit.id,
                    OnlineQueueEntry.id != entry.id,
                    OnlineQueueEntry.status.in_(
                        ("waiting", "queued", "called", "in_progress")
                    ),
                )
                .first()
            )
            if other_ticket is not None:
                raise QueueTransferError(409, "linked_visit_ambiguous")

            linked_appointments = (
                db.query(Appointment)
                .filter(Appointment.source_visit_id == visit.id)
                .order_by(Appointment.id)
                .populate_existing()
                .with_for_update()
                .all()
            )
            if len(linked_appointments) > 1:
                raise QueueTransferError(409, "linked_appointment_ambiguous")
            for appointment in linked_appointments:
                if appointment.patient_id != visit.patient_id:
                    raise QueueTransferError(409, "linked_appointment_patient_mismatch")
                status = str(appointment.status or "").strip().casefold()
                if status not in _ACTIVE_APPOINTMENT_STATUSES:
                    raise QueueTransferError(409, "linked_appointment_not_waiting")
                if appointment.appointment_date != source_queue.day:
                    raise QueueTransferError(409, "linked_appointment_date_mismatch")
                if appointment.doctor_id not in (None, source_queue.specialist_id):
                    raise QueueTransferError(409, "linked_appointment_doctor_mismatch")

        # Existing appointments must be locked before the slot reservation
        # lock. Acquire doctor rows in stable order and refresh both profiles.
        doctors = {
            doctor_id: lock_doctor_for_slot_reservation(db, doctor_id)
            for doctor_id in sorted(
                (source_queue.specialist_id, target_queue.specialist_id)
            )
        }
        source_doctor = doctors[source_queue.specialist_id]
        target_doctor = doctors[target_queue.specialist_id]
        if (
            source_doctor is None
            or target_doctor is None
            or not source_doctor.active
            or not target_doctor.active
            or not _same_specialty(source_doctor, target_doctor)
            or target_doctor.user_id is None
        ):
            raise QueueTransferError(409, "target_queue_unavailable")
        try:
            ensure_doctor_eligible_for_appointment(db, target_doctor.id)
        except HTTPException as exc:
            raise QueueTransferError(409, "target_doctor_unavailable") from exc

        for appointment in linked_appointments:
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
        transferred_at = datetime.now(UTC)
        transfer_record = QueueEntryTransfer(
            transferred_at=transferred_at,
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
        entry.queue_time = transferred_at
        if visit is not None:
            visit.doctor_id = target_doctor.id
            for appointment in linked_appointments:
                appointment.doctor_id = target_doctor.id

        response = QueueTransferResponse(
            entry_id=entry.id,
            source_queue_id=source_queue.id,
            target_queue_id=target_queue.id,
            source_doctor_id=source_doctor.id,
            target_doctor_id=target_doctor.id,
            source_number=source_number,
            target_number=target_number,
        )
        try:
            db.flush()
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise QueueTransferError(409, "queue_transfer_conflict") from exc
        return response


registrar_queue_transfer_service = RegistrarQueueTransferService()

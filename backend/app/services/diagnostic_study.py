"""Diagnostics: separate ordering, registration, acquisition and signature."""

from collections import defaultdict
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy import func, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.crud.clinic import clinic_today
from app.models.audit import AuditLog
from app.models.clinic import Doctor
from app.models.diagnostic_study import (
    DiagnosticAcknowledgement,
    DiagnosticAssignment,
    DiagnosticReferral,
    DiagnosticResult,
)
from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
from app.models.patient import Patient
from app.models.service import Service
from app.models.service_execution import ServiceExecution
from app.models.user import User
from app.models.visit import Visit, VisitService
from app.schemas import diagnostic_study as dto
from app.services import diagnostic_lab
from app.services.nurse_serving_api_service import NurseServingApiService
from app.services.queue_claim_service import ACTIVE_TAG_CLAIM_STATUSES
from app.services.registrar_doctor_eligibility import (
    doctor_booking_unavailable_reason,
    is_named_eligible_real_doctor,
)

IMAGING_TAGS = frozenset(
    {"ultrasound", "uzi", "usg", "xray", "x_ray", "x-ray", "radiology"}
)
ORDERABLE_VISIT_STATES = frozenset(
    {"open", "in_progress", "in_visit", "started", "confirmed", "in_service"}
)


def _audit(db: Session, actor: User, event: str, entity, **values):
    db.add(
        AuditLog(
            action=event,
            event_type=event.upper(),
            entity_type=entity.__tablename__,
            entity_id=entity.id,
            actor_user_id=actor.id,
            actor_type="staff",
            actor_role=actor.role,
            outcome="success",
            payload=values,
        )
    )


def _finish(db):
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(409, "diagnostic_state_changed") from exc


def _doctor(db, actor):
    doctor = db.query(Doctor).filter_by(user_id=actor.id, active=True).first()
    if doctor is None or not is_named_eligible_real_doctor(doctor, actor):
        raise HTTPException(403, "doctor_required")
    return doctor


def _rooms(db):
    return (
        db.query(QueueResource)
        .filter(
            QueueResource.active.is_(True), QueueResource.queue_tag.in_(IMAGING_TAGS)
        )
        .order_by(QueueResource.id)
    )


def signers(db):
    result = defaultdict(set)
    for assignment, doctor, user in (
        db.query(DiagnosticAssignment, Doctor, User)
        .join(Doctor, Doctor.id == DiagnosticAssignment.doctor_id)
        .join(User, User.id == Doctor.user_id)
        .filter(DiagnosticAssignment.active.is_(True))
    ):
        if is_named_eligible_real_doctor(doctor, user):
            result[assignment.queue_resource_id].add(doctor.id)
    return result


def assignments(db):
    doctors = [
        dto.Person(id=d.id, name=u.full_name)
        for d, u in db.query(Doctor, User)
        .join(User, User.id == Doctor.user_id)
        .order_by(Doctor.id)
        if is_named_eligible_real_doctor(d, u)
    ]
    active = signers(db)
    return dto.Assignments(
        doctors=doctors,
        rooms=[
            dto.Room(id=r.id, name=r.display_name, doctor_ids=sorted(active[r.id]))
            for r in _rooms(db)
        ],
    )


def assign(db, actor, data):
    room = (
        _rooms(db)
        .filter(QueueResource.id == data.queue_resource_id)
        .with_for_update()
        .first()
    )
    doctor = db.get(Doctor, data.doctor_id)
    if (
        not room
        or not doctor
        or (
            data.active
            and not is_named_eligible_real_doctor(doctor, db.get(User, doctor.user_id))
        )
    ):
        raise HTTPException(422, "invalid_diagnostic_assignment")
    row = (
        db.query(DiagnosticAssignment)
        .filter_by(queue_resource_id=room.id, doctor_id=doctor.id)
        .first()
    )
    if row is None:
        if not data.active:
            raise HTTPException(409, "missing_diagnostic_assignment")
        row = DiagnosticAssignment(queue_resource_id=room.id, doctor_id=doctor.id)
        db.add(row)
    row.active = data.active
    row.updated_by = actor.id
    db.flush()
    _audit(
        db,
        actor,
        "diagnostic_assignment",
        row,
        doctor_id=doctor.id,
        room_id=room.id,
        active=data.active,
    )
    _finish(db)
    return assignments(db)


def my_rooms(db, actor):
    doctor = _doctor(db, actor)
    return [
        dto.Person(id=r.id, name=r.display_name)
        for r in _rooms(db)
        .join(
            DiagnosticAssignment,
            DiagnosticAssignment.queue_resource_id == QueueResource.id,
        )
        .filter(
            DiagnosticAssignment.active.is_(True),
            DiagnosticAssignment.doctor_id == doctor.id,
        )
    ]


def _assigned(db, actor, room_id):
    doctor = _doctor(db, actor)
    row = (
        db.query(DiagnosticAssignment)
        .filter_by(doctor_id=doctor.id, queue_resource_id=room_id, active=True)
        .join(QueueResource, QueueResource.id == DiagnosticAssignment.queue_resource_id)
        .filter(
            QueueResource.active.is_(True), QueueResource.queue_tag.in_(IMAGING_TAGS)
        )
        .with_for_update(of=DiagnosticAssignment)
        .first()
    )
    if row is None:
        raise HTTPException(403, "room_assignment_required")
    return doctor


class DiagnosticStation(NurseServingApiService):
    """Same station locks, claims, service attempts and audit, separate role entitlement."""

    def _active_assignment_or_error(
        self, user_id, queue_resource_id, *, for_write=False
    ):
        return _assigned(self.db, self.db.get(User, user_id), queue_resource_id)

    def _require_claim_or_handover(self, user_id, resource, entry):
        owner = entry.called_by_user_id
        if (
            owner is not None
            and owner != user_id
            and owner in self._eligible_claim_owners({owner}, resource)
        ):
            raise HTTPException(409, "not_your_call")

    def mark_called_absent(self, actor, room_id, entry_id, audit):
        resource, _, entry = self._terminal_entry(
            actor.id, room_id, entry_id, allowed_from=("called",)
        )
        self._require_claim_or_handover(actor.id, resource, entry)
        return self.mark_entry_no_show(
            actor.id,
            room_id,
            entry_id,
            acting_username=actor.username,
            audit_context=audit,
        )

    def interrupt_entry(self, actor, room_id, entry_id, reason, audit):
        resource, _, entry = self._terminal_entry(
            actor.id, room_id, entry_id, allowed_from=("called", "in_progress")
        )
        self._require_claim_or_handover(actor.id, resource, entry)
        return self.mark_entry_incomplete(
            actor.id,
            room_id,
            entry_id,
            reason,
            acting_username=actor.username,
            audit_context=audit,
        )

    def _effective_cabinet(self, assignment, resource):
        return resource.default_cabinet

    def _authorize_execution_terminal(self, execution, user_id):
        resource, entry = self._execution_station_or_error(execution)
        self._active_assignment_or_error(user_id, resource.id)
        self._require_claim_or_handover(user_id, resource, entry)
        return resource, entry


def _available(db):
    rooms = defaultdict(list)
    supported = IMAGING_TAGS | diagnostic_lab.LAB_TAGS
    for room in db.query(QueueResource).filter(
        QueueResource.active.is_(True), QueueResource.queue_tag.in_(supported)
    ):
        rooms[room.queue_tag].append(room)
    assigned = signers(db)
    lab_codes = (
        diagnostic_lab.available_codes(db)
        if rooms.keys() & diagnostic_lab.LAB_TAGS
        else set()
    )
    for service in (
        db.query(Service)
        .filter(
            Service.active.is_(True),
            Service.queue_tag.in_(supported),
            Service.price > 0,
        )
        .order_by(Service.name, Service.id)
    ):
        matches = rooms[service.queue_tag]
        if len(matches) != 1:
            continue
        if service.queue_tag in diagnostic_lab.LAB_TAGS:
            if not diagnostic_lab.has_binding(service, lab_codes):
                continue
        elif not assigned[matches[0].id]:
            continue
        if not doctor_booking_unavailable_reason(service, set(rooms)):
            yield service, matches[0]


def services(db, actor):
    _doctor(db, actor)
    return [
        dto.StudyService(
            id=s.id,
            name=s.name,
            price=s.price,
            currency=s.currency or "UZS",
            queue_tag=s.queue_tag,
        )
        for s, _ in _available(db)
    ]


def _patient_name(patient):
    return " ".join(
        filter(None, (patient.last_name, patient.first_name, patient.middle_name))
    )


def order(db, actor, data):
    doctor = _doctor(db, actor)
    visit = (
        db.query(Visit)
        .filter_by(id=data.source_visit_id, doctor_id=doctor.id)
        .with_for_update()
        .first()
    )
    if not visit:
        raise HTTPException(404, "visit_not_found")
    previous = (
        db.query(DiagnosticReferral)
        .filter_by(
            source_visit_id=visit.id,
            service_id=data.service_id,
            source_doctor_id=doctor.id,
            repeat_of_id=None,
        )
        .first()
    )
    if previous:
        return dto.Referral(
            id=previous.id, status="confirmed" if previous.visit_id else "pending"
        )
    if visit.status.lower() not in ORDERABLE_VISIT_STATES:
        raise HTTPException(409, "visit_not_open")
    room = next((r for s, r in _available(db) if s.id == data.service_id), None)
    if room is None:
        raise HTTPException(422, "study_unavailable")
    row = DiagnosticReferral(
        source_visit_id=visit.id,
        patient_id=visit.patient_id,
        service_id=data.service_id,
        source_doctor_id=doctor.id,
        queue_resource_id=room.id,
    )
    db.add(row)
    db.flush()
    _audit(db, actor, "diagnostic_ordered", row)
    response = dto.Referral(id=row.id, status="pending")
    _finish(db)
    return response


def _repeat_receipt(row):
    return dto.RepeatReferral(
        id=row.id,
        status="confirmed" if row.visit_id is not None else "pending",
        repeat_of_id=row.repeat_of_id,
        repeat_version=row.repeat_version,
    )


def repeat_order(db, actor, referral_id, data):
    """Order a distinct paid study from the exact result the doctor reviewed."""
    doctor = _doctor(db, actor)
    visit = (
        db.query(Visit)
        .filter_by(
            id=data.source_visit_id, doctor_id=doctor.id, patient_id=data.patient_id
        )
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not visit:
        raise HTTPException(404, "visit_not_found")
    original = (
        db.query(DiagnosticReferral)
        .filter_by(
            id=referral_id,
            source_visit_id=visit.id,
            patient_id=visit.patient_id,
            source_doctor_id=doctor.id,
        )
        .first()
    )
    if not original:
        raise HTTPException(404, "referral_not_found")
    # The source visit lock serializes first orders, repeats and closure.
    # A retry of an already committed action is a read even after closure.
    request_id = str(data.request_id)
    previous = db.query(DiagnosticReferral).filter_by(repeat_of_id=original.id).first()
    if previous:
        if (
            previous.repeat_request_id == request_id
            and previous.repeat_version == data.expected_version
            and previous.repeat_reason == data.repeat_reason
        ):
            return _repeat_receipt(previous)
        raise HTTPException(409, "repeat_already_ordered")
    if visit.status.lower() not in ORDERABLE_VISIT_STATES:
        raise HTTPException(409, "visit_not_open")
    if not original.visit_service_id:
        raise HTTPException(409, "signed_result_required")
    line = (
        db.query(VisitService)
        .filter_by(
            id=original.visit_service_id,
            visit_id=original.visit_id,
            service_id=original.service_id,
        )
        .with_for_update()
        .first()
    )
    if not line:
        raise HTTPException(409, "signed_result_required")
    signed = _reports(db, doctor).filter(DiagnosticReferral.id == original.id).first()
    if signed:
        if signed[1].version != data.expected_version:
            raise HTTPException(409, "result_version_conflict")
    else:
        diagnostic_lab.locked_release(
            db, doctor, line, original.id, data.expected_version
        )
    room = next((r for s, r in _available(db) if s.id == original.service_id), None)
    if room is None:
        raise HTTPException(422, "study_unavailable")
    row = DiagnosticReferral(
        source_visit_id=visit.id,
        patient_id=visit.patient_id,
        source_doctor_id=doctor.id,
        service_id=original.service_id,
        queue_resource_id=room.id,
        repeat_of_id=original.id,
        repeat_version=data.expected_version,
        repeat_reason=data.repeat_reason,
        repeat_request_id=request_id,
    )
    db.add(row)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(409, "diagnostic_state_changed") from exc
    _audit(
        db,
        actor,
        "diagnostic_repeated",
        row,
        repeat_of_id=original.id,
        repeat_version=data.expected_version,
    )
    response = _repeat_receipt(row)
    _finish(db)
    return response


def pending(db):
    today = clinic_today(db)
    available = {(s.id, r.id): s for s, r in _available(db)}
    active_tickets = (
        db.query(OnlineQueueEntry.id)
        .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
        .filter(
            DailyQueue.active.is_(True),
            DailyQueue.day == today,
            DailyQueue.queue_resource_id == DiagnosticReferral.queue_resource_id,
            OnlineQueueEntry.patient_id == DiagnosticReferral.patient_id,
            OnlineQueueEntry.status.in_(ACTIVE_TAG_CLAIM_STATUSES),
        )
        .correlate(DiagnosticReferral)
        .exists()
    )
    rows = (
        db.query(DiagnosticReferral, Patient, Service, QueueResource, active_tickets)
        .join(Patient, Patient.id == DiagnosticReferral.patient_id)
        .join(Service, Service.id == DiagnosticReferral.service_id)
        .join(QueueResource, QueueResource.id == DiagnosticReferral.queue_resource_id)
        .filter(DiagnosticReferral.visit_id.is_(None))
        .order_by(DiagnosticReferral.id)
    )
    result = []
    for row, patient, service, room, occupied in rows:
        reason = None
        if not service.active or not service.price or service.price <= 0:
            reason = "service"
        elif not room.active or room.queue_tag != service.queue_tag:
            reason = "room"
        elif (service.id, room.id) not in available:
            reason = "release"
        elif occupied:
            reason = "active_ticket"
        result.append(
            dto.Pending(
                id=row.id,
                repeat_of_id=row.repeat_of_id,
                patient_id=patient.id,
                patient_name=_patient_name(patient),
                source_visit_id=row.source_visit_id,
                service_id=service.id,
                service_name=service.name,
                price=service.price or 0,
                currency=service.currency or "UZS",
                queue_tag=room.queue_tag,
                queue_resource_id=room.id,
                unavailable_reason=reason,
                visit_date=today,
            )
        )
    return result


def confirm_in_cart(db, actor, cart, visits):
    """Bind every quoted line of a single ticket before the cart commits."""
    if cart.diagnostic_referral_id is None:
        return
    ids = [cart.diagnostic_referral_id, *cart.additional_diagnostic_referral_ids]
    if (
        not actor.is_active
        or not cart.today_only
        or not cart.quote_token
        or len(visits) != 1
        or len(cart.visits) != 1
        or cart.all_free
        or cart.discount_mode != "none"
    ):
        raise HTTPException(422, "single_confirmed_study_required")
    rows = (
        db.query(DiagnosticReferral)
        .filter(
            DiagnosticReferral.id.in_(ids),
            DiagnosticReferral.patient_id == cart.patient_id,
        )
        .order_by(DiagnosticReferral.id)
        .with_for_update()
        .populate_existing()
        .all()
    )
    if len(rows) != len(ids) or any(row.visit_id is not None for row in rows):
        raise HTTPException(409, "referral_unavailable")
    first = rows[0]
    requested = cart.visits[0]
    visit = visits[0]
    service_ids = {row.service_id for row in rows}
    if (
        requested.doctor_id is not None
        or len(requested.services) != len(ids)
        or len(service_ids) != len(ids)
        or {item.service_id for item in requested.services} != service_ids
        or any(
            item.quantity != 1 or item.custom_price is not None
            for item in requested.services
        )
        or visit.patient_id != first.patient_id
        or visit.id == first.source_visit_id
        or any(
            row.source_visit_id != first.source_visit_id
            or row.source_doctor_id != first.source_doctor_id
            or row.queue_resource_id != first.queue_resource_id
            for row in rows
        )
    ):
        raise HTTPException(409, "referral_mismatch")
    db.flush()
    lines = db.query(VisitService).filter_by(visit_id=visit.id).all()
    by_service = {line.service_id: line for line in lines}
    tickets = (
        db.query(OnlineQueueEntry)
        .join(DailyQueue, DailyQueue.id == OnlineQueueEntry.queue_id)
        .filter(
            OnlineQueueEntry.visit_id == visit.id,
            OnlineQueueEntry.patient_id == first.patient_id,
            DailyQueue.queue_resource_id == first.queue_resource_id,
            DailyQueue.specialist_id.is_(None),
        )
        .count()
    )
    available = {
        s.id
        for s, room in _available(db)
        if room.id == first.queue_resource_id
        and (len(ids) == 1 or room.queue_tag in diagnostic_lab.LAB_TAGS)
    }
    if (
        len(lines) != len(ids)
        or set(by_service) != service_ids
        or any(line.qty != 1 or not line.price or line.price <= 0 for line in lines)
        or len({line.currency or "UZS" for line in lines}) != 1
        or tickets != 1
        or not service_ids.issubset(available)
    ):
        raise HTTPException(409, "study_ticket_not_confirmed")
    now = datetime.now(UTC)
    for row in rows:
        line = by_service[row.service_id]
        row.visit_id = visit.id
        row.visit_service_id = line.id
        row.confirmed_by = actor.id
        row.confirmed_at = now
        row.price = line.price
        row.currency = line.currency or "UZS"
        _audit(db, actor, "diagnostic_confirmed", row, visit_service_id=line.id)
    db.flush()


def _latest(db):
    return (
        db.query(
            DiagnosticResult.visit_service_id.label("line"),
            func.max(DiagnosticResult.version).label("version"),
        )
        .group_by(DiagnosticResult.visit_service_id)
        .subquery()
    )


def _completed(db, room_id):
    return (
        db.query(ServiceExecution, VisitService, Visit, Patient)
        .join(VisitService, VisitService.id == ServiceExecution.visit_service_id)
        .join(Visit, Visit.id == VisitService.visit_id)
        .join(Patient, Patient.id == Visit.patient_id)
        .join(OnlineQueueEntry, OnlineQueueEntry.id == ServiceExecution.queue_entry_id)
        .join(DailyQueue, DailyQueue.id == OnlineQueueEntry.queue_id)
        .filter(
            DailyQueue.queue_resource_id == room_id,
            DailyQueue.specialist_id.is_(None),
            OnlineQueueEntry.visit_id == Visit.id,
            OnlineQueueEntry.patient_id == Patient.id,
            ServiceExecution.status == "completed",
            ServiceExecution.queue_resource_id == room_id,
            ServiceExecution.routing_service_id == VisitService.service_id,
            ServiceExecution.routing_queue_tag_snapshot.in_(IMAGING_TAGS),
            ServiceExecution.performed_by_user_id.isnot(None),
            Visit.status.notin_(("cancelled", "canceled", "no_show")),
        )
    )


def _decode_cursor(cursor, *, room=False):
    if cursor is None:
        return None
    try:
        marker, raw_id = cursor.split("|")
        identity = int(raw_id)
        if not 0 < identity <= 2147483647:
            raise ValueError
        if room:
            if marker not in {"0", "1"}:
                raise ValueError
            return marker == "1", identity
        stamp = datetime.fromisoformat(marker)
        if stamp.isoformat(timespec="microseconds") != marker:
            raise ValueError
        return stamp, identity
    except ValueError:
        raise HTTPException(422, "invalid_diagnostic_cursor") from None


def studies(db, actor, room_id, *, limit=25, cursor=None):
    _assigned(db, actor, room_id)
    latest = _latest(db)
    query = (
        _completed(db, room_id)
        .outerjoin(latest, latest.c.line == VisitService.id)
        .outerjoin(
            DiagnosticResult,
            (DiagnosticResult.visit_service_id == VisitService.id)
            & (DiagnosticResult.version == latest.c.version),
        )
        .add_columns(DiagnosticResult)
        .order_by(DiagnosticResult.version.isnot(None), ServiceExecution.id.desc())
    )
    before = _decode_cursor(cursor, room=True)
    if before is not None:
        signed, identity = before
        older = ServiceExecution.id < identity
        # Unsigned rows come first, then each group is newest execution first.
        query = query.filter(
            (DiagnosticResult.version.isnot(None) & older)
            if signed
            else (DiagnosticResult.version.isnot(None) | older)
        )
    rows = query.limit(limit + 1).all()
    results = [
        dto.Study(
            execution_id=e.id,
            visit_id=v.id,
            patient_id=p.id,
            patient_name=_patient_name(p),
            service_name=line.name,
            version=result.version if result else 0,
            conclusion=result.conclusion if result else None,
        )
        for e, line, v, p, result in rows[:limit]
    ]
    if len(rows) > limit:
        last = results[-1]
        last.next_cursor = f"{int(last.version > 0)}|{last.execution_id}"
    return results


def sign(db, actor, room_id, execution_id, data):
    doctor = _assigned(db, actor, room_id)
    completed = (
        _completed(db, room_id)
        .filter(ServiceExecution.id == execution_id)
        .with_for_update(of=(Visit, VisitService))
        .first()
    )
    if not completed:
        raise HTTPException(409, "completed_study_required")
    execution, line, visit, patient = completed
    latest = (
        db.query(DiagnosticResult)
        .filter_by(visit_service_id=line.id)
        .order_by(DiagnosticResult.version.desc())
        .first()
    )
    if data.expected_version != (latest.version if latest else 0):
        raise HTTPException(409, "result_version_conflict")
    result = DiagnosticResult(
        execution_id=execution.id,
        visit_service_id=line.id,
        visit_id=visit.id,
        service_id=line.service_id,
        patient_id=patient.id,
        signed_by=doctor.id,
        version=data.expected_version + 1,
        conclusion=data.conclusion,
    )
    db.add(result)
    db.flush()
    if latest is None:
        from app.services.diagnostic_completion import complete_imaging_visit

        complete_imaging_visit(db, visit, execution, actor, IMAGING_TAGS)
    _audit(db, actor, "diagnostic_signed", result, version=result.version)
    response = dto.Version(version=result.version)
    _finish(db)
    return response


def _reports(db, doctor):
    latest = _latest(db)
    return (
        db.query(
            DiagnosticReferral,
            DiagnosticResult,
            VisitService,
            Patient,
            DiagnosticAcknowledgement,
        )
        .join(VisitService, VisitService.id == DiagnosticReferral.visit_service_id)
        .join(Patient, Patient.id == DiagnosticReferral.patient_id)
        .join(
            DiagnosticResult,
            (DiagnosticResult.visit_service_id == VisitService.id)
            & (DiagnosticResult.patient_id == Patient.id)
            & (DiagnosticResult.visit_id == DiagnosticReferral.visit_id)
            & (DiagnosticResult.service_id == DiagnosticReferral.service_id),
        )
        .join(
            latest,
            (latest.c.line == VisitService.id)
            & (latest.c.version == DiagnosticResult.version),
        )
        .outerjoin(
            DiagnosticAcknowledgement,
            DiagnosticAcknowledgement.result_id == DiagnosticResult.id,
        )
        .filter(DiagnosticReferral.source_doctor_id == doctor.id)
    )


def inbox(db, actor, visit_id=None, *, limit=25, cursor=None):
    doctor = _doctor(db, actor)
    query = _reports(db, doctor)
    if visit_id is not None:
        query = query.filter(DiagnosticReferral.source_visit_id == visit_id)
    before = _decode_cursor(cursor)
    if before is not None:
        query = query.filter(
            tuple_(
                diagnostic_lab.signed_key(db, DiagnosticResult.signed_at),
                DiagnosticReferral.id,
            )
            < before
        )
    # Fetch a bounded prefix from each source and merge BEFORE formatting,
    # enrichment or audit. A referral identifies one current release.
    imaging = (
        query.order_by(DiagnosticResult.signed_at.desc(), DiagnosticReferral.id.desc())
        .limit(limit + 1)
        .all()
    )
    labs = diagnostic_lab.released(
        db, doctor, visit_id=visit_id, before=before, limit=limit + 1
    )
    ordered = [(row[1].signed_at, row[0].id, row) for row in imaging]
    ordered.extend((row[3].finalized_at, row[0].id, row) for row in labs)
    ordered.sort(key=lambda item: item[:2], reverse=True)
    results = []
    for signed_at, _, entry in ordered[:limit]:
        if isinstance(entry[1], DiagnosticResult):
            row, result, line, patient, ack = entry
            results.append(
                dto.Result(
                    id=row.id,
                    repeat_of_id=row.repeat_of_id,
                    repeat_version=row.repeat_version,
                    repeat_reason=row.repeat_reason,
                    source_visit_id=row.source_visit_id,
                    visit_id=result.visit_id,
                    patient_id=patient.id,
                    patient_name=_patient_name(patient),
                    service_name=line.name,
                    execution_id=result.execution_id,
                    version=result.version,
                    conclusion=result.conclusion,
                    signed_at=signed_at,
                    signed_by=result.signed_by,
                    acknowledged=ack is not None,
                )
            )
            continue
        row, line, patient, report, event, reviewed = entry
        results.append(
            dto.Result(
                id=row.id,
                repeat_of_id=row.repeat_of_id,
                repeat_version=row.repeat_version,
                repeat_reason=row.repeat_reason,
                source_visit_id=row.source_visit_id,
                visit_id=row.visit_id,
                patient_id=patient.id,
                patient_name=_patient_name(patient),
                service_name=line.name,
                execution_id=None,
                lab_order_id=report.order_id,
                lab_report_id=report.id,
                version=report.id,
                conclusion=diagnostic_lab.conclusion(db, report),
                signed_at=report.finalized_at,
                signed_by=None,
                signed_by_user_id=event.actor_user_id,
                acknowledged=reviewed,
            )
        )
        _audit(db, actor, "diagnostic_lab_read", report, referral_id=row.id)
    if results:
        # Grouped lookups preserve one result per referral, including older
        # studies with the same service code and their separate review states.
        children = dict(
            db.query(DiagnosticReferral.repeat_of_id, DiagnosticReferral.id)
            .filter(
                DiagnosticReferral.source_doctor_id == doctor.id,
                DiagnosticReferral.repeat_of_id.in_([item.id for item in results]),
            )
            .all()
        )
        active = set(
            db.query(Visit.id, Visit.patient_id)
            .filter(
                Visit.doctor_id == doctor.id,
                Visit.id.in_({item.source_visit_id for item in results}),
                func.lower(Visit.status).in_(ORDERABLE_VISIT_STATES),
            )
            .all()
        )
        for item in results:
            item.next_referral_id = children.get(item.id)
            item.can_repeat = (
                item.id not in children
                and (item.source_visit_id, item.patient_id) in active
            )
    if any(result.lab_report_id is not None for result in results):
        _finish(db)
    if len(ordered) > limit:
        last = results[-1]
        last.next_cursor = (
            f"{last.signed_at.isoformat(timespec='microseconds')}|{last.id}"
        )
    return results


def acknowledge(db, actor, referral_id, data):
    doctor = _doctor(db, actor)
    line = (
        db.query(VisitService)
        .join(
            DiagnosticReferral, DiagnosticReferral.visit_service_id == VisitService.id
        )
        .filter(
            DiagnosticReferral.id == referral_id,
            DiagnosticReferral.source_doctor_id == doctor.id,
        )
        .with_for_update(of=VisitService)
        .first()
    )
    if not line:
        raise HTTPException(404, "referral_not_found")
    record = _reports(db, doctor).filter(DiagnosticReferral.id == referral_id).first()
    if not record:
        report = diagnostic_lab.acknowledge(db, doctor, line, referral_id, data.version)
        if report is not None:
            _audit(
                db,
                actor,
                "diagnostic_lab_acknowledged",
                report,
                referral_id=referral_id,
            )
            _finish(db)
        return data
    if record[1].version != data.version:
        raise HTTPException(409, "result_version_conflict")
    if record[4] is None:
        result = record[1]
        db.add(
            DiagnosticAcknowledgement(result_id=result.id, acknowledged_by=doctor.id)
        )
        _audit(db, actor, "diagnostic_acknowledged", result, version=result.version)
        _finish(db)
    return data

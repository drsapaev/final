"""Diagnostics: separate ordering, registration, acquisition and signature."""

from collections import defaultdict
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy import func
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
from app.services.registrar_doctor_eligibility import (
    doctor_booking_unavailable_reason,
    is_named_eligible_real_doctor,
)

IMAGING_TAGS = frozenset(
    {"ultrasound", "uzi", "usg", "xray", "x_ray", "x-ray", "radiology"}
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

    def mark_called_absent(self, actor, room_id, entry_id, audit):
        resource, _, entry = self._terminal_entry(
            actor.id, room_id, entry_id, allowed_from=("called",)
        )
        owner = entry.called_by_user_id
        if (
            owner is not None
            and owner != actor.id
            and owner in self._eligible_claim_owners({owner}, resource)
        ):
            raise HTTPException(409, "not_your_call")
        return self.mark_entry_no_show(
            actor.id,
            room_id,
            entry_id,
            acting_username=actor.username,
            audit_context=audit,
        )

    def _effective_cabinet(self, assignment, resource):
        return resource.default_cabinet

    def _authorize_execution_terminal(self, execution, user_id):
        resource, entry = self._execution_station_or_error(execution)
        self._active_assignment_or_error(user_id, resource.id)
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
        )
        .first()
    )
    if previous:
        return dto.Referral(
            id=previous.id, status="confirmed" if previous.visit_id else "pending"
        )
    if visit.status.lower() not in {
        "open",
        "in_progress",
        "in_visit",
        "started",
        "confirmed",
        "in_service",
    }:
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


def pending(db):
    today = clinic_today(db)
    available = {(s.id, r.id): s for s, r in _available(db)}
    rows = (
        db.query(DiagnosticReferral, Patient)
        .join(Patient, Patient.id == DiagnosticReferral.patient_id)
        .filter(DiagnosticReferral.visit_id.is_(None))
        .order_by(DiagnosticReferral.id)
    )
    return [
        dto.Pending(
            id=row.id,
            patient_id=patient.id,
            patient_name=_patient_name(patient),
            source_visit_id=row.source_visit_id,
            service_id=s.id,
            service_name=s.name,
            price=s.price,
            currency=s.currency or "UZS",
            queue_tag=s.queue_tag,
            visit_date=today,
        )
        for row, patient in rows
        if (s := available.get((row.service_id, row.queue_resource_id)))
    ]


def confirm_in_cart(db, actor, cart, visits):
    """Called AFTER canonical pricing and ticket allocation and BEFORE their commit."""
    if cart.diagnostic_referral_id is None:
        return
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
    row = (
        db.query(DiagnosticReferral)
        .filter_by(id=cart.diagnostic_referral_id, patient_id=cart.patient_id)
        .with_for_update()
        .first()
    )
    if not row or row.visit_id is not None:
        raise HTTPException(409, "referral_unavailable")
    requested = cart.visits[0]
    visit = visits[0]
    items = requested.services
    if (
        requested.doctor_id is not None
        or len(items) != 1
        or items[0].quantity != 1
        or items[0].custom_price is not None
        or items[0].service_id != row.service_id
        or visit.patient_id != row.patient_id
        or visit.id == row.source_visit_id
    ):
        raise HTTPException(409, "referral_mismatch")
    db.flush()
    line = (
        db.query(VisitService)
        .filter_by(visit_id=visit.id, service_id=row.service_id)
        .one_or_none()
    )
    entry = (
        db.query(OnlineQueueEntry)
        .join(DailyQueue, DailyQueue.id == OnlineQueueEntry.queue_id)
        .filter(
            OnlineQueueEntry.visit_id == visit.id,
            OnlineQueueEntry.patient_id == row.patient_id,
            DailyQueue.queue_resource_id == row.queue_resource_id,
            DailyQueue.specialist_id.is_(None),
        )
        .first()
    )
    available = any(
        s.id == row.service_id and r.id == row.queue_resource_id
        for s, r in _available(db)
    )
    if (
        not line
        or line.qty != 1
        or not line.price
        or line.price <= 0
        or not entry
        or not available
    ):
        raise HTTPException(409, "study_ticket_not_confirmed")
    row.visit_id = visit.id
    row.visit_service_id = line.id
    row.confirmed_by = actor.id
    row.confirmed_at = datetime.now(UTC)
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


def studies(db, actor, room_id):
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
    return [
        dto.Study(
            execution_id=e.id,
            visit_id=v.id,
            patient_id=p.id,
            patient_name=_patient_name(p),
            service_name=line.name,
            version=result.version if result else 0,
            conclusion=result.conclusion if result else None,
        )
        for e, line, v, p, result in query
    ]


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
    # Only this referral owns a separate one-line visit. A signed execution
    # in a mixed visit cannot complete other services or the consultation.
    if latest is None and visit.status in {"open", "in_progress"}:
        referral = (
            db.query(DiagnosticReferral.id)
            .filter_by(
                visit_service_id=line.id,
                visit_id=visit.id,
                patient_id=patient.id,
                queue_resource_id=room_id,
                service_id=line.service_id,
            )
            .first()
        )
        if (
            referral
            and db.query(VisitService.id).filter_by(visit_id=visit.id).count() == 1
        ):
            from app.services.visit_lifecycle_service import VisitLifecycleService

            VisitLifecycleService(db).complete_visit(
                visit_id=visit.id,
                current_user=actor,
                commit=False,
                from_status=("open", "in_progress"),
                completed_by_user_id=actor.id,
            )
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


def inbox(db, actor, visit_id=None):
    doctor = _doctor(db, actor)
    query = _reports(db, doctor)
    if visit_id is not None:
        query = query.filter(DiagnosticReferral.source_visit_id == visit_id)
    results = [
        dto.Result(
            id=row.id,
            source_visit_id=row.source_visit_id,
            visit_id=result.visit_id,
            patient_id=patient.id,
            patient_name=_patient_name(patient),
            service_name=line.name,
            execution_id=result.execution_id,
            version=result.version,
            conclusion=result.conclusion,
            signed_at=result.signed_at,
            signed_by=result.signed_by,
            acknowledged=ack is not None,
        )
        for row, result, line, patient, ack in query.order_by(
            DiagnosticResult.id.desc()
        )
    ]
    for row, line, patient, report, event, reviewed in diagnostic_lab.released(
        db, doctor, visit_id=visit_id
    ):
        results.append(
            dto.Result(
                id=row.id,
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
    if any(result.lab_report_id is not None for result in results):
        _finish(db)
    return sorted(
        results, key=lambda result: result.signed_at.timestamp(), reverse=True
    )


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

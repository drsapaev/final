"""AUTO-GENERATED SPLIT MODULE — see _helpers.py for shared state.

Split from doctor_integration.py (1900 LOC god file → modular).
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import partial

from anyio import from_thread

from app.api.v1.endpoints.doctor_integration._helpers import *  # noqa: F401, F403
from app.api.v1.endpoints.doctor_integration._helpers import (  # noqa: F401
    DOCTOR_QUEUE_ALLOWED_TAGS,
    DOCTOR_QUEUE_SPECIALTY_VARIANTS,
    ScheduleNextVisitRequest,
    ScheduleNextVisitResponse,
    ScheduleNextVisitService,
    _doctor_queue_action_flags,
    _doctor_queue_available_actions,
    _doctor_schedule_patient_context_exists,
    _ensure_legacy_complete_doctor_access,
    _ensure_schedule_next_patient_access,
    _ensure_visit_doctor_access,
    _normalize_queue_specialty,
    _resolve_complete_doctor_access,
    _resolve_queue_allowed_tags,
    _resolve_queue_specialty_variants,
    _serialize_queue_doctor,
    _visit_filter_doctor_id,
    router,
)
from app.core.roles import is_doctor_role_spelling
from app.crud.queue_call_order import waiting_call_order
from app.crud.visit_appointment_pairing import (
    AmbiguousAppointmentPairingError,
    capture_started_appointment,
    lock_paired_appointment,
    move_paired_appointment_to_day,
)
from app.models.enums import (
    AppointmentStatus,
    can_transition_status,
    normalize_appointment_status,
)
from app.models.visit import Visit
from app.schemas.doctor_queue import (
    DoctorQueueStartVisitResponse,
    DoctorQueueTodayResponse,
)
from app.services.emr_completion_policy import (
    EMR_REQUIRED_DETAIL,
    requires_saved_emr,
)
from app.services.emr_completion_policy import (
    saved_emr_pairs as get_saved_emr_pairs,
)


def _stage_locked_appointment_completion(
    appointment,
    *,
    completed_by_user_id: int | None = None,
    completed_as_covering: bool = False,
) -> None:
    """Validate the legacy paid-to-completed shortcut without reopening terminals.

    Existing queue flows complete paid appointments directly. Validate both
    canonical legs in memory in the same transaction, without emitting a
    separate in-visit commit or its side effects. Fresh completions record the
    actual performer and covering flag; idempotent re-stages keep the first
    attribution untouched.
    """
    raw = appointment.status
    if raw not in {"paid", "confirmed", "in_visit", "completed"}:
        raise HTTPException(status_code=409, detail="Завершение записи недоступно")
    current = normalize_appointment_status(raw)
    if current == AppointmentStatus.COMPLETED:
        return
    if current == AppointmentStatus.PAID:
        if not can_transition_status(current, AppointmentStatus.IN_VISIT):
            raise HTTPException(status_code=409, detail="Завершение записи недоступно")
        current = AppointmentStatus.IN_VISIT
    if not can_transition_status(current, AppointmentStatus.COMPLETED):
        raise HTTPException(status_code=409, detail="Завершение записи недоступно")
    if completed_by_user_id is not None:
        appointment.completed_by_user_id = completed_by_user_id
        appointment.completed_as_covering = bool(completed_as_covering)
    appointment.status = AppointmentStatus.COMPLETED.value


_LEGACY_VISIT_NOTE_FIELDS: tuple[tuple[str, str], ...] = (
    ("diagnosis", "\u0414\u0438\u0430\u0433\u043d\u043e\u0437"),
    ("treatment", "\u041b\u0435\u0447\u0435\u043d\u0438\u0435"),
    (
        "recommendations",
        "\u0420\u0435\u043a\u043e\u043c\u0435\u043d\u0434\u0430\u0446\u0438\u0438",
    ),
    (
        "next_visit",
        "\u0421\u043b\u0435\u0434\u0443\u044e\u0449\u0438\u0439 \u0432\u0438\u0437\u0438\u0442",
    ),
)


def _apply_legacy_visit_medical_data(
    visit: Visit, visit_data: dict[str, Any] | None
) -> None:
    """Attach the legacy completion payload to ``visit.notes`` atomically.

    DOCCOMP-BE-001: ``crud_visit.complete_visit()`` was removed in
    431cf2382, but this endpoint still called it AFTER committing the
    clinical transition. A non-empty payload therefore raised
    ``AttributeError`` with the status already durable (and the queue
    branch swallowed the error while returning success).

    Apply the payload BEFORE the single completion commit and reject a
    payload that cannot fit the notes column, so a legacy client either
    gets the same durable note content as before or a 422 with no partial
    state. Unknown keys (routing-only ``patient_id``, arbitrary ``notes``)
    are ignored exactly like the removed CRUD helper.
    """
    if not visit_data:
        return

    notes = visit.notes or ""
    for key, label in _LEGACY_VISIT_NOTE_FIELDS:
        if key in visit_data:
            notes += f"\n{label}: {visit_data[key]}"
    notes += f"\nПрием завершен в {datetime.now().strftime('%H:%M')}"

    max_length = Visit.__table__.c.notes.type.length
    if max_length is not None and len(notes) > max_length:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "visit_data is too large for the legacy visit notes field; "
                "save the clinical record through the EMR endpoint and retry"
            ),
        )
    visit.notes = notes


@router.get(
    "/doctor/{specialty}/queue/today",
    response_model=DoctorQueueTodayResponse,
    response_model_exclude_unset=True,
)
def get_doctor_queue_today(
    specialty: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles(
            "Admin",
            "Doctor",
            "Registrar",
            "Cashier",
            "cardio",
            "cardiology",
            "Cardiologist",
            "derma",
            "dentist",
            "Lab",
        )
    ),
):
    """
    Получить очередь врача на сегодня
    Из passport.md стр. 1419: GET /api/doctor/cardiology/queue/today
    """
    try:
        normalized_specialty = _normalize_queue_specialty(specialty)
        specialty_variants = _resolve_queue_specialty_variants(normalized_specialty)
        allowed_queue_tags = _resolve_queue_allowed_tags(normalized_specialty)

        doctor = None
        if normalized_specialty == "general":
            doctor = (
                db.query(Doctor)
                .filter(and_(Doctor.user_id == current_user.id, Doctor.active == True))
                .first()
            )
        else:
            doctor = (
                db.query(Doctor)
                .filter(
                    and_(
                        Doctor.specialty.in_(specialty_variants),
                        Doctor.user_id == current_user.id,
                        Doctor.active == True,
                    )
                )
                .first()
            )

        # D-5 / FU-2: the previous fallback silently resolved ANY OTHER
        # active doctor of the specialty when the caller has no Doctor row
        # — cross-doctor data exposure (audit F4, security-adjacent).
        # Decision D-5: no substitution — a caller without their OWN
        # active Doctor profile of this specialty gets 403. Staff viewers
        # (Admin/Registrar) have dedicated queue views instead.
        if not doctor and normalized_specialty != "general":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied: у текущего пользователя нет активного профиля "
                f"врача специальности '{specialty}'",
            )

        # DOCWORKLIST-BE-001 (audit 3892 group 24): the day must come from
        # clinic_today — the queue SSOT clinic-local date (same discipline
        # as the legacy qrcode/call surfaces) — NOT the host clock: a UTC
        # backend behind the clinic (e.g. Asia/Tashkent) read the wrong
        # day and answered queue_exists=false while patients waited.
        from app.crud.clinic import clinic_today

        today = clinic_today(db)

        # DOCGENERAL-BE-001: DailyQueue.specialist_id is doctors.id. The
        # legacy general-queue rows created before a Doctor profile existed
        # carry the caller's User.id, but that fallback is only safe for a
        # clinician whose User.id is not occupied by an unrelated Doctor row.
        # Staff roles (Admin/Registrar/Cashier/Lab) fail closed instead of
        # exposing another doctor's worklist through an id collision.
        legacy_general_owner_id: int | None = None
        if normalized_specialty == "general" and not doctor:
            doctor_id_collision = (
                db.query(Doctor.id).filter(Doctor.id == current_user.id).first()
            )
            if (
                is_doctor_role_spelling(current_user.role)
                and doctor_id_collision is None
            ):
                legacy_general_owner_id = current_user.id

        candidate_specialist_ids = (
            {doctor.id}
            if doctor
            else (
                {legacy_general_owner_id}
                if legacy_general_owner_id is not None
                else set()
            )
        )

        daily_queue_query = db.query(DailyQueue).filter(
            and_(
                DailyQueue.day == today,
                DailyQueue.specialist_id.in_(sorted(candidate_specialist_ids)),
            )
        )

        # RQ-08 (F-07): the base query is OWNERSHIP-scoped (specialist_id —
        # the PR-26/D-5 contract «queue is owned by DOCTOR, not by
        # queue_tag»), so the legacy queue_tag allow-list must not
        # subtract the doctor's OWN queues: wizard/QR writers stamp the
        # free-string Service.queue_tag (or profile tag, e.g.
        # 'cardiology_diagnostics', 'cardio_echo', a brand-new specialty's
        # tag) onto DailyQueue, while DOCTOR_QUEUE_ALLOWED_TAGS is a fixed
        # vocabulary — the owner's panel answered queue_exists=false while
        # patients waited in a queue only they could serve. New
        # specialties and arbitrary valid profiles must not require
        # another alias entry anywhere.
        # The general sentinel path keeps its restricted contract
        # (tag 'general' or NULL only).
        if normalized_specialty == "general" and allowed_queue_tags:
            queue_tag_filters = [DailyQueue.queue_tag.in_(allowed_queue_tags)]
            queue_tag_filters.append(DailyQueue.queue_tag.is_(None))
            daily_queue_query = daily_queue_query.filter(or_(*queue_tag_filters))

        daily_queues = daily_queue_query.order_by(DailyQueue.id.asc()).all()

        if not daily_queues and normalized_specialty == "general":
            legacy_queue = (
                db.query(DailyQueue)
                .filter(
                    and_(
                        DailyQueue.day == today,
                        DailyQueue.specialist_id.in_(sorted(candidate_specialist_ids)),
                    )
                )
                .order_by(DailyQueue.id.asc())
                .first()
            )
            if legacy_queue:
                daily_queues = [legacy_queue]

        if not daily_queues:
            return {
                "queue_exists": False,
                "doctor": _serialize_queue_doctor(
                    doctor, current_user, normalized_specialty
                ),
                "date": today.isoformat(),
                "entries": [],
                "stats": {"total": 0, "waiting": 0, "called": 0, "served": 0},
                "can_call_next": False,
                "next_call_entry_id": None,
            }

        queue_ids = [queue.id for queue in daily_queues]
        callable_queue_ids = {queue.id for queue in daily_queues if queue.active}
        entries = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.queue_id.in_(queue_ids))
            .order_by(*waiting_call_order())
            .all()
        )
        # The candidate belongs to the same snapshot as the entries. Keep
        # the visible table grouped by queue and printed ticket as before.
        next_call_entry_id = next(
            (
                entry.id
                for entry in entries
                if entry.status == "waiting" and entry.queue_id in callable_queue_ids
            ),
            None,
        )
        entries.sort(key=lambda entry: (entry.queue_id, entry.number, entry.id))

        requires_emr = requires_saved_emr(normalized_specialty)
        saved_emr_pairs: set[tuple[int, int]] = set()
        if requires_emr:
            saved_emr_pairs = get_saved_emr_pairs(
                db,
                {
                    (entry.visit_id, entry.patient_id)
                    for entry in entries
                    if entry.visit_id is not None and entry.patient_id is not None
                },
            )

        from app.services.doctor_queue_diagnostics import matches_active_doctor_visit

        # Resolve only exact linked visits, once for the whole snapshot.
        diagnostic_visit_ids = {
            entry.visit_id
            for entry in entries
            if entry.status in {"in_progress", "diagnostics"}
            and entry.visit_id is not None
        }
        diagnostic_visits = (
            {
                visit.id: visit
                for visit in db.query(Visit)
                .filter(Visit.id.in_(diagnostic_visit_ids))
                .all()
            }
            if diagnostic_visit_ids
            else {}
        )
        daily_queues_by_id = {queue.id: queue for queue in daily_queues}

        # Формируем данные для врача
        queue_entries = []
        for entry in entries:
            exact_diagnostic_visit = matches_active_doctor_visit(
                entry,
                daily_queues_by_id[entry.queue_id],
                diagnostic_visits.get(entry.visit_id),
            )
            available_actions = _doctor_queue_available_actions(
                entry,
                exact_diagnostic_visit=exact_diagnostic_visit,
            )
            action_flags = _doctor_queue_action_flags(
                entry,
                exact_diagnostic_visit=exact_diagnostic_visit,
            )
            if (
                requires_emr
                and (entry.visit_id, entry.patient_id) not in saved_emr_pairs
            ):
                available_actions = [
                    action for action in available_actions if action != "complete"
                ]
                action_flags["can_complete"] = False
            if entry.queue_id not in callable_queue_ids:
                available_actions = [
                    action for action in available_actions if action != "call"
                ]
                action_flags["can_call"] = False

            patient_data = None
            if entry.patient:
                patient_data = {
                    "id": entry.patient.id,
                    "first_name": entry.patient.first_name,
                    "last_name": entry.patient.last_name,
                    "middle_name": entry.patient.middle_name,
                    "phone": entry.patient.phone,
                    "birth_date": (
                        entry.patient.birth_date.isoformat()
                        if entry.patient.birth_date
                        else None
                    ),
                }

            queue_entries.append(
                {
                    "id": entry.id,
                    "patient_id": entry.patient_id,
                    "visit_id": entry.visit_id,
                    "number": entry.number,
                    "patient_name": entry.patient_name
                    or (
                        f"{entry.patient.last_name} {entry.patient.first_name}"
                        if entry.patient
                        else "Пациент"
                    ),
                    "phone": entry.phone,
                    "source": entry.source,
                    "status": entry.status,
                    "created_at": (
                        entry.created_at.isoformat() if entry.created_at else None
                    ),
                    "queue_time": (
                        entry.queue_time.isoformat() if entry.queue_time else None
                    ),
                    "updated_at": (
                        entry.updated_at.isoformat() if entry.updated_at else None
                    ),
                    "last_changed_at": (
                        entry.updated_at.isoformat() if entry.updated_at else None
                    ),
                    "display_time_kind": (
                        "queue_time" if entry.queue_time else "created_at"
                    ),
                    "timezone": "Asia/Tashkent",
                    "called_at": (
                        entry.called_at.isoformat() if entry.called_at else None
                    ),
                    "patient": patient_data,
                    "available_actions": available_actions,
                    **action_flags,
                }
            )

        # Статистика очереди
        stats = {
            "total": len(entries),
            "waiting": len([e for e in entries if e.status == "waiting"]),
            "called": len([e for e in entries if e.status == "called"]),
            "served": len([e for e in entries if e.status == "served"]),
            "online_entries": len([e for e in entries if e.source == "online"]),
            "desk_entries": len([e for e in entries if e.source == "desk"]),
        }

        return {
            "queue_exists": True,
            "queue_id": queue_ids[0],
            "queue_ids": queue_ids,
            "opened_at": (
                daily_queues[0].opened_at.isoformat()
                if daily_queues[0].opened_at
                else None
            ),
            "doctor": _serialize_queue_doctor(
                doctor, current_user, normalized_specialty
            ),
            "date": today.isoformat(),
            "entries": queue_entries,
            "stats": stats,
            "can_call_next": next_call_entry_id is not None,
            "next_call_entry_id": next_call_entry_id,
        }

    except HTTPException:
        raise
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


# ===================== УПРАВЛЕНИЕ СТАТУСАМИ ПАЦИЕНТОВ =====================


# ============================================================================
# QD-2C (Codex round-35 P1): visit resolution anchored to the queue entry
# ============================================================================


def _clinic_now(db: Session) -> datetime:
    """Codex round-37 P2: клиник-локальное «сейчас» (таймзона настроек
    очередей) для временных меток визитов — host-часы на UTC-хосте в
    окне 19:00-24:00Z отстают от клиник-времени до 5 часов, и время
    приёма записывалось «на пять часов раньше»."""
    from zoneinfo import ZoneInfo

    from app.crud.clinic import get_queue_settings

    tz_name = get_queue_settings(db).get("timezone", "Asia/Tashkent")
    return datetime.now(ZoneInfo(tz_name))


@dataclass(frozen=True)
class _QueueVisitResolution:
    visit: Visit
    original_date: date | None
    moved_appointment: Appointment | None = None


def _resolve_entry_visit(
    db: Session, queue_entry, doctor, department: str
) -> _QueueVisitResolution:
    """Визит командной поверхности доктора привязан к САМОЙ записи очереди.

    visit_id-first: подтверждённый визит записи (OnlineQueueEntry.visit_id)
    резолвится раньше любого поиска. Ресурсная запись (врача нет) ищет
    открытый визит пациента того же дня по ДЕПАРТАМЕНТУ — doctor_id=None
    в find_or_create_today_visit искал ЛЮБОЙ открытый визит (чужую
    кардиологию того же пациента). Созданный/найденный визит НЕМЕДЛЕННО
    линкуется на запись (прецедент qr_queue/_online_entries): старт и
    завершение мутируют ОДНО ресурсное событие, а не создают второй
    визит с брошенным первым.
    """
    if queue_entry.visit_id:
        visit = (
            db.query(Visit)
            .filter(Visit.id == queue_entry.visit_id)
            .populate_existing()
            .with_for_update(of=Visit)
            .first()
        )
        if visit is not None:
            # DOCSTART-BE-001 (audit #3892 group 24): the visit_id-first
            # branch trusted queue_entry.visit_id without checking the
            # visit belongs to the QUEUE PATIENT. An inconsistent
            # historic/imported link would let a doctor put ANOTHER
            # patient's visit in progress from this entry. The registrar
            # start route already rejects this with 409 — mirror the
            # patient-binding invariant here, before any date logic or
            # mutation.
            if visit.patient_id != queue_entry.patient_id:
                # CodeQL py/clear-text-logging-sensitive-data: patient IDs
                # are PHI and must not be logged; entry_id + visit_id are
                # enough for operators to locate the inconsistent link.
                logger.warning(
                    "start_patient_visit: entry visit patient mismatch "
                    "entry_id=%d visit_id=%d",
                    queue_entry.id,
                    visit.id,
                )
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Queue entry visit does not belong to the queue patient",
                )
            # Codex round-40 P2 + round-41 P2: форс-мажор перенос
            # копирует visit_id на завтрашнюю запись — валидируем
            # удержанный визит против НОВОГО дня очереди записи на
            # ОБОИХ поверхностях (ресурсной и врачебной): соло-визит
            # следует за перенесённым тикетом (перештамповывается на
            # день фактического обслуживания), визит, ещё шарящийся
            # живыми записями СВОЕГО дня, дату сохраняет — запись
            # резолвит свежий визит дня очереди ниже.
            queue_day = getattr(queue_entry.queue, "day", None)
            if queue_day is None or visit.visit_date == queue_day:
                return _QueueVisitResolution(visit, visit.visit_date)
            shared = (
                db.query(OnlineQueueEntry.id)
                .join(DailyQueue, OnlineQueueEntry.queue_id == DailyQueue.id)
                .filter(
                    OnlineQueueEntry.visit_id == visit.id,
                    OnlineQueueEntry.id != queue_entry.id,
                    # отозванные записи визит больше не якорят:
                    # форс-мажор перенос оставляет visit_id на
                    # отменённом оригинале — это не «шаринг»
                    OnlineQueueEntry.status.not_in(["cancelled", "no_show"]),
                    # Codex round-41 P2: якорят только записи ДНЯ
                    # визита — пиры, уже перенесённые на новый день,
                    # сами последуют за тикетом (первый перештампует
                    # визит, остальные увидят его уже на своём дне);
                    # без фильтра дня групповой перенос плодил два
                    # визита одного пациента/департамента в новый день
                    DailyQueue.day == visit.visit_date,
                )
                .first()
                is not None
            )
            if not shared:
                # Переносим парный appointment с исходного дня под lock.
                # Completion использует ту же строку после смены даты.
                # Corrective follow-up (вердикт владельца по смерженному
                # рантайму, P1): паринг сужается департаментом визита,
                # берётся под lock, переносится РОВНО ОДНА строка, при
                # неоднозначности — fail closed (409): старый bulk
                # UPDATE сдвигал ОБА doctorless-аппойнтмента пациента
                # того же дня (лабораторию вместе с процедурным
                # переносом).
                original_date = visit.visit_date
                try:
                    moved_appointment = move_paired_appointment_to_day(
                        db, visit=visit, new_day=queue_day
                    )
                except AmbiguousAppointmentPairingError as exc:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail=(
                            "Перенос визита отклонён: неоднозначное "
                            f"сопоставление с appointment (visit_id={visit.id}) "
                            f"— {exc}"
                        ),
                    ) from exc
                visit.visit_date = queue_day
                return _QueueVisitResolution(visit, original_date, moved_appointment)
            # shared by live same-day tickets: fall through to the
            # branch-specific resolution below (fresh visit + relink)

    if doctor is None:
        # Codex round-36 P2: день визита — день ОЧЕРЕДИ записи
        # (queue_entry.queue.day, клиник-локальный), не host
        # date.today(): ресурс-очереди создаются на КЛИНИК-локальном
        # дне, и в окне 19:00-24:00Z host-день искал/создавал визит со
        # «вчерашней» датой — визит выпадал из клиник-дневных просмотров
        # и записывался под неверным днём обслуживания.
        queue_day = getattr(queue_entry.queue, "day", None) or date.today()
        # ресурсная поверхность: пациент + день очереди + открыт + департамент
        visit = (
            db.query(Visit)
            .filter(
                Visit.patient_id == queue_entry.patient_id,
                Visit.visit_date == queue_day,
                Visit.status == "open",
                Visit.department == department,
            )
            .populate_existing()
            .with_for_update(of=Visit)
            .first()
        )
        original_date = visit.visit_date if visit is not None else None
        if visit is None:
            # Owner round-3 P2 (PR #3367): commit=False — the visit
            # INSERT joins the CALLER's transaction. Both callers of
            # this helper (start/complete) stage queue mutations BEFORE
            # the resolution (in_progress / served + attribution) and
            # commit AFTER it; with the CRUD default (commit=True) the
            # internal db.commit() prematurely persisted the staged
            # served flip + attribution + the new open visit mid-flow,
            # and a failure of the trailing boundary commit left a
            # durable served entry (retry rejected: complete is
            # unavailable for served) with an orphaned open visit and
            # a lost visit link. create_visit only needs flush() for
            # the ID (the Fix C contract); the nurse surface
            # (nurse_serving_api_service._resolve_entry_visit) already
            # passes commit=False — the N2-2 single-transaction
            # discipline this aligns the doctor surface with.
            visit = crud_visit.create_visit(
                db=db,
                patient_id=queue_entry.patient_id,
                doctor_id=None,
                visit_date=queue_day,
                # Codex round-37 P2: время визита — клиник-локальные часы
                visit_time=_clinic_now(db).strftime("%H:%M"),
                department=department,
                commit=False,
            )
    else:
        # Codex round-42 P2: врачебная поверхность резолвит свежий визит
        # по ДНЮ ОЧЕРЕДИ записи (как ресурсная выше), а не host
        # date.today(): find_or_create_today_visit возвращал открытый
        # визит старого дня (всё ещё нужный оставшимся тикетам) или
        # создавал визит под host-днём — перенесённый тикет линковался
        # не на свой день обслуживания.
        queue_day = getattr(queue_entry.queue, "day", None) or date.today()
        visit = (
            db.query(Visit)
            .filter(
                Visit.patient_id == queue_entry.patient_id,
                Visit.visit_date == queue_day,
                Visit.status == "open",
                Visit.doctor_id == doctor.id,
                # Codex round-43 P2: департамент ОЧЕРЕДИ — врач может
                # держать несколько активных очередей под разными
                # тегами; без департамента .first() мог схватить
                # чужой открытый визит того же врача/дня и
                # перелинковать тикет на чужое событие. Легаси-визиты
                # без департамента остаются резолвимыми — они не
                # скоуплены ни под один тег
                or_(
                    Visit.department == department,
                    Visit.department.is_(None),
                ),
            )
            .populate_existing()
            .with_for_update(of=Visit)
            .first()
        )
        original_date = visit.visit_date if visit is not None else None
        if visit is None:
            # Owner round-3 P2 (PR #3367): commit=False here too — the
            # doctor-branch creation is the same mid-composition INSERT
            # as the resource branch above (see the comment there): the
            # staged served flip + attribution must not become durable
            # before the caller's single boundary commit.
            visit = crud_visit.create_visit(
                db=db,
                patient_id=queue_entry.patient_id,
                doctor_id=doctor.id,
                visit_date=queue_day,
                # Codex round-37 P2: время визита — клиник-локальные часы
                visit_time=_clinic_now(db).strftime("%H:%M"),
                department=department,
                commit=False,
            )

    if queue_entry.visit_id != visit.id:
        queue_entry.visit_id = visit.id
    return _QueueVisitResolution(visit, original_date)


@router.post("/doctor/queue/{entry_id}/call", response_model=dict[str, Any])
def call_patient(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles(
            "Admin",
            "Doctor",
            "Registrar",
            "Cashier",
            "cardio",
            "cardiology",
            "Cardiologist",
            "derma",
            "dentist",
            "Lab",
        )
    ),
):
    """
    Вызвать пациента в кабинет
    Из passport.md стр. 1425: POST /api/visits/:id/complete
    """
    try:
        # Получаем запись в очереди
        queue_entry = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.id == entry_id)
            .with_for_update(of=OnlineQueueEntry)
            .populate_existing()
            .first()
        )

        if not queue_entry:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Запись в очереди не найдена",
            )

        # Проверяем что врач имеет право работать с этой очередью
        daily_queue = queue_entry.queue

        if not daily_queue:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Очередь не найдена"
            )

        doctor = daily_queue.specialist

        if not doctor:
            # QD-2C (Codex round-34 P2): чистая ресурсная очередь
            # (specialist NULL) — валидный владелец этой командной
            # поверхности (Admin-only, той же формой, что и
            # completion-политика round-5): прежний безусловный 404 не
            # давал вызвать тикет ресурсной поверхности lab/ECG.
            if getattr(daily_queue, "queue_resource_id", None) is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Врач не найден для этой очереди",
                )
            if current_user.role != "Admin":
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Нет прав для работы с этой очередью",
                )

        # PR-26: Allow any doctor of the same specialty to call patients
        # from this queue. Previously, only the queue owner (doctor.user_id
        # matching current_user.id) could call — which broke when multiple
        # doctors of the same specialty shared a queue.
        # Now: Admin can always call; any doctor can call from queues
        # where the queue's doctor has the same specialty as the caller.
        if current_user.role != "Admin":
            caller_doctor = (
                db.query(Doctor)
                .filter(
                    Doctor.user_id == current_user.id,
                    Doctor.active == True,
                )
                .first()
            )

            if not caller_doctor:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Только врач может вызывать пациентов",
                )

            # Allow if caller is the queue owner OR has the same specialty
            if doctor.user_id != current_user.id:
                caller_specialty = (caller_doctor.specialty or "").lower().strip()
                queue_specialty = (doctor.specialty or "").lower().strip()
                if (
                    not caller_specialty
                    or not queue_specialty
                    or caller_specialty != queue_specialty
                ):
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail="Нет прав для работы с этой очередью — вы не владелец и специальность не совпадает",
                    )

        if not daily_queue.active:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Очередь неактивна — вызов недоступен",
            )

        if "call" not in _doctor_queue_available_actions(queue_entry):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Вызывать можно только waiting, текущий: {queue_entry.status}",
            )

        changed_at = datetime.now(UTC)
        ticket_number = queue_entry.number
        # A read-then-write is not enough: two workers may both see waiting.
        # Compete atomically before any announcement or successful reply.
        changed = (
            db.query(OnlineQueueEntry)
            .filter(
                OnlineQueueEntry.id == entry_id,
                OnlineQueueEntry.queue_id == daily_queue.id,
                OnlineQueueEntry.status == "waiting",
                OnlineQueueEntry.queue.has(DailyQueue.active.is_(True)),
            )
            .update(
                {
                    OnlineQueueEntry.status: "called",
                    OnlineQueueEntry.called_at: changed_at,
                    OnlineQueueEntry.called_by_user_id: current_user.id,
                    OnlineQueueEntry.updated_at: changed_at,
                },
                synchronize_session=False,
            )
        )
        if changed != 1:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Состояние очереди уже изменилось",
            )
        db.commit()

        # FastAPI runs this sync endpoint in an AnyIO worker. Build the
        # masked payload while ORM data and board policy are readable here,
        # then cross to the app event loop with only the plain payload.
        display_delivery = "unconfirmed"
        called_at_iso = changed_at.isoformat()
        updated_at_iso = called_at_iso
        try:
            from app.services.display_websocket import get_display_manager

            db.refresh(queue_entry)
            # Reuse the persisted representation used by the board payload.
            # Legacy database columns may return timezone-naive UTC values.
            called_at_iso = (
                queue_entry.called_at.isoformat()
                if queue_entry.called_at
                else called_at_iso
            )
            updated_at_iso = (
                queue_entry.updated_at.isoformat() if queue_entry.updated_at else None
            )
            manager = get_display_manager()
            if doctor is not None:
                doctor_name = (
                    doctor.user.full_name if doctor.user else f"Врач #{doctor.id}"
                )
                cabinet = doctor.cabinet
            else:
                resource = daily_queue.queue_resource
                doctor_name = (
                    resource.display_name if resource is not None else "Ресурс очереди"
                )
                cabinet = daily_queue.cabinet_number or (
                    resource.default_cabinet if resource is not None else None
                )

            call_message, board_ids = manager.prepare_patient_call(
                queue_entry, doctor_name, cabinet
            )
            statuses = from_thread.run(
                partial(
                    manager.broadcast_patient_call_data,
                    call_message,
                    board_ids=board_ids,
                )
            )
            target_outcomes = {statuses.get(board) for board in board_ids}
            accepted = {"delivered_local", "published_only"}
            if target_outcomes & accepted:
                if target_outcomes - accepted:
                    display_delivery = "partial"
                elif "delivered_local" in target_outcomes:
                    # At least one local socket accepted it; no screen ACK.
                    display_delivery = "delivered_local"
                else:
                    display_delivery = "published_only"
        except Exception as ws_error:
            # A failed announcement never reverses the committed call or
            # invites an unsafe retry. Do not log patient or board details.
            logger.warning(
                "Doctor queue display announcement unconfirmed (%s)",
                type(ws_error).__name__,
            )

        return {
            "success": True,
            "message": f"Пациент #{ticket_number} вызван в кабинет",
            "display_delivery": display_delivery,
            "entry": {
                "id": entry_id,
                "number": ticket_number,
                "status": "called",
                "called_at": called_at_iso,
                "updated_at": updated_at_iso,
            },
        }

    except HTTPException:
        raise
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


@router.post(
    "/doctor/queue/{entry_id}/start-visit",
    response_model=DoctorQueueStartVisitResponse,
)
def start_patient_visit(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles(
            "Admin",
            "Doctor",
            "Registrar",
            "Cashier",
            "cardio",
            "cardiology",
            "Cardiologist",
            "derma",
            "dentist",
            "Lab",
        )
    ),
):
    """
    Начать прием пациента (статус в процессе)
    """
    try:
        queue_entry = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.id == entry_id)
            .populate_existing()
            .with_for_update(of=OnlineQueueEntry)
            .first()
        )

        if not queue_entry:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Запись в очереди не найдена",
            )

        daily_queue = queue_entry.queue
        doctor = daily_queue.specialist if daily_queue else None
        if not doctor:
            # QD-2C (Codex round-34 P2): чистая ресурсная очередь —
            # валидный владелец этой командной поверхности (Admin-only,
            # форма completion-политики round-5): прежний безусловный 404
            # не давал начать приём по тикету ресурсной поверхности.
            if (
                daily_queue is None
                or getattr(daily_queue, "queue_resource_id", None) is None
            ):
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Врач не найден для этой очереди",
                )
            if current_user.role != "Admin":
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Нет прав для работы с этой очередью",
                )

        # PR-26: same-specialty doctors can also work with this queue
        if (
            current_user.role != "Admin"
            and doctor.user_id
            and doctor.user_id != current_user.id
        ):
            caller_doctor = (
                db.query(Doctor)
                .filter(
                    Doctor.user_id == current_user.id,
                    Doctor.active == True,
                )
                .first()
            )
            if not caller_doctor:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Только врач может работать с этой очередью",
                )
            caller_specialty = (caller_doctor.specialty or "").lower().strip()
            queue_specialty = (doctor.specialty or "").lower().strip()
            if (
                not caller_specialty
                or not queue_specialty
                or caller_specialty != queue_specialty
            ):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Нет прав для работы с этой очередью",
                )

        if queue_entry.status == "diagnostics":
            from app.services.doctor_queue_diagnostics import (
                change_diagnostic_queue_status,
                lock_active_doctor_visit,
            )

            visit = lock_active_doctor_visit(
                db, queue_entry, daily_queue, queue_row_already_locked=True
            )
            if visit is None:
                raise HTTPException(
                    status_code=409,
                    detail="Нет связанного активного приёма для продолжения",
                )
            _ensure_visit_doctor_access(visit, current_user)
            patient_id, visit_id = visit.patient_id, visit.id
            changed_at = change_diagnostic_queue_status(
                db,
                queue_entry,
                visit,
                from_status="diagnostics",
                to_status="in_progress",
            )
            if changed_at is None:
                raise HTTPException(
                    status_code=409, detail="Состояние очереди уже изменилось"
                )
            db.commit()
            return {
                "success": True,
                "message": "Приём продолжен",
                "entry_id": entry_id,
                "patient_id": patient_id,
                "visit_id": visit_id,
                "status": "in_progress",
            }

        # Обновляем статус
        if "start_visit" not in _doctor_queue_available_actions(queue_entry):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    "Start visit is not available for current queue status: "
                    f"{queue_entry.status}"
                ),
            )

        changed_at = datetime.now(UTC)
        queue_entry.status = "in_progress"
        queue_entry.updated_at = changed_at

        # Создаем или обновляем визит в таблице visits
        # QD-2C (Codex round-35 P1): визит записи — visit_id-first и
        # департаментный поиск у ресурсной поверхности (см. хелпер);
        # ресурсный старт не хватает чужой открытый визит и не
        # оставляет незалинкованный in_progress
        resolution = _resolve_entry_visit(
            db,
            queue_entry,
            doctor,
            getattr(daily_queue, "queue_tag", None) or "general",
        )
        visit = resolution.visit
        was_open = visit.status == "open"

        # BUG 3 fix (Codex P1): transition visit open→in_progress when starting
        # the visit. Without this, visit stays in "open" and complete_visit()
        # fails because open→completed is not allowed by the state machine
        # (only open→in_progress is). This was found by Codex review.
        # Start-atomicity follow-up (PR after #3367): commit=False —
        # the lifecycle commit joins the CALLER's transaction, exactly
        # like the completion unit after d5ac9441e. start_patient_visit
        # stages the queue mutations BEFORE the resolution
        # (queue_entry.status="in_progress" + updated_at) and writes the
        # visit annotations (visit_time/notes) AFTER the lifecycle call;
        # with the service default (commit=True) the internal
        # db.commit() prematurely persisted the staged flip + the
        # in_progress transition (+ the created visit and its link on
        # the resolution path), and a failure of the trailing boundary
        # commit left a durable partial start: entry in_progress with
        # visit_time/notes lost. The explicit db.commit() below stays
        # the SINGLE transaction boundary of the start unit.
        from app.services.visit_lifecycle_service import VisitLifecycleService

        if visit.status == "open":
            visit = VisitLifecycleService(db).start_visit(
                visit_id=visit.id,
                current_user=current_user,
                commit=False,
            )

        # Resolve before visit_time is replaced by the actual start time.
        try:
            capture_started_appointment(
                db,
                visit=visit,
                moved=resolution.moved_appointment,
                match_old_slot=(
                    was_open
                    and resolution.original_date is not None
                    and resolution.original_date == visit.visit_date
                ),
            )
        except AmbiguousAppointmentPairingError as exc:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail="Не удалось однозначно определить запись для визита",
            ) from exc

        # Обновляем время начала приема
        # Codex round-37 P2: время начала — ОДНИ клиник-локальные часы
        # (таймзона настроек очередей): host-часы записывали «на пять
        # часов раньше», и представления/уведомления показывали
        # неверное время приёма
        clinic_now = _clinic_now(db)
        visit.visit_time = clinic_now.strftime("%H:%M")
        # DOCSTART-BE-002: preserve the whole narrative. The start time is
        # always recorded in visit_time, including when the note is full.
        start_stamp = f"Прием начат в {visit.visit_time}"
        notes_with_stamp = (
            f"{visit.notes}\n{start_stamp}" if visit.notes else start_stamp
        )
        if len(notes_with_stamp) <= Visit.__table__.c.notes.type.length:
            visit.notes = notes_with_stamp

        visit.updated_at = changed_at

        db.commit()

        return {
            "success": True,
            "message": "Прием пациента начат",
            "entry_id": entry_id,
            "patient_id": queue_entry.patient_id,
            "visit_id": visit.id,
            "status": "in_progress",
        }

    except HTTPException:
        raise
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


@router.post("/doctor/queue/{entry_id}/complete", response_model=dict[str, Any])
def complete_patient_visit(
    entry_id: int,
    visit_data: CompleteVisitRequest = CompleteVisitRequest(),
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles(
            "Admin",
            "Doctor",
            "Registrar",
            "Cashier",
            "cardio",
            "cardiology",
            "Cardiologist",
            "derma",
            "dentist",
            "Lab",
        )
    ),
):
    """
    Завершить прием пациента
    Из passport.md стр. 1425: POST /api/visits/:id/complete
    """
    try:
        visit_data = visit_data.model_dump(exclude_none=True) if visit_data else {}
        from app.models.appointment import Appointment
        from app.models.online_queue import OnlineQueueEntry
        from app.models.visit import Visit

        # Канонический путь этого endpoint работает по queue_entries.id.
        # Лишь если такой записи в очереди нет, допускаем legacy fallback на Visit/Appointment.
        queue_entry = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.id == entry_id)
            .populate_existing()
            .with_for_update(of=OnlineQueueEntry)
            .first()
        )
        requested_patient_id = None
        if isinstance(visit_data, dict):
            raw_patient_id = visit_data.get("patient_id")
            try:
                requested_patient_id = (
                    int(raw_patient_id) if raw_patient_id is not None else None
                )
            except (TypeError, ValueError):
                requested_patient_id = None

        if (
            queue_entry
            and requested_patient_id is not None
            and queue_entry.patient_id is not None
            and queue_entry.patient_id != requested_patient_id
        ):
            # Some legacy doctor flows pass appointment/visit IDs to this route.
            # If the numeric ID collides with an unrelated queue entry, do not
            # mutate the queue entry; allow the typed legacy fallback below.
            logger.warning(
                "complete_patient_visit: route id matched a queue entry for a different patient than the request payload; trying legacy record fallback"
            )
            queue_entry = None

        visit = None
        if not queue_entry:
            visit = db.query(Visit).filter(Visit.id == entry_id).first()
            if (
                visit
                and requested_patient_id is not None
                and visit.patient_id is not None
                and visit.patient_id != requested_patient_id
            ):
                logger.warning(
                    "complete_patient_visit: route id matched a Visit for a different patient than the request payload; trying appointment fallback"
                )
                visit = None
        if visit:
            completed_as_covering = _ensure_legacy_complete_doctor_access(
                db,
                record_doctor_id=visit.doctor_id,
                current_user=current_user,
            )
            # Issue #06 Phase 3: delegate to VisitLifecycleService for
            # state machine validation + row lock. The transition
            # in_progress → completed (or completed → completed idempotent)
            # is validated against ALLOWED_VISIT_TRANSITIONS.
            from app.services.visit_lifecycle_service import VisitLifecycleService

            visit = VisitLifecycleService(db).complete_visit(
                visit_id=visit.id,
                current_user=current_user,
                commit=False,
                completed_by_user_id=current_user.id,
                completed_as_covering=completed_as_covering,
            )
            # DOCCOMP-BE-001: attach the legacy payload inside the same
            # transaction as the status transition. A payload that cannot
            # be persisted aborts before anything becomes durable.
            try:
                _apply_legacy_visit_medical_data(visit, visit_data)
            except HTTPException:
                db.rollback()
                raise
            visit.updated_at = datetime.now(UTC)
            db.commit()

            return {
                "success": True,
                "message": "Прием пациента завершен",
                "entry_id": entry_id,
                "status": "completed",
            }

        # Если не найден в Visit, ищем в Appointment
        appointment = None
        if not queue_entry:
            appointment = (
                db.query(Appointment)
                .filter(Appointment.id == entry_id)
                .with_for_update(of=Appointment)
                .populate_existing()
                .first()
            )
            if (
                appointment
                and requested_patient_id is not None
                and appointment.patient_id is not None
                and appointment.patient_id != requested_patient_id
            ):
                logger.warning(
                    "complete_patient_visit: route id matched an Appointment for a different patient than the request payload"
                )
                appointment = None
        if appointment:
            completed_as_covering = _ensure_legacy_complete_doctor_access(
                db,
                record_doctor_id=appointment.doctor_id,
                current_user=current_user,
            )
            if requires_saved_emr(
                appointment.doctor.specialty if appointment.doctor else None
            ):
                from app.services.canonical_visit_service import (
                    CanonicalVisitResolutionError,
                    CanonicalVisitService,
                )

                try:
                    appointment_visit_id = CanonicalVisitService(
                        db
                    ).resolve_canonical_visit(appointment.id, create_if_missing=False)
                except CanonicalVisitResolutionError as exc:
                    db.rollback()
                    if exc.status_code == 404:
                        raise HTTPException(
                            status_code=status.HTTP_409_CONFLICT,
                            detail=EMR_REQUIRED_DETAIL,
                        ) from exc
                    raise HTTPException(
                        status_code=exc.status_code, detail=exc.detail
                    ) from exc

                if (
                    appointment_visit_id,
                    appointment.patient_id,
                ) not in get_saved_emr_pairs(
                    db, {(appointment_visit_id, appointment.patient_id)}
                ):
                    db.rollback()
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail=EMR_REQUIRED_DETAIL,
                    )
            # Validate the refreshed locked state, not an earlier identity-map
            # snapshot that may predate a patient's cancellation.
            try:
                _stage_locked_appointment_completion(
                    appointment,
                    completed_by_user_id=current_user.id,
                    completed_as_covering=completed_as_covering,
                )
            except HTTPException:
                db.rollback()
                raise

            db.commit()
            db.refresh(appointment)

            return {
                "success": True,
                "message": "Прием пациента завершен",
                "entry_id": entry_id,
                "status": "completed",
            }

        # Если найден queue entry, завершаем канонический queue flow
        if queue_entry:
            # Проверяем права врача на эту очередь
            daily_queue = queue_entry.queue
            doctor = daily_queue.specialist if daily_queue else None
            # QD-2C (Codex round-5 P1): resource-owned очередь (specialist
            # NULL) — явная политика той же формы, что до свитча у
            # synthetic-владельца (владелец-врач не совпадал ни с одним
            # человеком → проходил только Admin): этот доктор-командой
            # ресурсную запись завершает ТОЛЬКО Admin.
            # DOCWORKFLOW-BE-001: an active same-specialty covering doctor
            # admitted by call/start can also complete the queue record.
            completed_as_covering = _resolve_complete_doctor_access(
                db,
                record_doctor_id=doctor.id if doctor is not None else None,
                current_user=current_user,
                forbidden_detail="Нет прав для работы с этой очередью",
            )

            # Отмечаем запись очереди как обслуженную
            if "complete" not in _doctor_queue_available_actions(queue_entry):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        "Complete visit is not available for current queue status: "
                        f"{queue_entry.status}"
                    ),
                )

            changed_at = datetime.now(UTC)

            # Codex round-1 P1 (corrective follow-up): resolve + pair the
            # visit BEFORE the served-commit. The pairing may FAIL CLOSED
            # (409 on an ambiguous appointment set), and the broad
            # ``except Exception`` below the commit deliberately swallows
            # visit-update errors — an ambiguous pairing swallowed THERE
            # left the entry committed served while the visit and its
            # appointment stayed on the old day, exactly the inconsistency
            # the fail-closed contract forbids. Everything up to this point
            # is read-only; the resolution's own mutations (visit link /
            # re-date / appointment move) flush with the served-commit
            # below, and a 409 propagates through the outer
            # ``except HTTPException`` with NOTHING committed.
            resource_department = None
            if daily_queue is not None and (
                getattr(daily_queue, "queue_resource_id", None) is not None
            ):
                resource = daily_queue.queue_resource
                resource_department = daily_queue.queue_tag or (
                    resource.code if resource is not None else None
                )
            # QD-2C (Codex round-35 P1): департамент визита записи —
            # visit_id-first и департаментный поиск у ресурсной
            # поверхности (см. хелпер): завершение мутирует тот же визит,
            # что старт.
            # Codex round-43 P2: департамент завершения врач-очереди —
            # тот же канонический маппинг, что у старта (тег или
            # «general»), а не легаси-«cardiology»: с департаментным
            # lookup резолва (round-43) рассинхрон департаментов
            # заставлял завершение создавать второй визит и
            # оставлять исходный открытым.
            department_hint = resource_department or (
                getattr(daily_queue, "queue_tag", None) or "general"
            )
            was_linked = queue_entry.visit_id is not None
            resolution = _resolve_entry_visit(db, queue_entry, doctor, department_hint)
            resolved_visit = resolution.visit

            completion_specialty = (
                doctor.specialty if doctor else getattr(daily_queue, "queue_tag", None)
            )
            if (
                requires_saved_emr(completion_specialty)
                and resolved_visit.patient_id != queue_entry.patient_id
            ):
                # Reject a mismatched queue/visit link before the lifecycle
                # policy checks the saved EMR for the Visit's own patient.
                db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Визит не связан с пациентом записи очереди",
                )

            # Codex round-2 P2 + round-3 P2: the lifecycle completion ALSO
            # runs BEFORE the served-commit — resolution + lifecycle + the
            # served flip are one atomic unit. A lifecycle failure
            # (terminal-state conflict, lease conflict) propagates with
            # NOTHING committed: the entry stays in_progress and the retry
            # re-enters cleanly (the resolution is same-day-idempotent).
            # ``commit=False`` keeps the explicit ``db.commit()`` below as
            # the SINGLE transaction boundary — the service's own default
            # would commit the visit/appointment move and the served flip
            # mid-flow, and a failure of the trailing commit would 500 on
            # an already-durable completion whose retry then hits a
            # terminal queue entry. The genuinely tolerable tail (payment
            # markers, appointment status, medical data) stays below the
            # swallow by the pre-existing design: «не блокируем основной
            # флоу очереди».
            from app.services.visit_lifecycle_service import VisitLifecycleService

            resolved_visit = VisitLifecycleService(db).complete_visit(
                visit_id=resolved_visit.id,
                current_user=current_user,
                commit=False,
                completion_specialty=completion_specialty,
                completed_by_user_id=current_user.id,
                completed_as_covering=completed_as_covering,
            )
            resolved_visit.updated_at = changed_at

            # The resolver may have staged a move of the existing pair.
            db.flush()
            appointment = resolution.moved_appointment
            if resolved_visit.started_appointment_checked:
                appointment = lock_paired_appointment(
                    db, visit=resolved_visit, include_terminal=True
                )
            elif was_linked and resolution.original_date is None:
                logger.warning(
                    "complete_patient_visit: entry %d visit %d has no original appointment date; appointment sync skipped",
                    queue_entry.id,
                    resolved_visit.id,
                )
            elif (
                resolution.original_date is not None
                and resolution.original_date == resolved_visit.visit_date
            ):
                try:
                    appointment = lock_paired_appointment(
                        db,
                        visit=resolved_visit,
                        include_terminal=True,
                    )
                except AmbiguousAppointmentPairingError as exc:
                    db.rollback()
                    raise HTTPException(
                        status_code=409,
                        detail="Не удалось однозначно определить запись для визита",
                    ) from exc
            if appointment is not None:
                db.refresh(appointment)
                try:
                    _stage_locked_appointment_completion(
                        appointment,
                        completed_by_user_id=current_user.id,
                        completed_as_covering=completed_as_covering,
                    )
                except HTTPException:
                    db.rollback()
                    raise

                from app.models.payment import Payment

                payment = (
                    db.query(Payment)
                    .filter(Payment.visit_id == resolved_visit.id)
                    .order_by(Payment.created_at.desc())
                    .first()
                )
                if (
                    payment
                    and (
                        (payment.status and payment.status.lower() == "paid")
                        or payment.paid_at
                    )
                    and not appointment.payment_processed_at
                ):
                    appointment.payment_processed_at = payment.paid_at or changed_at

            # DOCCOMP-BE-001: the medical payload belongs to the atomic
            # completion unit, not the swallowed post-commit tail below.
            # A payload that cannot be persisted aborts the whole unit.
            try:
                _apply_legacy_visit_medical_data(resolved_visit, visit_data)
            except HTTPException:
                db.rollback()
                raise

            # Stage the queue transition only after the EMR check
            # and visit lifecycle validation have both succeeded.
            queue_entry.status = "served"
            queue_entry.updated_at = changed_at
            # QF-1: persist WHO completed the entry, separately from its owner.
            queue_entry.served_by_user_id = current_user.id
            queue_entry.served_at = changed_at

            db.commit()
            db.refresh(queue_entry)

            # Создаем или обновляем визит на сегодня и помечаем как завершенный,
            # чтобы это отразилось в registrar/queues/today, который читает Visit/Appointment
            try:
                # QD-2C (Codex round-34 P2) + Codex round-43 P2: департамент,
                # сам визит и lifecycle РАЗРЕШЕНЫ ДО served-коммита выше (см.
                # комментарий у resolved_visit): здесь остаются только
                # платёжные маркеры и статус appointment.
                visit = resolved_visit
                visit.updated_at = changed_at

                # ✅ ИСПРАВЛЕНО: Проверяем и сохраняем информацию об оплате, создаем платеж через SSOT
                # Если визит был оплачен (есть записи в Payment или статус указывает на оплату)
                from app.models.payment import Payment

                payment = (
                    db.query(Payment)
                    .filter(Payment.visit_id == visit.id)
                    .order_by(Payment.created_at.desc())
                    .first()
                )
                payment_is_paid = bool(
                    payment
                    and (
                        (payment.status and payment.status.lower() == "paid")
                        or payment.paid_at
                    )
                )
                if payment_is_paid:
                    # Paid payment may update explicit payment markers only;
                    # registration discount_mode must be preserved.
                    if (
                        hasattr(visit, "payment_processed_at")
                        and not visit.payment_processed_at
                    ):
                        visit.payment_processed_at = payment.paid_at or datetime.now(
                            UTC
                        )
                # ✅ Коммитим все изменения (Visit и Appointment)
                db.commit()
                db.refresh(visit)
                if appointment:
                    db.refresh(appointment)
            except Exception as e:
                # Не блокируем основной флоу очереди, если с визитом что-то пошло не так
                logger.warning(
                    f"Ошибка создания/обновления визита при завершении приема: {e}"
                )
                db.rollback()

            return {
                "success": True,
                "message": "Прием пациента завершен",
                "entry_id": entry_id,
                "status": "completed",
            }

        # Иначе действительно не найдено
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=t("error.not_found")
        )

    except HTTPException:
        raise
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error",
        )


# ===================== УСЛУГИ ДЛЯ ВРАЧА =====================

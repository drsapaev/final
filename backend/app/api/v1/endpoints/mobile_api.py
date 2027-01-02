"""
Мобильные API endpoints для PWA
"""

import gzip

# PR-3: import the modules directly (not via app.crud.__init__ which
# re-exports the CRUDAppointment *instance* named `appointment` and shadows
# the module of the same name). Using importlib avoids the shadowing.
import importlib
import json
import logging
from datetime import UTC, date, datetime, timedelta
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import JSONResponse
from sqlalchemy import and_
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.api.v1.endpoints._error_logging import log_endpoint_error  # PR-7

crud_appointment = importlib.import_module("app.crud.appointment")
crud_lab = importlib.import_module("app.crud.lab")
crud_user = importlib.import_module("app.crud.user")
# patient is special: app/crud/__init__.py exports `patient = CRUDPatient(...)`
# via `from .patient import *`. `from app.crud import patient` returns the
# *instance* (which has methods like get_patient_by_phone). Module-level
# functions like get_patient_by_user_id live on the module itself.
# Use the instance for method calls, import the module functions directly.
from app.core.config import settings  # PR-29: needed for real expires_in
from app.core.roles import is_login_blocked_role
from app.crud import patient as crud_patient  # CRUDPatient instance (for methods)
from app.crud.patient import get_patient_by_user_id
from app.db.session import get_db
from app.schemas.authentication import RefreshTokenResponse
from app.schemas.mobile import (
    AppointmentUpcomingOut,
    LabResultOut,
    MobileAppointmentDetailOut,
    MobileAttestRequest,
    MobileBookAppointmentRequest,
    MobileLoginRequest,
    MobileLoginResponse,
    MobilePushTestResponse,
    MobileQuickStats,
    PatientProfileOut,
)
from app.services.appointment_duration_snapshot import (
    InvalidServiceSelection,
    resolve_exact_service_selection,
)
from app.services.appointment_eligibility import ensure_doctor_eligible_for_appointment
from app.services.appointment_slot_guard import lock_doctor_for_slot_reservation
from app.services.notification_platform_service import get_notification_platform_service
from app.services.notifications import notification_sender_service

router = APIRouter()
logger = logging.getLogger(__name__)


# Функция для сжатия JSON ответов (будет использоваться в endpoints)
def compress_json_response(data: dict) -> Response:
    """Сжимает JSON ответ если он большой"""
    json_data = json.dumps(data, ensure_ascii=False).encode("utf-8")

    if len(json_data) > 1024:  # Сжимаем только большие ответы
        compressed_data = gzip.compress(json_data)
        return Response(
            content=compressed_data,
            media_type="application/json",
            headers={
                "Content-Encoding": "gzip",
                "Content-Length": str(len(compressed_data)),
            },
        )
    else:
        return JSONResponse(content=data)


def _get_mobile_notification_rows(
    db: Session,
    *,
    user_id: int,
    patient_id: int | None,
    limit: int,
    offset: int,
    delivery_id: UUID | None = None,
) -> list[dict]:
    """Fetch notifications via the canonical notification platform.

    Previously this queried the legacy NotificationHistory table directly.
    Now uses notification_platform_service.get_inbox() which reads from
    NotificationEvent/NotificationDelivery (the canonical platform tables).
    """
    from app.models.user import User

    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        return []

    platform = get_notification_platform_service(db)
    if delivery_id is not None:
        return platform.lookup_inbox_delivery(current_user=user, delivery_id=str(delivery_id))
    return platform.get_inbox(
        current_user=user, status="all", limit=limit, offset=offset
    )["items"]


_MOBILE_LOGIN_ERROR = {
    "content": {
        "application/json": {
            "schema": {
                "type": "object",
                "required": ["detail"],
                "properties": {"detail": {"type": "string"}},
            }
        }
    }
}


@router.post(
    "/auth/login",
    response_model=MobileLoginResponse,
    responses={
        200: {
            "headers": {
                "Cache-Control": {
                    "required": True,
                    "schema": {"type": "string", "const": "no-store"},
                }
            }
        },
        400: {"description": "Unsupported login method", **_MOBILE_LOGIN_ERROR},
        401: {
            "description": "Invalid credentials or second factor",
            **_MOBILE_LOGIN_ERROR,
        },
        500: {
            "description": "Authentication service unavailable",
            **_MOBILE_LOGIN_ERROR,
        },
    },
)
def mobile_login(
    credentials: MobileLoginRequest, response: Response, db: Session = Depends(get_db)
):
    """Authenticate a linked active patient by phone/password and configured 2FA."""
    try:
        # Поиск пользователя по телефону или Telegram ID
        user = None
        patient = None

        if credentials.phone:
            patient = crud_patient.get_patient_by_phone(db, phone=credentials.phone)
            user = patient.user if patient and patient.user else None
        elif credentials.telegram_id:
            raise HTTPException(
                status_code=400, detail="Telegram login requires a verified link"
            )

        if not user:
            raise HTTPException(status_code=401, detail="Invalid credentials")

        if (
            not credentials.password
            or not user.hashed_password
            or not crud_user.verify_password(credentials.password, user.hashed_password)
        ):
            raise HTTPException(status_code=401, detail="Invalid credentials")

        # The password lookup and Patient relationship are hints until the
        # account and card have been locked and re-read in revocation order.
        expected_user_id, expected_patient_id = user.id, patient.id
        expected_hash, expected_epoch = user.hashed_password, user.auth_epoch
        from uuid import uuid4

        from app.models.authentication import RefreshToken
        from app.models.patient import Patient
        from app.models.two_factor_auth import TwoFactorAuth
        from app.models.user import User
        from app.services.authentication_service import get_authentication_service
        from app.services.two_factor_service import get_two_factor_service

        user = (
            db.query(User)
            .filter(User.id == expected_user_id)
            .with_for_update(key_share=True)
            .populate_existing()
            .first()
        )
        if (
            user is None
            or not user.is_active
            or user.is_superuser
            or user.role != "Patient"
            or is_login_blocked_role(user.role)
            or user.hashed_password != expected_hash
            or user.auth_epoch != expected_epoch
        ):
            raise HTTPException(status_code=401, detail="Invalid credentials")
        patient = (
            db.query(Patient)
            .filter(Patient.id == expected_patient_id)
            .with_for_update()
            .populate_existing()
            .first()
        )
        if (
            patient is None
            or patient.is_deleted is not False
            or patient.user_id != user.id
            or patient.phone != credentials.phone
        ):
            raise HTTPException(status_code=401, detail="Invalid credentials")

        two_factor = (
            db.query(TwoFactorAuth).filter(TwoFactorAuth.user_id == user.id).first()
        )
        if two_factor and bool(two_factor.totp_enabled) != bool(
            two_factor.totp_verified
        ):
            raise HTTPException(status_code=401, detail="Invalid credentials")
        if two_factor and two_factor.totp_enabled:
            if not two_factor.totp_verified or not (
                credentials.totp_code or credentials.backup_code
            ):
                raise HTTPException(status_code=401, detail="Invalid credentials")
            success, _, _ = get_two_factor_service().verify_two_factor(
                db,
                user.id,
                totp_code=credentials.totp_code,
                backup_code=credentials.backup_code,
                commit=False,
            )
            if not success:
                raise HTTPException(status_code=401, detail="Invalid credentials")

        # Rotate old sessions and consume a backup code in the same commit as
        # the refresh-token record. A failure never returns a usable bearer.
        auth_service = get_authentication_service()
        auth_service.revoke_all_for_new_login_locked(db, user)
        # AUTH-BE-004: the mobile session proves TOTP only when it was required.
        mobile_two_factor_verified = bool(two_factor and two_factor.totp_enabled)
        access_token = auth_service.create_access_token(
            {
                "sub": str(user.id),
                "auth_epoch": user.auth_epoch,
                "two_factor_verified": mobile_two_factor_verified,
            }
        )
        jti = str(uuid4())
        refresh_token = auth_service.create_refresh_token(
            user.id,
            jti,
            auth_epoch=user.auth_epoch,
            two_factor_verified=mobile_two_factor_verified,
        )
        db.add(
            RefreshToken(
                user_id=user.id,
                token=refresh_token,
                jti=jti,
                expires_at=datetime.now(UTC)
                + timedelta(days=auth_service.refresh_token_expire_days),
            )
        )
        if credentials.device_token:
            user.device_token = credentials.device_token
            user.push_notifications_enabled = True

        result = MobileLoginResponse(
            access_token=access_token,
            refresh_token=refresh_token,
            expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
            user={
                "id": user.id,
                "username": user.username,
                "phone": patient.phone if patient else None,
                "role": user.role,
                "is_active": user.is_active,
            },
            permissions=crud_user.get_user_permissions(user),
        )
        db.commit()
        response.headers["Cache-Control"] = "no-store"
        return result

    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.error("Mobile login failed: %s", type(exc).__name__)
        raise HTTPException(status_code=500, detail="Internal server error")


@router.post("/auth/refresh", response_model=RefreshTokenResponse)
def mobile_refresh_token(
    refresh_token: str = Query(..., description="Refresh token issued at login"),
    db: Session = Depends(get_db),
):
    """PR-33: Mobile-friendly refresh endpoint.

    Wraps the same authentication_service.refresh_access_token logic as
    /authentication/refresh, but lives under /mobile/ for a consistent
    mobile API surface. Returns BOTH access_token and refresh_token
    because the service implements refresh-token rotation (RFC 6749 §10.4):
    each refresh issues a NEW refresh token and revokes the old one.
    """
    try:
        from app.services.authentication_service import get_authentication_service

        service = get_authentication_service()
        result = service.refresh_access_token(db, refresh_token)

        if not result.get("success"):
            raise HTTPException(
                status_code=401,
                detail=result.get("message", "Invalid refresh token"),
            )

        return {
            "access_token": result["access_token"],
            "refresh_token": result.get("refresh_token") or refresh_token,
            "token_type": result.get("token_type", "bearer"),
            "expires_in": result.get(
                "expires_in", settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60
            ),
        }

    except HTTPException:
        raise
    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get("/patients/me", response_model=PatientProfileOut)
def get_mobile_patient_profile(
    current_user=Depends(get_current_user), db: Session = Depends(get_db)
):
    """Профиль пациента для мобильного приложения"""
    try:
        # Получаем профиль пациента
        patient = get_patient_by_user_id(db, user_id=current_user.id)

        if not patient:
            raise HTTPException(status_code=404, detail="Профиль пациента не найден")

        # Получаем статистику
        upcoming_appointments = crud_appointment.count_upcoming_appointments(
            db, patient_id=patient.id
        )

        total_visits = crud_appointment.count_patient_visits(db, patient_id=patient.id)

        last_visit = crud_appointment.get_last_visit(db, patient_id=patient.id)

        return PatientProfileOut(
            id=patient.id,
            fio=patient.short_name(),
            phone=patient.phone or "",
            birth_year=patient.birth_date.year if patient.birth_date else None,
            address=patient.address,
            telegram_id=None,  # PR-3: telegram_id is on User/onboarding tables, not Patient
            created_at=patient.created_at,
        )

    except HTTPException:
        raise
    except Exception as e:
        import logging
        import traceback

        logging.getLogger(__name__).error(
            "GET /patients/me failed: %s\n%s", e, traceback.format_exc()
        )
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get("/appointments/upcoming", response_model=list[AppointmentUpcomingOut])
def get_upcoming_appointments(
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
    limit: int = Query(10, ge=1, le=50),
    offset: int = Query(0, ge=0),
):
    """Предстоящие записи пациента"""
    try:
        patient = get_patient_by_user_id(db, user_id=current_user.id)

        if not patient:
            raise HTTPException(status_code=404, detail="Профиль пациента не найден")

        appointments = crud_appointment.get_upcoming_appointments(
            db, patient_id=patient.id, limit=limit, offset=offset
        )

        result = []
        for appointment in appointments:
            # PR-3: appointment.doctor is a Doctor, name lives on Doctor.user.full_name
            doctor = appointment.doctor
            doctor_name = "Врач"
            specialty = "Врач"
            if doctor is not None:
                specialty = doctor.specialty or "Врач"
                if doctor.user is not None:
                    doctor_name = (
                        doctor.user.full_name or doctor.user.username or "Врач"
                    )

            result.append(
                AppointmentUpcomingOut(
                    id=appointment.id,
                    doctor_name=doctor_name,
                    specialty=specialty,
                    appointment_date=appointment.appointment_date,
                    status=appointment.status,
                    clinic_address="Главный филиал",
                )
            )

        return result

    except HTTPException:
        raise
    except Exception as e:
        import logging
        import traceback

        logging.getLogger(__name__).error(
            "GET /appointments/upcoming failed: %s\n%s", e, traceback.format_exc()
        )
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get("/appointments/{appointment_id}", response_model=MobileAppointmentDetailOut)
def get_appointment_detail(
    appointment_id: int,
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Детальная информация о записи"""
    try:
        patient = get_patient_by_user_id(db, user_id=current_user.id)

        if not patient:
            raise HTTPException(status_code=404, detail="Профиль пациента не найден")

        appointment = crud_appointment.get_appointment(
            db, appointment_id=appointment_id
        )

        if not appointment or appointment.patient_id != patient.id:
            raise HTTPException(status_code=404, detail="Запись не найдена")

        # PR-3: appointment.services is a JSON list[str], not a relationship.
        # appointment.doctor is now a relationship (added in this PR).
        # Doctor name lives on doctor.user.full_name.
        doctor = appointment.doctor
        doctor_name = "Врач"
        specialty = "Врач"
        if doctor is not None:
            specialty = doctor.specialty or "Врач"
            if doctor.user is not None:
                doctor_name = doctor.user.full_name or doctor.user.username or "Врач"

        # complaint / diagnosis / total_cost are not real Appointment columns
        # — return None rather than crash. (Mobile schema marks them optional.)
        return MobileAppointmentDetailOut(
            id=appointment.id,
            patient_id=appointment.patient_id,
            doctor_id=appointment.doctor_id or 0,
            doctor_name=doctor_name,
            specialty=specialty,
            appointment_date=appointment.appointment_date,
            status=appointment.status,
            complaint=getattr(appointment, "complaint", None),
            diagnosis=getattr(appointment, "diagnosis", None),
            total_cost=getattr(appointment, "total_cost", None),
            created_at=appointment.created_at,
            updated_at=appointment.updated_at or appointment.created_at,
        )

    except HTTPException:
        raise
    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


@router.post("/appointments/book", response_model=AppointmentUpcomingOut)
async def book_mobile_appointment(
    request: MobileBookAppointmentRequest,
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Запись к врачу через мобильное приложение"""
    try:
        patient = get_patient_by_user_id(db, user_id=current_user.id)

        if not patient:
            raise HTTPException(status_code=404, detail="Профиль пациента не найден")

        # Atomic slot reservation (Codex P1 round-7, ordering fixed round-8:
        # the per-doctor FOR UPDATE lock is taken BEFORE eligibility so a
        # concurrent deactivation must commit first and the eligibility
        # reads below see the post-commit state — lock-then-validate, never
        # validate-then-wait-then-proceed).
        lock_doctor_for_slot_reservation(db, request.doctor_id)

        # Lifecycle eligibility (Codex round-2 P1): every live appointment
        # writer must reject inactive/incomplete doctors — mobile booking
        # included (same contract as POST /appointments and the QR path).
        ensure_doctor_eligible_for_appointment(db, request.doctor_id)

        try:
            appointment_date = date.fromisoformat(request.preferred_date)
        except ValueError as exc:
            # Codex round-8 P2: malformed patient input must surface as a
            # 4xx validation error, not as a 500 from the catch-all.
            raise HTTPException(
                status_code=400,
                detail="Некорректный формат даты записи (ожидается YYYY-MM-DD)",
            ) from exc

        # Persist requested services through the REAL contract (Codex
        # round-3 P2): web/Telegram store service NAMES in the
        # Appointment.services JSON column at creation time — resolve the
        # mobile service IDs to names here. Inactive or unknown IDs are
        # rejected (Codex round-4 P2): the mobile search contract exposes
        # only Service.active == True rows, so a booking must never persist
        # an unavailable service; the former stub loop
        # (add_appointment_service) wrote nothing and is retired.
        try:
            service_selection = resolve_exact_service_selection(
                db,
                request.services,
                doctor_id=request.doctor_id,
            )
        except InvalidServiceSelection as exc:
            if str(exc) == "service_not_found_or_inactive":
                raise HTTPException(
                    status_code=400,
                    detail=(
                        "Услуги недоступны (не найдены или деактивированы): "
                        f"{sorted(request.services)}"
                    ),
                ) from exc
            raise HTTPException(
                status_code=422,
                detail={"code": str(exc), "field": "services"},
            ) from exc
        service_names = list(service_selection.names)
        duration_minutes_snapshot = service_selection.duration_minutes_snapshot

        # Check the interval we will persist. Date-only requests never reserve
        # a concrete slot.
        if (
            request.preferred_time
            and crud_appointment.appointment.is_time_slot_occupied(
                db,
                doctor_id=request.doctor_id,
                appointment_date=appointment_date,
                appointment_time=request.preferred_time,
                duration_minutes_snapshot=duration_minutes_snapshot,
            )
        ):
            raise HTTPException(
                status_code=409,
                detail="Это время уже занято у выбранного врача",
            )

        # Создаем запись. NOTE: the handler used to bind the wrong request
        # schema and referenced nonexistent Appointment columns (complaint,
        # source) — the endpoint returned 500 for EVERY valid request
        # (pre-existing bug surfaced by the round-2 eligibility tests).
        # Bound schema is now MobileBookAppointmentRequest (the shape this
        # handler was written for) and only real model columns are written:
        # the patient's complaint AND notes are both preserved (Codex
        # round-3 P1 — never silently discard one of them).
        notes_parts = [p for p in (request.complaint, request.notes) if p]
        appointment_data = {
            "patient_id": patient.id,
            "doctor_id": request.doctor_id,
            "appointment_date": appointment_date,
            "appointment_time": request.preferred_time,
            "notes": "\n".join(notes_parts) or None,
            "status": "scheduled",
            "services": service_names,
            "duration_minutes_snapshot": duration_minutes_snapshot,
        }

        appointment = crud_appointment.create_appointment(db, appointment_data)

        # PR-3: doctor lives in the doctors table, not users. Use clinic CRUD.
        from app.crud import clinic as crud_clinic

        doctor = crud_clinic.get_doctor_by_id(db, doctor_id=request.doctor_id)
        doctor_name = "Врач"
        specialty = "Врач"
        if doctor is not None:
            specialty = doctor.specialty or "Врач"
            if doctor.user is not None:
                doctor_name = doctor.user.full_name or doctor.user.username or "Врач"

        # Booking has already committed. Keep its result independent of
        # provider availability, while recording failures for operators.
        try:
            outcomes = await notification_sender_service.send_appointment_confirmation(
                db, appointment.id
            )
            if not outcomes or not any(outcomes.values()):
                logger.warning("No successful appointment notification channel")
        except Exception as exc:
            logger.warning("Appointment notification failed (%s)", type(exc).__name__)

        return AppointmentUpcomingOut(
            id=appointment.id,
            doctor_name=doctor_name,
            specialty=specialty,
            appointment_date=appointment.appointment_date,
            status=appointment.status,
            clinic_address="Главный филиал",
        )

    except HTTPException:
        raise
    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


def _mobile_lab_result(result: dict) -> LabResultOut:
    fields = {
        "id": result["id"],
        "test_name": result["test_name"] or "",
        "result_value": result["value"] or "",
        "reference_range": result["ref_range"] or "",
        "unit": result["unit"] or "",
        "result_date": result["created_at"],
        "status": "abnormal" if result["abnormal"] else "normal",
        "notes": result["notes"],
    }
    if result["source_instance_id"] is not None:
        fields.update(
            source_root_instance_id=result["source_root_instance_id"],
            source_instance_id=result["source_instance_id"],
            supersedes_instance_id=result["supersedes_instance_id"],
            result_date=result["released_at"] or result["created_at"],
            status="unknown",
        )
        snapshot = result["evaluation_snapshot"]
        if isinstance(snapshot, dict):
            evaluation_status = snapshot.get("status")
            interpretation = snapshot.get("interpretation")
            fields.update(
                evaluation_status=evaluation_status, interpretation=interpretation
            )

            if evaluation_status in ("not_evaluated", "not_applicable", "missing"):
                fields["status"] = evaluation_status
            elif evaluation_status == "evaluated" and result["value"]:
                if interpretation in ("low", "high", "warning", "abnormal", "critical"):
                    fields["status"] = "abnormal"
                elif interpretation in (
                    "normal",
                    "negative",
                    "positive",
                    "indeterminate",
                ):
                    fields["status"] = interpretation

            # Cleared projections may still hold the preceding version's unit/range.
            fields.update(
                unit=snapshot.get("unit") or "",
                reference_range=result["resolved_reference_text"] or "",
            )

    return LabResultOut(**fields)


@router.get(
    "/lab/results", response_model=list[LabResultOut], response_model_exclude_unset=True
)
def get_lab_results(
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
):
    """Результаты анализов пациента"""
    try:
        patient = get_patient_by_user_id(db, user_id=current_user.id)

        if not patient:
            raise HTTPException(status_code=404, detail="Профиль пациента не найден")

        results = crud_lab.get_patient_lab_results(
            db, patient_id=patient.id, limit=limit, offset=offset
        )

        return [_mobile_lab_result(result) for result in results]

    except HTTPException:
        raise
    except Exception as e:
        import logging
        import traceback

        logging.getLogger(__name__).error(
            "GET /lab/results failed: %s\n%s", e, traceback.format_exc()
        )
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get("/stats", response_model=MobileQuickStats)
def get_mobile_quick_stats(
    current_user=Depends(get_current_user), db: Session = Depends(get_db)
):
    """Быстрая статистика для мобильного приложения.

    PR-32 (High-39): Consolidated 5+ separate queries into 2 aggregate queries:
    1. Single aggregate over appointments table: COUNT(completed), COUNT(upcoming),
       MAX(appointment_date) for last_visit — replaces count_patient_visits,
       count_upcoming_appointments, get_last_visit.
    2. Single JOIN+SUM over payments+appointments — replaces get_patient_total_spent
       (which had its own N+1: 1 query for visits + 1 per visit for payments).
    Only count_pending_payments remains separate (different filter criteria).
    """
    try:
        patient = get_patient_by_user_id(db, user_id=current_user.id)

        if not patient:
            raise HTTPException(status_code=404, detail="Профиль пациента не найден")

        from datetime import datetime

        from sqlalchemy import case, func

        from app.crud.payment import count_pending_payments
        from app.models.appointment import Appointment
        from app.models.payment import Payment

        today = datetime.now().date()

        # Single aggregate query: completed count, upcoming count, last visit date.
        # Replaces count_patient_visits + count_upcoming_appointments + get_last_visit.
        completed_status_set = ["completed", "in_visit"]
        upcoming_status_set = ["planned", "confirmed", "paid"]

        stats_row = (
            db.query(
                func.count(
                    case(
                        (Appointment.status.in_(completed_status_set), Appointment.id),
                    )
                ).label("completed_count"),
                func.count(
                    case(
                        (
                            and_(
                                Appointment.status.in_(upcoming_status_set),
                                Appointment.appointment_date >= today,
                            ),
                            Appointment.id,
                        ),
                    )
                ).label("upcoming_count"),
                func.max(
                    case(
                        (
                            Appointment.status.in_(completed_status_set),
                            Appointment.appointment_date,
                        ),
                    )
                ).label("last_visit_date"),
            )
            .filter(Appointment.patient_id == patient.id)
            .one()
        )

        total_appointments = int(stats_row.completed_count or 0)
        upcoming_appointments = int(stats_row.upcoming_count or 0)
        completed_appointments = total_appointments - upcoming_appointments
        last_visit_date = stats_row.last_visit_date

        # Single JOIN+SUM query for total_spent.
        # Replaces get_patient_total_spent which had N+1 (1 visits query + 1 per visit).
        total_spent = float(
            db.query(func.coalesce(func.sum(Payment.amount), 0))
            .join(Appointment, Payment.visit_id == Appointment.id)
            .filter(
                Appointment.patient_id == patient.id,
                Payment.status == "paid",
            )
            .scalar()
            or 0.0
        )

        favorite_doctor = None  # Пока не реализовано
        pending_payments = count_pending_payments(db, patient_id=patient.id)

        return MobileQuickStats(
            total_appointments=total_appointments,
            upcoming_appointments=upcoming_appointments,
            completed_appointments=completed_appointments,
            total_spent=total_spent,
            last_visit=last_visit_date,
            favorite_doctor=favorite_doctor.name if favorite_doctor else None,
            pending_payments=pending_payments,
        )

    except HTTPException:
        raise
    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get("/notifications", response_model=list[dict])
def get_mobile_notifications(
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    delivery_id: UUID | None = None,
):
    """История уведомлений для мобильного приложения"""
    try:
        patient = get_patient_by_user_id(db, user_id=current_user.id)
        notifications = _get_mobile_notification_rows(
            db,
            user_id=current_user.id,
            patient_id=patient.id if patient else None,
            limit=limit,
            offset=offset,
            delivery_id=delivery_id,
        )

        return [
            {
                "id": notif.get("delivery_id") or notif.get("id"),
                "title": notif.get("title", ""),
                "message": notif.get("message", ""),
                "type": notif.get("event_type", notif.get("notification_type", "")),
                "data": notif.get("payload_snapshot", {}) or {},
                "sent_at": notif.get("created_at"),
                "read": notif.get("is_read", notif.get("read_at") is not None),
            }
            for notif in notifications
        ]

    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


@router.post("/notifications/{notification_id}/read", response_model=dict[str, Any])
async def mark_notification_read(
    notification_id: str,
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Отметить уведомление как прочитанное"""
    try:
        # NOTIF-REAUDIT-28 P0-2: используем await (раньше run_until_complete
        # внутри async-эндпоинта падал с RuntimeError). mark_read ожидает
        # delivery_id: str, а не int.
        platform = get_notification_platform_service(db)
        try:
            await platform.mark_read(
                current_user=current_user,
                delivery_id=notification_id,
            )
        except PermissionError:
            raise HTTPException(status_code=404, detail="Уведомление не найдено")

        return {"message": "Уведомление отмечено как прочитанное"}

    except HTTPException:
        raise
    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


@router.get("/health", response_model=dict[str, Any])
def mobile_health_check():
    """Проверка здоровья мобильного API"""
    return {
        "status": "ok",
        "mobile_api": "active",
        "timestamp": datetime.now(UTC),
        "version": "1.0.0",
    }


@router.post("/notifications/test-push", response_model=MobilePushTestResponse)
async def test_push_notification(
    current_user=Depends(get_current_user), db: Session = Depends(get_db)
):
    """Тестирование push-уведомлений"""
    try:
        from app.services.notifications_pkg._channels import PushOutcome

        outcome = PushOutcome()
        await notification_sender_service.send_push(
            user_id=current_user.id,
            title="Тестовое уведомление",
            message="Это тестовое push-уведомление от мобильного API",
            data={"test": "true", "timestamp": datetime.now(UTC).isoformat()},
            db=db,
            outcome=outcome,
        )
        accepted = outcome.fcm_status == "accepted"
        return {
            "status": "success" if accepted else "error",
            "message": (
                "FCM принял тестовое уведомление" if accepted
                else "Отправка тестового уведомления через FCM не подтверждена"
            ),
            "inbox_saved": outcome.inbox_saved,
            "fcm_status": outcome.fcm_status,
            "timestamp": datetime.now(UTC).isoformat(),
        }

    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


# ==================== PR-6: Missing endpoints ====================


@router.get("/doctors", response_model=list[dict[str, Any]])
def list_mobile_doctors(
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
    specialty: str | None = Query(None, description="Filter by specialty"),
    limit: int = Query(50, ge=1, le=200),
):
    """List doctors for the mobile app (PR-6).

    Returns a mobile-friendly list of doctors with id, name, specialty.
    Optional specialty filter.
    """
    try:
        from app.crud import clinic as crud_clinic

        # Lifecycle eligibility (Codex round-2 P2, refined round-7 P2): the
        # incomplete-profile ("general" sentinel) predicate is applied IN
        # THE DATABASE QUERY (eligible_only=True) — this list feeds the
        # patient-facing booking selector, and filtering the sentinel AFTER
        # the crud row cap omitted eligible doctors beyond the cap while
        # the requested limit allowed more rows.
        if specialty:
            doctors = crud_clinic.get_doctors_by_specialty(
                db,
                specialty=specialty,
                eligible_only=True,
                exclude_internal_only=True,
            )
        else:
            doctors = crud_clinic.get_doctors(
                db,
                active_only=True,
                eligible_only=True,
                exclude_internal_only=True,
            )
        # Limit
        doctors = doctors[:limit]

        result = []
        for doctor in doctors:
            name = "Врач"
            if doctor.user is not None:
                name = doctor.user.full_name or doctor.user.username or "Врач"
            result.append(
                {
                    "id": doctor.id,
                    "name": name,
                    "specialty": doctor.specialty,
                    "cabinet": doctor.cabinet,
                    "active": doctor.active,
                }
            )
        return result

    except HTTPException:
        raise
    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")


@router.post("/attest", response_model=dict[str, Any])
def attest_device(
    request: MobileAttestRequest,
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Verify device attestation (PR-6).

    Accepts Play Integrity token (Android) or Device Check token (iOS).
    Returns verification status.

    PR-6 MVP: accepts the token and returns 'pending' — actual verification
    against Google Play Integrity API / Apple Device Check API requires
    server-side credentials and is out of scope for this PR. The endpoint
    exists so the mobile app can submit tokens; verification will be
    implemented in a follow-up PR.

    P0-6d FIX: ``request`` is now typed as ``MobileAttestRequest`` so
    Pydantic validates ``platform`` (must be ``android`` or ``ios``)
    and caps token sizes at 32KB before the handler runs.
    """
    try:
        platform = request.platform
        # platform is already validated by Pydantic pattern to be 'android' or 'ios'

        if platform == "android":
            token = request.integrity_token
            if not token:
                raise HTTPException(
                    status_code=400,
                    detail="integrity_token is required for Android",
                )
            # TODO PR-7: verify token via Google Play Integrity API
            # For now, accept and return pending
            return {
                "status": "pending",
                "platform": "android",
                "message": "Play Integrity token received; verification pending",
                "user_id": current_user.id,
            }
        else:  # ios
            token = request.device_token
            if not token:
                raise HTTPException(
                    status_code=400,
                    detail="device_token is required for iOS",
                )
            # TODO PR-7: verify token via Apple Device Check API
            return {
                "status": "pending",
                "platform": "ios",
                "message": "Device Check token received; verification pending",
                "user_id": current_user.id,
            }

    except HTTPException:
        raise
    except Exception as exc:
        log_endpoint_error("app/api/v1/endpoints/mobile_api.py", exc)
        raise HTTPException(status_code=500, detail="Internal server error")

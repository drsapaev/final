"""
Telegram webhook routes.

Split from telegram_webhook.py (5647 LOC → modular).
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.api.v1.endpoints.telegram_webhook._clinic_bot import *  # noqa: F401, F403
from app.api.v1.endpoints.telegram_webhook._clinic_bot import (  # noqa: F401
    TelegramMiniAppBookingDepartmentsRequest,
    TelegramMiniAppBookingServicesRequest,
    _build_mini_app_appointment_booking_preview_from_request,
    _build_mini_app_patient_cabinet_summary_from_request,
    _build_mini_app_patient_forms_preview_from_request,
    _build_mini_app_patient_manifest_from_request,
    _build_mini_app_patient_report_download_response,
    _handle_clinic_bot_update,
    _mini_app_booking_deny_reason,
    _mini_app_booking_departments_payload,
    _raise_telegram_webhook_internal_error,
    _resolve_mini_app_patient_scope_from_auth,
    _save_mini_app_patient_form_submission_from_request,
    _telegram_bot_info_failure,
    _telegram_user_from_onboarding_request_auth,
    _validate_webhook_secret,
)

# Import everything from all submodules (wildcard for backward compat)
from app.api.v1.endpoints.telegram_webhook._helpers import *  # noqa: F401, F403

# Specific imports
# Use the shared router from _helpers (not a new instance) so that routes
# registered here are visible when api.py imports telegram_webhook.router.
from app.api.v1.endpoints.telegram_webhook._helpers import (
    Depends,
    Request,
    Response,
    _ensure_bot_service_fresh,
    _telegram_update_summary,
    get_db,
    logger,
    router,  # noqa: F401
    status,
)
from app.api.v1.endpoints.telegram_webhook._patient_commands import *  # noqa: F401, F403
from app.api.v1.endpoints.telegram_webhook._staff_commands import *  # noqa: F401, F403
from app.schemas.notifications import (
    SendMessageRequest,
    TelegramWebhookUpdateRequest,
)
from app.schemas.public_booking_settings import (
    PublicBookingServiceErrorOut,
    PublicBookingServiceIdsOut,
    PublicBookingValidationErrorOut,
)
from app.schemas.telegram_mini_app_session import (
    TelegramMiniAppExchangeRequest,
    TelegramMiniAppRefreshRequest,
    TelegramMiniAppRevokeResponse,
    TelegramMiniAppSessionListResponse,
    TelegramMiniAppTokenResponse,
)

# PR-3: referenced via module namespace (not from-imported) so tests can
# monkeypatch telegram_webhook_dedup.* the same way they patch
# telegram_webhook.get_telegram_bot_service.
from app.services import telegram_webhook_dedup
from app.services.appointment_booking_routing import (
    attach_department_id,
    lock_department_for_booking,
    resolve_booking_department,
    resolve_doctor_routing_department,
)
from app.services.appointment_eligibility import ensure_doctor_eligible_for_appointment
from app.services.appointment_slot_guard import lock_doctor_for_slot_reservation
from app.services.public_booking_settings import (
    PublicBookingSettingsError,
    PublicBookingSettingsService,
)
from app.services.telegram_mini_app_jwt import (
    TelegramMiniAppAuthExchangeError,
    authenticate_patient_session,
    exchange_init_data_for_jwt,
    list_patient_sessions,
    refresh_patient_session,
    revoke_patient_sessions,
)

_MINI_APP_BOOKING_SELECTION_422 = {
    "model": PublicBookingValidationErrorOut,
    "description": (
        "Request validation failed or the exact service IDs are incompatible "
        "with the selected doctor or department."
    ),
}


def _release_claim_after_failure(
    db,
    update_id: int | None,
    bot_identity: str | None = None,
    owner_token: str | None = None,
) -> None:
    """PR-3: undo the dedup claim on any failure path.

    The handler may leave uncommitted state on ``db``; roll that back
    first, then drop the claim so Telegram's redelivery is reprocessed
    instead of being suppressed forever.
    """
    if update_id is None:
        return
    db.rollback()
    telegram_webhook_dedup.release_claim(db, update_id, bot_identity, owner_token)


@router.post(
    "/mini-app/onboarding/requests",
    response_model=PatientOnboardingSubmitResponse,
    operation_id="telegram_mini_app_submit_patient_onboarding_request",
)
def submit_mini_app_patient_onboarding_request(
    request_body: PatientOnboardingSubmitRequest,
    db: Session = Depends(get_db),
):
    """Submit a REQUEST_REVIEW onboarding request without creating a Patient."""

    telegram_user = _telegram_user_from_onboarding_request_auth(db, request_body)
    row, created = PatientOnboardingService(db).submit(
        telegram_user=telegram_user,
        payload=request_body,
    )
    return PatientOnboardingService(db).submit_response(row, created=created)


@router.post(
    "/mini-app/onboarding/status",
    response_model=PatientOnboardingStatusResponse,
    operation_id="telegram_mini_app_read_patient_onboarding_status",
)
def read_mini_app_patient_onboarding_status(
    request_body: PatientOnboardingAuthRequest,
    db: Session = Depends(get_db),
):
    """Return the caller's own onboarding request status."""

    telegram_user = _telegram_user_from_onboarding_request_auth(db, request_body)
    return PatientOnboardingService(db).own_status_response(telegram_user)


@router.get(
    "/onboarding/requests",
    response_model=RegistrarOnboardingListResponse,
    operation_id="telegram_registrar_list_patient_onboarding_requests",
)
def list_registrar_patient_onboarding_requests(
    status_filter: str = "pending_review",
    limit: int = 50,
    offset: int = 0,
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """List patient onboarding requests for registrar review."""

    allowed_statuses = {
        "pending_review",
        "linked_existing",
        "created_patient",
        "needs_more_info",
        "rejected",
        "cancelled",
        "expired",
    }
    if status_filter and status_filter not in allowed_statuses:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"reason": "onboarding_status_invalid"},
        )
    safe_limit = max(1, min(int(limit), 100))
    safe_offset = max(0, int(offset))
    return PatientOnboardingService(db).list_pending(
        status_filter=status_filter,
        limit=safe_limit,
        offset=safe_offset,
    )


@router.get(
    "/onboarding/analytics/summary",
    response_model=OnboardingAnalyticsSummaryResponse,
    operation_id="telegram_registrar_patient_onboarding_analytics_summary",
)
def get_registrar_patient_onboarding_analytics_summary(
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """Return safe onboarding funnel metrics for the registrar/admin dashboard."""

    del current_user
    return PatientOnboardingService(db).analytics_summary()


@router.get(
    "/onboarding/requests/export",
    operation_id="telegram_registrar_export_patient_onboarding_requests_csv",
    response_model=dict[str, Any],
)
def export_registrar_patient_onboarding_requests_csv(
    status_filter: str = "",
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """Export masked onboarding requests for operational review."""

    del current_user
    csv_text = PatientOnboardingService(db).export_requests_csv(
        status_filter=status_filter
    )
    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": (
                'attachment; filename="telegram_onboarding_requests.csv"'
            )
        },
    )


@router.post(
    "/onboarding/requests/{request_id}/search-patients",
    response_model=OnboardingSearchResponse,
    operation_id="telegram_registrar_search_patient_onboarding_candidates",
)
def search_patient_candidates_for_onboarding_request(
    request_id: int,
    request_body: OnboardingPatientSearchRequest,
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """Search safe duplicate candidates before linking or creating a patient."""

    return PatientOnboardingService(db).search_candidates_for_request(
        request_id=request_id,
        actor=current_user,
        search_payload=request_body,
    )


@router.post(
    "/onboarding/requests/{request_id}/link-existing",
    response_model=RegistrarOnboardingActionResponse,
    operation_id="telegram_registrar_link_existing_patient_onboarding_request",
)
def link_existing_patient_onboarding_request(
    request_id: int,
    request_body: RegistrarPatientLinkDecisionRequest,
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """Link a reviewed onboarding request to an existing patient."""

    return PatientOnboardingService(db).link_existing_patient(
        request_id=request_id,
        payload=request_body,
        actor=current_user,
    )


@router.post(
    "/onboarding/requests/{request_id}/create-patient",
    response_model=RegistrarOnboardingActionResponse,
    operation_id="telegram_registrar_create_patient_from_onboarding_request",
)
def create_patient_from_onboarding_request(
    request: Request,
    request_id: int,
    request_body: RegistrarPatientCreateDecisionRequest,
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """Create a Patient only after staff review, then link Telegram."""

    return PatientOnboardingService(db).create_patient_from_request(
        request=request,
        request_id=request_id,
        payload=request_body,
        actor=current_user,
    )


@router.post(
    "/onboarding/requests/{request_id}/request-more-info",
    response_model=RegistrarOnboardingActionResponse,
    operation_id="telegram_registrar_request_more_info_onboarding_request",
)
def request_more_info_for_onboarding_request(
    request_id: int,
    request_body: RegistrarOnboardingReviewDecisionRequest,
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """Ask the patient for more safe intake details."""

    return PatientOnboardingService(db).request_more_info(
        request_id=request_id,
        actor=current_user,
        reason_code=request_body.reason_code,
        safe_note=request_body.safe_note,
    )


@router.post(
    "/onboarding/requests/{request_id}/reject",
    response_model=RegistrarOnboardingActionResponse,
    operation_id="telegram_registrar_reject_patient_onboarding_request",
)
def reject_patient_onboarding_request(
    request_id: int,
    request_body: RegistrarOnboardingReviewDecisionRequest,
    current_user: User = Depends(require_roles("Admin", "Registrar")),
    db: Session = Depends(get_db),
):
    """Reject an onboarding request with a safe patient-facing reason."""

    return PatientOnboardingService(db).reject(
        request_id=request_id,
        actor=current_user,
        reason_code=request_body.reason_code,
        safe_note=request_body.safe_note,
    )


# Patient session authentication is independent of staff auth/2FA.
_patient_session_bearer = HTTPBearer(
    auto_error=False,
    scheme_name="TelegramMiniAppPatientBearer",
)


def _require_patient_session_token(
    credentials: HTTPAuthorizationCredentials | None = Depends(_patient_session_bearer),
) -> str:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(
            status_code=401,
            detail={"reason": "session_required"},
            headers={"WWW-Authenticate": "Bearer"},
        )
    return credentials.credentials


def _session_error(exc: TelegramMiniAppAuthExchangeError) -> HTTPException:
    code = {
        "session_not_found": 404,
        "current_session_requires_logout": 400,
    }.get(exc.reason, 401)
    return HTTPException(
        status_code=code,
        detail={"reason": exc.reason},
        headers={"WWW-Authenticate": "Bearer"} if code == 401 else None,
    )


def _audit_patient_session(db, auth, request, action, count=None):
    from app.services.patient_access_audit import log_patient_access

    log_patient_access(
        db=db,
        scope=auth.scope,
        resource_type="session_management",
        action=action,
        outcome="success",
        request=request,
        session_id=auth.session.id,
        extra_data={"revoked_count": count} if count is not None else None,
    )


@router.post(
    "/mini-app/auth/exchange",
    operation_id="telegram_mini_app_auth_exchange",
    response_model=TelegramMiniAppTokenResponse,
)
def exchange_mini_app_auth(
    request_body: TelegramMiniAppExchangeRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
):
    """Consume signed Telegram initData once and create a patient-only session."""
    from app.api.v1.endpoints.admin_telegram import _get_configured_bot_token

    response.headers["Cache-Control"] = "no-store"
    bot_token = _get_configured_bot_token(db)
    if not bot_token:
        raise HTTPException(status_code=503, detail={"reason": "bot_token_required"})
    try:
        result = exchange_init_data_for_jwt(
            db,
            request_body.init_data.get_secret_value(),
            bot_token=bot_token,
            request_user_agent=request.headers.get("user-agent"),
        )
        auth = authenticate_patient_session(db, result["access_token"])
    except TelegramMiniAppAuthExchangeError as exc:
        raise HTTPException(status_code=403, detail={"reason": exc.reason}) from exc
    _audit_patient_session(db, auth, request, "login")
    return result


@router.post(
    "/mini-app/auth/refresh",
    operation_id="telegram_mini_app_auth_refresh",
    response_model=TelegramMiniAppTokenResponse,
)
def refresh_mini_app_auth(
    request_body: TelegramMiniAppRefreshRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
):
    """Rotate a signed refresh credential without extending the session lifetime."""
    response.headers["Cache-Control"] = "no-store"
    try:
        result = refresh_patient_session(
            db, request_body.refresh_token.get_secret_value()
        )
        auth = authenticate_patient_session(db, result["access_token"])
    except TelegramMiniAppAuthExchangeError as exc:
        raise _session_error(exc) from exc
    _audit_patient_session(db, auth, request, "refresh")
    return result


@router.post(
    "/mini-app/sessions/list",
    operation_id="telegram_mini_app_patient_sessions_list",
    response_model=TelegramMiniAppSessionListResponse,
)
def list_mini_app_patient_sessions(
    request: Request,
    response: Response,
    token: str = Depends(_require_patient_session_token),
    db: Session = Depends(get_db),
):
    """List this patient's active devices and identify the current JWT session."""
    response.headers["Cache-Control"] = "no-store"
    try:
        auth, result = list_patient_sessions(db, token)
    except TelegramMiniAppAuthExchangeError as exc:
        raise _session_error(exc) from exc
    _audit_patient_session(db, auth, request, "view")
    return result


@router.post(
    "/mini-app/sessions/revoke-all",
    operation_id="telegram_mini_app_patient_sessions_revoke_all",
    response_model=TelegramMiniAppRevokeResponse,
)
def revoke_all_mini_app_patient_sessions(
    request: Request,
    response: Response,
    token: str = Depends(_require_patient_session_token),
    db: Session = Depends(get_db),
):
    """Revoke all OTHER sessions; the calling JWT session remains active."""
    response.headers["Cache-Control"] = "no-store"
    try:
        auth, count = revoke_patient_sessions(db, token)
    except TelegramMiniAppAuthExchangeError as exc:
        raise _session_error(exc) from exc
    _audit_patient_session(db, auth, request, "revoke_others", count)
    return {"revoked": True, "revoked_count": count}


@router.post(
    "/mini-app/sessions/{session_id}/revoke",
    operation_id="telegram_mini_app_patient_session_revoke",
    response_model=TelegramMiniAppRevokeResponse,
)
def revoke_mini_app_patient_session(
    session_id: UUID,
    request: Request,
    response: Response,
    token: str = Depends(_require_patient_session_token),
    db: Session = Depends(get_db),
):
    """Revoke one other device owned by this patient."""
    response.headers["Cache-Control"] = "no-store"
    try:
        auth, count = revoke_patient_sessions(db, token, target_id=str(session_id))
    except TelegramMiniAppAuthExchangeError as exc:
        raise _session_error(exc) from exc
    _audit_patient_session(db, auth, request, "revoke", count)
    return {"revoked": True, "revoked_count": count}


@router.post(
    "/mini-app/auth/logout",
    operation_id="telegram_mini_app_auth_logout",
    response_model=TelegramMiniAppRevokeResponse,
)
def logout_mini_app_patient_session(
    request: Request,
    response: Response,
    token: str = Depends(_require_patient_session_token),
    db: Session = Depends(get_db),
):
    """Explicitly terminate the current access and refresh credentials."""
    response.headers["Cache-Control"] = "no-store"
    try:
        auth, count = revoke_patient_sessions(db, token, logout=True)
    except TelegramMiniAppAuthExchangeError as exc:
        raise _session_error(exc) from exc
    _audit_patient_session(db, auth, request, "logout", count)
    return {"revoked": True, "revoked_count": count}


@router.post(
    "/mini-app/booking/departments",
    operation_id="telegram_mini_app_list_booking_departments",
    response_model=dict[str, Any],
)
def list_mini_app_booking_departments(
    request_body: TelegramMiniAppBookingDepartmentsRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Round-12 (owner P1, PR #3386 review): ACTIVE departments for the
    Mini App booking form's department selector.

    The form submits the canonical `Department.key` picked from THIS list —
    a localized free-text label ("Кардиология") is not a `Department.key`
    and would be refused with 400 `department_unknown` by the routing
    contract. Same authenticated identity surface as the booking endpoints
    themselves (initData primary, entry token allowed); no PHI is returned.
    """

    try:
        _resolve_mini_app_patient_scope_from_auth(
            db,
            init_data_payload=request_body.init_data,
            entry_token=request_body.entry_token,
            expected_section=request_body.section or "appointments",
            request=request,
        )
    except TelegramMiniAppInitDataError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"reason": exc.reason},
        ) from exc
    except TelegramMiniAppSessionScopeError as exc:
        raise HTTPException(
            status_code=_mini_app_booking_scope_status_code(exc.reason),
            detail={"reason": exc.reason},
        ) from exc
    return _mini_app_booking_departments_payload(db)


@router.post(
    "/mini-app/booking/services",
    response_model=PublicBookingServiceIdsOut,
    responses={
        400: {
            "model": PublicBookingServiceErrorOut,
            "description": "Patient booking request scope is invalid.",
        },
        403: {
            "model": PublicBookingServiceErrorOut,
            "description": "Patient identity or scope is invalid.",
        },
        503: {
            "model": PublicBookingServiceErrorOut,
            "description": "Booking settings are unavailable.",
        },
    },
    operation_id="telegram_mini_app_list_booking_services",
    summary="Получить услуги, разрешённые для онлайн-записи",
)
def list_mini_app_booking_services(
    request_body: TelegramMiniAppBookingServicesRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> PublicBookingServiceIdsOut:
    """Return the current eligible Admin allowlist to an authenticated patient."""
    try:
        _resolve_mini_app_patient_scope_from_auth(
            db,
            init_data_payload=request_body.init_data,
            entry_token=request_body.entry_token,
            expected_section=request_body.section or "appointments",
            request=request,
        )
        service_ids = PublicBookingSettingsService(db).get_patient_booking_service_ids()
    except TelegramMiniAppInitDataError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"reason": exc.reason},
        ) from exc
    except TelegramMiniAppSessionScopeError as exc:
        raise HTTPException(
            status_code=_mini_app_booking_scope_status_code(exc.reason),
            detail={"reason": exc.reason},
        ) from exc
    except PublicBookingSettingsError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"reason": exc.code},
        ) from exc
    return PublicBookingServiceIdsOut(service_ids=service_ids)


@router.post(
    "/mini-app/appointments/preview",
    operation_id="telegram_mini_app_preview_appointment_booking",
    response_model=dict[str, Any],
    responses={
        422: _MINI_APP_BOOKING_SELECTION_422,
        400: {
            "model": PublicBookingServiceErrorOut,
            "description": "Request is invalid or service is not approved for online booking.",
        },
        503: {
            "model": PublicBookingServiceErrorOut,
            "description": "Booking settings are unavailable.",
        },
    },
)
def preview_mini_app_appointment_booking(
    request_body: TelegramMiniAppAppointmentPreviewRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Return a trusted Mini App appointment preview without creating it."""

    preview, department_row = _build_mini_app_appointment_booking_preview_from_request(
        request_body,
        db,
        allow_entry_token=True,
        request=request,  # M4-P0-1: pass request for audit logging
    )
    # Round-11 (PR #3340 parity): the preview echoes the SAME resolved
    # routing context (department_id) the create will persist.
    return attach_department_id(preview.to_response_payload(), department_row)


@router.post(
    "/mini-app/forms/submissions",
    operation_id="telegram_mini_app_submit_patient_form",
    response_model=dict[str, Any],
)
def submit_mini_app_patient_form(
    request_body: TelegramMiniAppPatientFormSubmissionRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Create or update one protected Mini App patient form submission."""

    result = _save_mini_app_patient_form_submission_from_request(
        request_body,
        db,
        request=request,  # M4-P0-1: pass request for audit logging
    )
    return result.to_response_payload()


@router.post(
    "/mini-app/cabinet/summary",
    operation_id="telegram_mini_app_patient_cabinet_summary",
    response_model=dict[str, Any],
)
def preview_mini_app_patient_cabinet_summary(
    request_body: TelegramMiniAppPatientCabinetSummaryRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Return protected patient cabinet summary without exposing Telegram ids."""

    return _build_mini_app_patient_cabinet_summary_from_request(
        request_body,
        db,
        request=request,  # M4-P0-1: pass request for audit logging
    )


@router.post(
    "/mini-app/reports/download",
    operation_id="telegram_mini_app_patient_report_download",
    response_model=dict[str, Any],
)
def download_mini_app_patient_report(
    request_body: TelegramMiniAppPatientReportDownloadRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Return one protected ready PDF report for the linked Mini App patient."""

    return _build_mini_app_patient_report_download_response(
        request_body,
        db,
        request=request,  # M4-P0-1: pass request for audit logging
    )


@router.post(
    "/mini-app/patient/manifest",
    operation_id="telegram_mini_app_patient_manifest",
    response_model=dict[str, Any],
)
def preview_mini_app_patient_manifest(
    request_body: TelegramMiniAppPatientManifestRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Return safe Mini App capability manifest for a linked patient."""

    return _build_mini_app_patient_manifest_from_request(
        request_body,
        db,
        request=request,  # M4-P0-1: pass request for audit logging
    )


@router.post(
    "/mini-app/forms/preview",
    operation_id="telegram_mini_app_preview_patient_forms",
    response_model=dict[str, Any],
)
def preview_mini_app_patient_forms(
    request_body: TelegramMiniAppPatientFormsPreviewRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Return trusted Mini App patient form metadata without storing data."""

    preview = _build_mini_app_patient_forms_preview_from_request(
        request_body,
        db,
        request=request,  # M4-P0-1: pass request for audit logging
    )
    return preview.to_response_payload()


@router.post(
    "/mini-app/appointments",
    status_code=status.HTTP_201_CREATED,
    operation_id="telegram_mini_app_create_appointment_booking",
    response_model=dict[str, Any],
    responses={
        422: _MINI_APP_BOOKING_SELECTION_422,
        400: {
            "model": PublicBookingServiceErrorOut,
            "description": "Request is invalid or service is not approved for online booking.",
        },
        503: {
            "model": PublicBookingServiceErrorOut,
            "description": "Booking settings are unavailable.",
        },
    },
)
def create_mini_app_appointment_booking(
    request_body: TelegramMiniAppAppointmentPreviewRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Create one trusted Mini App appointment for a linked patient."""

    # Round-12 (owner P1/P2, PR #3386 review): ``resolve_routing=False`` —
    # the routing context is resolved HERE, after the established
    # doctor_not_eligible gate (eligibility keeps precedence over the
    # request-shaped routing 400s) and re-validated under FOR UPDATE next
    # to the INSERT. The endpoint's own denial audit below preserves the
    # audited routing-refusal trail the shared helper provided in
    # round-11.
    (
        preview,
        _early_department_row,
    ) = _build_mini_app_appointment_booking_preview_from_request(
        request_body,
        db,
        allow_entry_token=True,
        request=request,  # M4-P0-1: pass request for audit logging
        resolve_routing=False,
        audit_action="create",
    )
    draft_payload = preview.draft.to_appointment_create_payload()
    department_row: Department | None = None

    from app.services.patient_access_audit import log_patient_access

    if preview.draft.doctor_id is not None:
        # Atomic slot reservation (Codex P1 round-7, ordering fixed round-8:
        # the per-doctor FOR UPDATE lock is taken BEFORE eligibility so a
        # concurrent deactivation must commit first and the eligibility read
        # below sees the post-commit state) — concurrent same-slot writers
        # (web/mobile/telegram) serialize on the doctor row.
        doctor_row = lock_doctor_for_slot_reservation(db, preview.draft.doctor_id)

        # Lifecycle eligibility (Codex round-2 P1): every live appointment
        # writer must reject inactive/incomplete doctors — the Telegram Mini
        # App booking included (same contract as POST /appointments, mobile
        # book, QR path). detail-dict style matches the slot-conflict reply
        # below so the Mini App error handling stays uniform.
        try:
            ensure_doctor_eligible_for_appointment(db, preview.draft.doctor_id)
        except HTTPException as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={
                    "reason": "doctor_not_eligible",
                    "message": exc.detail,
                },
            ) from exc

        if doctor_row is not None:
            # Round-12 (owner P1/P2, PR #3386 review): routing resolution
            # moved AFTER the eligibility gate (the established
            # doctor_not_eligible contract is unchanged) and BEFORE the slot
            # check (a routing refusal never creates anything). The
            # submitted key either matches the doctor's own canonical
            # department or the request is a controlled 400 — and the FINAL
            # canonical row is re-validated under FOR UPDATE so an admin
            # deactivate/delete racing the INSERT cannot persist a routing
            # context pointing at a non-active department.
            try:
                department_row = resolve_booking_department(
                    db, preview.draft.department
                )
                department_row = resolve_doctor_routing_department(
                    doctor_row, department_row
                )
                department_row = lock_department_for_booking(db, department_row)
            except HTTPException as exc:
                # SSOT parity (portal round-3): a routing denial leaves an
                # audit trail row too (the helper skipped routing).
                log_patient_access(
                    db=db,
                    scope=preview.scope,
                    resource_type="appointment",
                    action="create",
                    outcome="denied",
                    request=request,
                    extra_data={"reason": _mini_app_booking_deny_reason(exc.detail)},
                )
                raise
        else:
            # Doctor row vanished between the draft and the lock: the
            # eligibility gate above already answered; the submitted key is
            # still request-validated so a stale client cannot skip it.
            try:
                department_row = resolve_booking_department(
                    db, preview.draft.department
                )
            except HTTPException as exc:
                log_patient_access(
                    db=db,
                    scope=preview.scope,
                    resource_type="appointment",
                    action="create",
                    outcome="denied",
                    request=request,
                    extra_data={"reason": _mini_app_booking_deny_reason(exc.detail)},
                )
                raise

        if preview.draft.appointment_time:
            slot_occupied = appointment_crud.is_time_slot_occupied(
                db,
                doctor_id=preview.draft.doctor_id,
                appointment_date=preview.draft.appointment_date,
                appointment_time=preview.draft.appointment_time,
            )
            if slot_occupied:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={"reason": "appointment_time_slot_occupied"},
                )
    else:
        # Department-only booking: the resolved row IS the final routing
        # context — read FOR UPDATE so the active check is atomic with the
        # appointment INSERT (round-12 owner P1).
        try:
            department_row = resolve_booking_department(
                db, preview.draft.department, for_update=True
            )
        except HTTPException as exc:
            log_patient_access(
                db=db,
                scope=preview.scope,
                resource_type="appointment",
                action="create",
                outcome="denied",
                request=request,
                extra_data={"reason": _mini_app_booking_deny_reason(exc.detail)},
            )
            raise

    appointment_create_payload = dict(draft_payload)
    appointment_create_payload.pop("department", None)
    if department_row is not None:
        # Round-11 (PR #3340 parity): persist the server-resolved routing
        # FK — a Mini App doctor-booking no longer stores department_id
        # NULL, and a contradictory doctor/department pair is refused with
        # the SAME 400 reasons the portal publishes.
        appointment_create_payload["department_id"] = int(department_row.id)
    # Round-11: portal-INTERNAL creation schema (server-resolved FK only) —
    # the shared `AppointmentCreate` keeps no client-owned routing FK.
    appointment_in = appointment_schemas.PatientPortalAppointmentCreate(
        **appointment_create_payload
    )
    appointment = appointment_crud.create(
        db=db,
        obj_in=appointment_in,
        slot_conflict=HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"reason": "appointment_time_slot_occupied"},
        ),
    )

    # M4-P0-1: PHI audit trail — log appointment creation
    from app.services.patient_access_audit import log_patient_access

    log_patient_access(
        db=db,
        scope=preview.scope,
        resource_type="appointment",
        resource_id=str(appointment.id),
        action="create",
        outcome="success",
        request=request,
        extra_data={
            "appointment_date": str(preview.draft.appointment_date),
            "appointment_time": preview.draft.appointment_time,
            "department": preview.draft.department,
            "department_id": int(department_row.id) if department_row else None,
        },
    )

    return {
        "created": True,
        "appointment_id": int(appointment.id),
        "preview": attach_department_id(preview.to_response_payload(), department_row),
    }


@router.post("/webhook", response_model=dict[str, Any])
async def telegram_webhook(
    body: TelegramWebhookUpdateRequest, request: Request, db: Session = Depends(get_db)
):
    """
    Webhook endpoint для получения обновлений от Telegram
    """
    # PR-3: set once the dedup claim exists, so every failure path below
    # can release it. Secret validation runs BEFORE the claim — a 403/503
    # rejection must never write to the dedup ledger.
    claimed_update_id: int | None = None
    claimed_bot_identity: str | None = None
    claimed_owner_token: str | None = None
    try:
        # PR-3 (round 31): the secret validation returns the config row it
        # authenticated — the dedup identity is derived from THAT row's
        # credential snapshot, so a bot replacement landing between the
        # validation and the claim can no longer bind an old-bot update to
        # the replacement bot's identity.
        validated_config = _validate_webhook_secret(request, db)
        update = body.model_dump(exclude_none=True)
        logger.info(
            "Telegram webhook update accepted",
            extra=_telegram_update_summary(update),
        )

        # Получаем сервис бота
        # Resolve via package namespace so monkeypatch of
        # telegram_webhook.get_telegram_bot_service takes effect.
        bot_service = await _ensure_bot_service_fresh(db)

        # PR-3: claim the update_id before dispatching to any handler.
        # Claims are scoped to the STABLE per-bot identity (getMe bot id,
        # codex round 22 — unchanged across same-bot token rotations): a
        # replacement bot lands in a different key namespace and can never
        # collide with the previous bot's retained rows.
        # DUPLICATE → ACK 200 without re-running handlers, so Telegram
        # stops retrying a delivery that was already processed.
        # IN_FLIGHT → 503: a live handler owns the update — acknowledging
        # it as handled would lose the update if that handler later fails
        # (codex round 20); Telegram retries the delivery instead.
        # UNAVAILABLE → fail open and process anyway (dedup must never
        # reduce delivery availability).
        snapshot_token = None
        if validated_config is not None and getattr(
            validated_config, "bot_token", None
        ):
            # A stored credential EXISTS (codex round 32): it must
            # decrypt, or the delivery is deferred — silently falling
            # back to the service's (possibly env) token would claim an
            # update authenticated by THIS secret under ANOTHER bot's
            # identity.
            snapshot_token = getattr(validated_config, "decrypted_bot_token", None)
            if not snapshot_token:
                logger.warning(
                    "Telegram webhook validated credential failed to "
                    "decrypt — deferring the delivery"
                )
                return JSONResponse(
                    status_code=503,
                    content={"status": "identity_unavailable"},
                )
        # A config row WITHOUT a stored credential means the token comes
        # from the process-static env fallback — it cannot change
        # mid-process, so falling back to the service's token there is
        # race-free.
        identity_source = snapshot_token or getattr(bot_service, "bot_token", None)
        claimed_bot_identity = await telegram_webhook_dedup.resolve_ledger_bot_identity(
            identity_source
        )
        if claimed_bot_identity is None and body.update_id is not None:
            # PR-3 (round 26): without a SHARED identity a claim could
            # land in a transient namespace that another worker (which
            # resolved the real bot id) does not use — the same update
            # would be claimable under two keys and could execute twice.
            # Defer: 503 so Telegram retries once an identity is
            # available (persisted by whichever worker resolves first).
            logger.info(
                "Telegram webhook bot identity unavailable, retry "
                "requested update_id=%s",
                body.update_id,
            )
            return JSONResponse(
                status_code=503,
                content={"status": "identity_unavailable"},
            )
        claim = telegram_webhook_dedup.claim_update(
            db, body.update_id, claimed_bot_identity
        )
        if claim == telegram_webhook_dedup.DUPLICATE:
            logger.info(
                "Telegram webhook duplicate update suppressed update_id=%s",
                body.update_id,
            )
            return {"status": "ok", "handled": "duplicate_update"}
        if claim == telegram_webhook_dedup.IN_FLIGHT:
            logger.info(
                "Telegram webhook update in flight elsewhere, retry "
                "requested update_id=%s",
                body.update_id,
            )
            return JSONResponse(
                status_code=503,
                content={"status": "update_in_flight"},
            )
        if claim == telegram_webhook_dedup.CLAIMED:
            claimed_update_id = body.update_id
            claimed_owner_token = getattr(claim, "owner_token", None)

        # Обрабатываем обновление
        if await _handle_clinic_bot_update(update, db, bot_service):
            telegram_webhook_dedup.mark_processed(
                db, claimed_update_id, claimed_bot_identity, claimed_owner_token
            )
            return {"status": "ok", "handled": "clinic_bot_update"}

        # If _handle_clinic_bot_update returned False, the update was not
        # handled by any clinic bot handler. Try the legacy
        # process_webhook_update method as a fallback.
        process_wh = getattr(bot_service, "process_webhook_update", None)
        if callable(process_wh):
            await process_wh(update, db)

        telegram_webhook_dedup.mark_processed(
            db, claimed_update_id, claimed_bot_identity, claimed_owner_token
        )
        return {"status": "ok"}

    except HTTPException:
        _release_claim_after_failure(
            db, claimed_update_id, claimed_bot_identity, claimed_owner_token
        )
        raise
    except Exception as e:
        _release_claim_after_failure(
            db, claimed_update_id, claimed_bot_identity, claimed_owner_token
        )
        _raise_telegram_webhook_internal_error(
            "telegram_webhook",
            TELEGRAM_WEBHOOK_PUBLIC_ERROR,
            e,
        )


@router.get("/webhook", response_model=dict[str, Any])
async def verify_webhook(request: Request, db: Session = Depends(get_db)):
    """
    Проверка webhook (для верификации)
    """
    try:
        # Telegram может отправлять GET запросы для проверки webhook
        return {"status": "webhook_verified"}

    except HTTPException:
        raise
    except Exception as e:
        _raise_telegram_webhook_internal_error(
            "verify_webhook",
            "Ошибка проверки webhook",
            e,
        )


@router.post("/send-message", response_model=dict[str, Any])
async def send_message_to_user(
    chat_id: int,
    message: str,
    parse_mode: str = "HTML",
    body: SendMessageRequest = SendMessageRequest(),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Отправка сообщения пользователю через бота.

    P0-6e FIX: removed the redundant ``reply_markup: dict[str, Any] | None``
    keyword argument. The ``body: SendMessageRequest`` model is now the
    single source of truth for ``reply_markup`` — Pydantic caps the
    dict at 50 keys via ``SendMessageRequest._validate_reply_markup_size``.
    Direct callers (e.g. unit tests) should pass ``body=SendMessageRequest(reply_markup=...)``
    instead of ``reply_markup=...``.
    """
    try:
        # Resolve ``get_telegram_bot_service`` via the package attribute at
        # call time. Unit tests monkeypatch ``telegram_webhook.get_telegram_bot_service``
        # (the package-level binding); looking the function up via the local
        # module import would bypass that patch.
        bot_service = await _ensure_bot_service_fresh(db)

        effective_reply_markup = body.reply_markup
        success = await bot_service._send_message(
            chat_id=chat_id, text=message, reply_markup=effective_reply_markup
        )

        if success:
            return {"status": "sent"}
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Ошибка отправки сообщения",
            )

    except HTTPException:
        raise
    except Exception as e:
        _raise_telegram_webhook_internal_error(
            "send_message_to_user",
            TELEGRAM_SEND_PUBLIC_ERROR,
            e,
        )


@router.get(
    "/bot-info",
    operation_id="telegram_webhook_get_bot_info",
    response_model=dict[str, Any],
)
async def get_bot_info(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Получить информацию о боте
    """
    try:
        bot_service = await _ensure_bot_service_fresh(db)

        if not bot_service.bot_token:
            return {"active": False, "message": "Бот не настроен"}

        # Получаем информацию о боте через API
        import httpx

        response = httpx.get(
            f"https://api.telegram.org/bot{bot_service.bot_token}/getMe", timeout=10
        )

        if response.status_code == 200:
            bot_data = response.json()
            if bot_data.get("ok"):
                return {
                    "active": True,
                    "bot_info": bot_data["result"],
                    "webhook_url": bot_service.webhook_url,
                }

        return {"active": False, "message": "Ошибка получения информации о боте"}

    except HTTPException:
        raise
    except Exception as e:
        return _telegram_bot_info_failure(e)

"""
EMR v2 API Endpoints - Production EMR with versioning

Endpoints:
- GET  /emr/{visit_id}           - Get current EMR for visit
- GET  /emr/{visit_id}/history   - Get all revisions
- GET  /emr/{visit_id}/version/{v} - Get specific version
- POST /emr/{visit_id}           - Create or update EMR (new version)
- POST /emr/{visit_id}/sign      - Sign EMR (finalize)
- POST /emr/{visit_id}/amend     - Create amendment (post-sign)
- POST /emr/{visit_id}/restore   - Restore to specific version
- GET  /emr/{visit_id}/diff      - Compare two versions
- GET  /emr/patient/{patient_id} - Get all EMRs for patient
"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api import deps
from app.core.audit import log_critical_change
from app.models.clinic import Doctor
from app.models.emr_v2 import EMRRecord
from app.models.user import User
from app.models.visit import Visit
from app.schemas.emr_v2 import (
    EMRAmendRequest,
    EMRDiffOut,
    EMRHistoryOut,
    EMRRecordOut,
    EMRRecordSummary,
    EMRRestoreRequest,
    EMRRevisionOut,
    EMRRevisionSummary,
    EMRSaveRequest,
    EMRSignRequest,
)
from app.services.audit_service import log_audit_event
from app.services.emr_contract import extract_icd10_code, get_emr_text_field
from app.services.emr_doctor_history_service import (
    EMRDoctorHistoryDomainError,
    EMRDoctorHistoryService,
)
from app.services.emr_v2_service import (
    ConcurrencyError,
    EMRNotFoundException,
    EMRSignedError,
    emr_v2_service,
    get_emr_audit_change_metadata,
)
from app.services.emr_workspace_service import (
    WorkspaceError,
    prepare_workspace_document,
)
from app.services.reason_codes import ReasonCode
from app.services.section_templates_service import DoctorSectionTemplatesService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/emr", tags=["EMR v2"])

# Mobile-contract alias router (Android client): publishes ONLY the two routes
# the client actually calls (GET/POST /api/v1/emr/{visit_id}), delegating to
# the canonical handlers incl. their audit trails. Deliberately NOT a
# full-router remount: history/version/diff/patient listings would otherwise
# become newly-published read surface without their own audit coverage
# (codex round-4 P1).
alias_router = APIRouter(prefix="/emr", tags=["emr-v2-mobile-alias"])

# EMR-AUDIT-28 P0-1: "Lab"/"Laboratory" removed from ALLOWED_ROLES.
# Lab role could read ANY patient's EMR by sequential visit_id enumeration
# (ensure_emr_visit_access returned early without ownership check for
# non-doctor roles). Lab should use a dedicated /lab/emr-summary endpoint
# that returns only lab-relevant fields, not full clinical narrative.
EMR_V2_ALLOWED_ROLES = (
    "Doctor",
    "Admin",
    "cardio",
    "cardiology",
    "Cardiologist",
    "Cardio",
    "derma",
    "Dermatologist",
    "dentist",
    "Dentist",
)

EMR_V2_DOCTOR_ROLES = {
    "Doctor",
    "cardio",
    "cardiology",
    "Cardiologist",
    "Cardio",
    "derma",
    "Dermatologist",
    "dentist",
    "Dentist",
}

EMR_V2_WRITE_ROLES = (
    "Admin",
    *EMR_V2_DOCTOR_ROLES,
)


def get_client_ip(request: Request) -> str | None:
    """Extract client IP from request"""
    forwarded = request.headers.get("X-Forwarded-For")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else None


def get_current_active_doctor(db: Session, current_user: User) -> Doctor | None:
    return (
        db.query(Doctor)
        .filter(Doctor.user_id == current_user.id, Doctor.active == True)
        .first()
    )


def lock_emr_visit(db: Session, visit_id: int) -> Visit | None:
    """Read the current visit while serializing clinical writes and reassignment."""
    return (
        db.query(Visit)
        .filter(Visit.id == visit_id)
        .populate_existing()
        .with_for_update(of=Visit)
        .one_or_none()
    )


def ensure_emr_visit_access(
    db: Session, visit_id: int, current_user: User, *, for_update: bool = False
) -> None:
    """Prevent doctor-profile users from opening another doctor's visit EMR.

    EMR-AUDIT-28 P0-1: ранее non-doctor roles (Lab) bypassed ownership check
    (early return без проверки). Теперь все non-Admin роли без Doctor profile
    получают 403.
    M5.2: centralized authorization — uses StaffAuthorizationService.
    """
    from app.services.authorization.staff import staff_authorization_service

    if staff_authorization_service.has_permission(current_user, "emr:read"):
        if staff_authorization_service.has_permission(current_user, "emr:delete") or current_user.is_superuser:
            if for_update:
                lock_emr_visit(db, visit_id)
            return  # Admin/superuser — full access

    # Non-admin: must be a doctor with ownership
    doctor = get_current_active_doctor(db, current_user)
    if not doctor:
        raise HTTPException(status_code=403, detail="Access denied")

    visit = (
        lock_emr_visit(db, visit_id)
        if for_update
        else db.query(Visit).filter(Visit.id == visit_id).first()
    )
    if not visit:
        raise HTTPException(status_code=404, detail="Visit not found")
    if visit.doctor_id != doctor.id:
        raise HTTPException(status_code=403, detail="Access denied")


def filter_patient_emrs_for_access(
    db: Session,
    emrs: list,
    current_user: User,
) -> list:
    from app.services.authorization.staff import staff_authorization_service

    if staff_authorization_service.has_permission(current_user, "emr:read") and (
        staff_authorization_service.has_permission(current_user, "emr:delete") or current_user.is_superuser
    ):
        return emrs  # Admin/superuser — full access

    doctor = get_current_active_doctor(db, current_user)
    if not doctor:
        # EMR-AUDIT-28 P0-1: deny all non-Admin roles without Doctor profile
        raise HTTPException(status_code=403, detail="Access denied")

    visit_ids = [emr.visit_id for emr in emrs]
    if not visit_ids:
        return emrs

    allowed_visit_ids = {
        row[0]
        for row in db.query(Visit.id)
        .filter(Visit.id.in_(visit_ids), Visit.doctor_id == doctor.id)
        .all()
    }
    return [emr for emr in emrs if emr.visit_id in allowed_visit_ids]


def verify_workspace_write(db: Session, visit_id: int, data: dict, user: User, previous=None) -> dict:
    try:
        return prepare_workspace_document(
            db, visit_id, data, previous, user.id,
            authorize_source=lambda source_id: ensure_emr_visit_access(db, source_id, user),
        )
    except WorkspaceError as exc:
        raise HTTPException(status_code=exc.status_code, detail={"code": exc.code}) from exc


# =============================================================================
# GET Endpoints
# =============================================================================


class DoctorHistoryEntry(BaseModel):
    """Single history entry"""
    content: str
    diagnosis: str | None = None
    created_at: str


class DoctorHistoryResponse(BaseModel):
    """Doctor history response"""
    entries: list[DoctorHistoryEntry]
    total: int
    field_name: str


@router.get("/doctor-history", response_model=DoctorHistoryResponse)
async def get_doctor_history(
    doctor_id: int = Query(..., description="Doctor ID"),
    field_name: str = Query(..., description="Field name (complaints, diagnosis, etc.)"),
    specialty: str = Query("general", description="Doctor specialty"),
    search_text: str | None = Query(None, description="Search text for similarity"),
    limit: int = Query(10, ge=1, le=50, description="Max entries"),
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_ALLOWED_ROLES)),
):
    """
    Get doctor's previous EMR entries for a specific field.

    Used to provide context to AI for better suggestions.
    Doctor can only access their own history.
    """
    # Security: doctor can only access their own history
    is_admin = current_user.role == "Admin" or current_user.is_superuser
    if current_user.id != doctor_id and not is_admin:
        raise HTTPException(status_code=403, detail="Access denied")

    history_service = EMRDoctorHistoryService(db)
    try:
        entries = history_service.get_history_entries(
            doctor_id=doctor_id,
            field_name=field_name,
            specialty=specialty,
            search_text=search_text,
            limit=limit,
        )
        return DoctorHistoryResponse(
            entries=[DoctorHistoryEntry(**entry) for entry in entries],
            total=len(entries),
            field_name=field_name,
        )
    except EMRDoctorHistoryDomainError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except Exception as exc:
        logger.error("[EMR v2] Doctor history error: %s", exc)
        raise HTTPException(status_code=500, detail="Failed to fetch history") from exc


@router.get("/{visit_id}", response_model=EMRRecordOut)
async def get_emr(
    visit_id: int,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_ALLOWED_ROLES)),
):
    """
    Get current EMR for visit.

    Returns the latest version of the EMR for the specified visit.
    Creates an audit log entry for the view action.
    """
    ensure_emr_visit_access(db, visit_id, current_user)

    emr = emr_v2_service.get_by_visit(db, visit_id)
    if not emr:
        raise HTTPException(status_code=404, detail="EMR not found")

    # Log view action — existing EMRAuditLog
    emr_v2_service.log_view(
        db,
        emr=emr,
        user_id=current_user.id,
        user_role=current_user.role if hasattr(current_user, 'role') else "Doctor",
        ip_address=get_client_ip(request),
    )

    # M5.1: Also log to unified AuditLog
    log_audit_event(
        db=db,
        event_type="DOCTOR_OPEN_EMR",
        actor_user_id=current_user.id,
        actor_role=getattr(current_user, "role", "doctor"),
        subject_patient_id=getattr(emr, "patient_id", None),
        resource_type="emr",
        resource_id=str(emr.id),
        action="view",
        outcome="success",
        reason_code=ReasonCode.visit(visit_id).to_dict(),
        request=request,
    )

    return emr


def _log_revision_read(
    db: Session,
    request: Request,
    current_user: User,
    emr: EMRRecord,
    *,
    metadata: dict[str, int],
) -> None:
    log_audit_event(
        db=db,
        event_type="DOCTOR_OPEN_EMR",
        actor_user_id=current_user.id,
        actor_role=current_user.role,
        subject_patient_id=emr.patient_id,
        resource_type="emr",
        resource_id=str(emr.id),
        action="view",
        reason_code=ReasonCode.visit(emr.visit_id).to_dict(),
        request=request,
        extra_data=metadata,
    )


@router.get("/{visit_id}/history", response_model=EMRHistoryOut)
async def get_emr_history(
    visit_id: int,
    request: Request,
    limit: int = Query(50, ge=1, le=200, description="Maximum revisions to return"),
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_ALLOWED_ROLES)),
):
    """
    Get revision history for EMR.

    Returns list of all revisions in descending order (newest first).
    """
    ensure_emr_visit_access(db, visit_id, current_user)

    emr = emr_v2_service.get_by_visit(db, visit_id)
    if not emr:
        raise HTTPException(status_code=404, detail="EMR not found")

    revisions = emr_v2_service.get_history(db, emr.id, limit=limit)
    metadata = {"current_version": emr.version, "revision_count": len(revisions)}
    if revisions:
        metadata["newest_version"] = revisions[0].version
        metadata["oldest_version"] = revisions[-1].version
    history = {
        "emr_id": emr.id,
        "current_version": emr.version,
        "revisions": [
            EMRRevisionSummary(
                id=r.id,
                version=r.version,
                change_type=r.change_type,
                change_summary=r.change_summary,
                created_by=r.created_by,
                created_at=r.created_at,
            )
            for r in revisions
        ],
    }
    _log_revision_read(db, request, current_user, emr, metadata=metadata)
    return history


@router.get("/{visit_id}/version/{version}", response_model=EMRRevisionOut)
async def get_emr_version(
    visit_id: int,
    version: int,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_ALLOWED_ROLES)),
):
    """
    Get specific version of EMR.

    Returns the complete data snapshot for the specified version.
    """
    ensure_emr_visit_access(db, visit_id, current_user)

    emr = emr_v2_service.get_by_visit(db, visit_id)
    if not emr:
        raise HTTPException(status_code=404, detail="EMR not found")

    revision = emr_v2_service.get_revision(db, emr.id, version)
    if not revision:
        raise HTTPException(status_code=404, detail=f"Version {version} not found")

    snapshot = EMRRevisionOut.model_validate(revision)
    _log_revision_read(
        db,
        request,
        current_user,
        emr,
        metadata={"revision_id": snapshot.id, "version": snapshot.version},
    )
    return snapshot


@router.get("/{visit_id}/diff", response_model=EMRDiffOut)
async def compare_versions(
    visit_id: int,
    request: Request,
    v1: int = Query(..., ge=1, description="First version number"),
    v2: int = Query(..., ge=1, description="Second version number"),
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_ALLOWED_ROLES)),
):
    """
    Compare two EMR versions.

    Returns list of field changes between the two versions.
    """
    ensure_emr_visit_access(db, visit_id, current_user)

    emr = emr_v2_service.get_by_visit(db, visit_id)
    if not emr:
        raise HTTPException(status_code=404, detail="EMR not found")

    try:
        diff = emr_v2_service.get_diff(db, emr, v1, v2)
    except ValueError:
        raise HTTPException(status_code=400, detail="Internal server error")

    _log_revision_read(
        db,
        request,
        current_user,
        emr,
        metadata={"version_from": v1, "version_to": v2, "change_count": len(diff["changes"])},
    )
    return diff


@router.get("/patient/{patient_id}", response_model=list[EMRRecordSummary])
async def get_patient_emrs(
    patient_id: int,
    request: Request,
    limit: int = Query(100, ge=1, le=500, description="Maximum EMRs to return"),
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_ALLOWED_ROLES)),
):
    """
    Get all EMRs for a patient.

    Returns list of EMR summaries in descending order by creation date.
    """
    emrs = emr_v2_service.get_by_patient(db, patient_id, limit=limit)
    summaries = [
        EMRRecordSummary.model_validate(emr)
        for emr in filter_patient_emrs_for_access(db, emrs, current_user)
    ]
    if summaries:
        log_audit_event(
            db=db,
            event_type="DOCTOR_OPEN_EMR",
            actor_user_id=current_user.id,
            actor_role=current_user.role,
            subject_patient_id=patient_id,
            resource_type="emr",
            action="view",
            request=request,
            extra_data={"record_count": len(summaries)},
        )
    return summaries


# =============================================================================
# POST Endpoints
# =============================================================================


@router.post("/{visit_id}", response_model=EMRRecordOut)
async def save_emr(
    visit_id: int,
    payload: EMRSaveRequest,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_WRITE_ROLES)),
):
    """
    Save EMR with versioning.

    Creates new EMR if none exists, otherwise updates with new version.
    Uses optimistic locking via row_version to detect concurrent edits.

    **Conflict Resolution (EMRLOCK-FE-001, audit 3886 round 16):**
    - If row_version mismatch: returns 409 Conflict (fail closed) — even
      for the same user/session, because a stale write must never
      overwrite a newer committed revision.
    - Only a byte-identical duplicate retry from the same session is
      accepted as an idempotent no-op (no new revision, no version bump).
    - Finalized records (signed/amended) are rejected with 409 — use the
      reasoned amend endpoint instead.
    """
    ensure_emr_visit_access(db, visit_id, current_user, for_update=True)

    try:
        existing_emr = emr_v2_service.get_by_visit(db, visit_id)
        previous_document = existing_emr.data if existing_emr is not None else {}
        old_metadata = None
        if existing_emr is not None:
            old_metadata = {
                "version": existing_emr.version,
                "row_version": existing_emr.row_version,
                "status": existing_emr.status,
            }

        emr = emr_v2_service.save(
            db,
            visit_id=visit_id,
            data=verify_workspace_write(db, visit_id, payload.data, current_user, existing_emr),
            user_id=current_user.id,
            row_version=payload.row_version,
            client_session_id=payload.client_session_id,
            is_draft=payload.is_draft,
            expected_patient_id=payload.expected_patient_id,
        )
        log_critical_change(
            db=db,
            user_id=current_user.id,
            action="CREATE" if existing_emr is None else "UPDATE",
            table_name="emr",
            row_id=emr.id,
            old_data=old_metadata,
            new_data={
                "version": emr.version,
                "row_version": emr.row_version,
                "status": emr.status,
                **get_emr_audit_change_metadata(previous_document, emr.data),
            },
            request=request,
            description=f"Сохранен EMR ID={emr.id} для визита {visit_id}",
        )
        db.commit()
        return emr
    except ConcurrencyError as e:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "CONFLICT",
                "message": str(e),
                "current_version": e.current_version,
                "your_version": e.your_version,
                "last_edited_by": e.last_edited_by,
                "last_edited_at": e.last_edited_at.isoformat(),
            },
        )
    except EMRSignedError:
        # EMRAMEND-FE-002 (audit 3886 round 16): ordinary save on a
        # finalized (signed/amended) record is a state conflict, not a
        # server error — structured 409 so the client can route the doctor
        # to the amendment workflow instead of a generic failure.
        raise HTTPException(
            status_code=409,
            detail={
                "error": "FINALIZED_STATE",
                "message": "Cannot edit signed or amended EMR. Use amend endpoint instead.",
            },
        )
    except ValueError:
        raise HTTPException(status_code=400, detail="Internal server error")


@router.post("/{visit_id}/sign", response_model=EMRRecordOut)
async def sign_emr(
    visit_id: int,
    payload: EMRSignRequest,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_WRITE_ROLES)),
):
    """
    Sign and finalize EMR.

    Changes status to 'signed' and records signing timestamp.
    After signing, EMR can only be modified via the amend endpoint.
    """
    ensure_emr_visit_access(db, visit_id, current_user, for_update=True)

    try:
        emr = emr_v2_service.sign(
            db,
            visit_id=visit_id,
            data=verify_workspace_write(
                db, visit_id, payload.data, current_user, emr_v2_service.get_by_visit(db, visit_id)
            ),
            user_id=current_user.id,
            row_version=payload.row_version,
            client_session_id=payload.client_session_id,
        )

        # 🧠 Learn from signed EMR - create section templates
        try:
            template_service = DoctorSectionTemplatesService(db)
            # RETRO-3971-01 (post-merge review of the 3969–3996 window): the
            # canonical EMR places the code at diagnosis.icd10_code and the
            # treatment text at plan.treatment — the service-level path
            # already resolves both through the emr_contract SSOT
            # (emr_v2_service.py). The flat-only reads here learned
            # unkeyed templates for nested payloads (and keyed them under
            # a STALE flat code when both shapes coexisted), while
            # `.get('medications', {}).get('text')` raised AttributeError
            # on the canonical LIST-shaped medications and silently
            # skipped ALL section learning for that sign.
            icd10_code = extract_icd10_code(payload.data)

            # Learn from each section with content
            sections_to_learn = [
                ('anamnesis', payload.data.get('anamnesis_morbi')),
                ('examination', payload.data.get('examination')),
                ('treatment', get_emr_text_field(payload.data, 'treatment')),
                ('recommendations', payload.data.get('recommendations')),
            ]

            for section_type, text in sections_to_learn:
                if text and text.strip():
                    # EMRTMPL-API-001: the service is synchronous (repo-wide
                    # sync Session); awaiting it raised TypeError on every
                    # sign and silently skipped template learning.
                    template_service.learn_from_signed_emr(
                        doctor_id=current_user.id,
                        section_type=section_type,
                        text=text,
                        icd10_code=icd10_code,
                    )

            logger.info(f"Learned templates from EMR sign: visit_id={visit_id}, doctor_id={current_user.id}")
        except Exception as learn_error:
            # Don't fail signing if learning fails
            db.rollback()
            logger.warning("Failed to learn templates from EMR (%s)", type(learn_error).__name__)

        return emr
    except EMRNotFoundException:
        raise HTTPException(status_code=404, detail="EMR not found")
    except EMRSignedError:
        raise HTTPException(status_code=400, detail="Internal server error")
    except ConcurrencyError as e:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "CONFLICT",
                "message": str(e),
                "current_version": e.current_version,
                "your_version": e.your_version,
            },
        )


@router.post("/{visit_id}/amend", response_model=EMRRecordOut)
async def amend_emr(
    visit_id: int,
    payload: EMRAmendRequest,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_WRITE_ROLES)),
):
    """
    Amend a signed EMR.

    Creates a new version with amendment, requires a reason (min 10 chars).
    Only available for EMRs with status 'signed'.
    """
    ensure_emr_visit_access(db, visit_id, current_user, for_update=True)

    try:
        emr = emr_v2_service.amend(
            db,
            visit_id=visit_id,
            data=verify_workspace_write(
                db, visit_id, payload.data, current_user, emr_v2_service.get_by_visit(db, visit_id)
            ),
            reason=payload.reason,
            user_id=current_user.id,
            row_version=payload.row_version,
        )
        return emr
    except EMRNotFoundException:
        raise HTTPException(status_code=404, detail="EMR not found")
    except ValueError:
        raise HTTPException(status_code=400, detail="Internal server error")
    except ConcurrencyError as e:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "CONFLICT",
                "message": str(e),
                "current_version": e.current_version,
                "your_version": e.your_version,
            },
        )


@router.post("/{visit_id}/restore", response_model=EMRRecordOut)
async def restore_emr(
    visit_id: int,
    payload: EMRRestoreRequest,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_WRITE_ROLES)),
):
    """
    Restore EMR to a specific version.

    Creates a new version with data from the target version.
    The restore is recorded in the revision history.

    EMRRESTORE-FE-001/002 (audit 3886 round 16): restore is rejected for
    finalized (signed/amended) records, requires an explicit reason and
    honors optimistic locking via the caller's current row_version.
    """
    ensure_emr_visit_access(db, visit_id, current_user, for_update=True)

    try:
        emr = emr_v2_service.restore(
            db,
            visit_id=visit_id,
            target_version=payload.target_version,
            user_id=current_user.id,
            row_version=payload.row_version,
            reason=payload.reason,
        )
        return emr
    except EMRNotFoundException:
        raise HTTPException(status_code=404, detail="EMR not found")
    except EMRSignedError:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "FINALIZED_STATE",
                "message": "Cannot restore a signed or amended EMR",
            },
        )
    except ValueError:
        raise HTTPException(status_code=400, detail="Internal server error")
    except ConcurrencyError as e:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "CONFLICT",
                "message": str(e),
                "current_version": e.current_version,
                "your_version": e.your_version,
            },
        )




# ─────────────── MOBILE CONTRACT ALIASES (Android client) ───────────────


@alias_router.get("/{visit_id}", response_model=EMRRecordOut)
async def get_emr_mobile_alias(
    visit_id: int,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_ALLOWED_ROLES)),
):
    """Mobile contract (Android client): GET /api/v1/emr/{visit_id}.

    Delegates to the canonical /v2/emr/{visit_id} handler (incl. its
    audit trail) — response identical byte-for-byte.
    """
    return await get_emr(
        visit_id=visit_id, request=request, db=db, current_user=current_user
    )


@alias_router.post("/{visit_id}", response_model=EMRRecordOut)
async def save_emr_mobile_alias(
    visit_id: int,
    payload: EMRSaveRequest,
    request: Request,
    db: Session = Depends(deps.get_db),
    current_user: User = Depends(deps.require_active_roles(*EMR_V2_WRITE_ROLES)),
):
    """Mobile contract (Android client): POST /api/v1/emr/{visit_id}.

    Delegates to the canonical /v2/emr/{visit_id} handler (incl. its
    audit trail and row_version optimistic locking).
    """
    return await save_emr(
        visit_id=visit_id,
        payload=payload,
        request=request,
        db=db,
        current_user=current_user,
    )

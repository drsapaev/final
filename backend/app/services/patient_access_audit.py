"""
Patient Access Audit Service — M4-P0-1 (Epic M4 — Backend Security & Compliance).

Wrapper function `log_patient_access()` for logging PHI access from
patient-facing endpoints. Called from every telegram mini-app endpoint
that accesses patient PHI.

Design decisions:
- Best effort by default. A caller requiring a complete batch must withhold
  its response if the audit transaction fails.
- Context-rich: captures subject_patient_id, actor info, resource details,
  request metadata (IP, user-agent), and optional correlation_id.
- A requested patient ID identifies the subject only. A verified patient
  accessing a different subject is not evidence of guardianship.
- Immutable: append-only. No UPDATE/DELETE methods exposed.

Usage:
    from app.services.patient_access_audit import log_patient_access

    log_patient_access(
        db=db,
        scope=scope,  # TelegramMiniAppSessionScope
        resource_type="lab_report",
        resource_id=str(report_id),
        action="download",
        outcome="success",
        request=request,  # FastAPI Request (for IP + user-agent)
    )
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from app.core.rate_limiter import get_client_ip as _trusted_get_client_ip
from app.models.patient_access_audit import PatientAccessAuditLog

if TYPE_CHECKING:
    from fastapi import Request
    from sqlalchemy.orm import Session

    from app.models.user import User
    from app.services.telegram_mini_app_init_data import TelegramMiniAppSessionScope

logger = logging.getLogger(__name__)


def _get_client_ip(request: Request | None) -> str | None:
    """Extract the client IP for an audit row.

    Delegates to ``app.core.rate_limiter.get_client_ip`` — the repo's single
    source of truth for trusted-proxy-aware IP resolution. X-Forwarded-For
    is honored ONLY when the direct TCP peer is a trusted proxy, so a staff
    caller cannot falsify the source IP recorded in the PHI-read trail by
    sending the header directly (Codex round-4 P2)."""
    if request is None:
        return None
    try:
        return _trusted_get_client_ip(request)
    except Exception:
        return None


def _get_user_agent(request: Request | None) -> str | None:
    """Extract User-Agent from FastAPI Request."""
    if request is None:
        return None
    try:
        return request.headers.get("user-agent")
    except Exception:
        return None


def _build_patient_access_entry(
    db: Session,
    *,
    scope: TelegramMiniAppSessionScope | None = None,
    actor_user: User | None = None,
    subject_patient_id: int | None = None,
    resource_type: str,
    resource_id: str | None = None,
    action: str,
    outcome: str = "success",
    request: Request | None = None,
    extra_data: dict[str, Any] | None = None,
    correlation_id: str | None = None,
    session_id: str | None = None,
) -> PatientAccessAuditLog | None:
    """Derive the audit row for one PHI read WITHOUT touching the session.

    Codex round-7 P2: batching needs the row construction separated from the
    per-row commit so a list query can persist every per-subject entry in ONE
    transaction. Returns None when there is no subject to audit.
    """
    # Derive subject_patient_id from scope if not explicitly provided
    if subject_patient_id is None and scope is not None:
        subject_patient_id = scope.patient_id

    if subject_patient_id is None:
        logger.warning(
            "log_patient_access called without subject_patient_id "
            "(resource_type=%s, action=%s) — skipping audit log",
            resource_type,
            action,
        )
        return None

    # Determine actor fields from scope
    actor_patient_id: int | None = None
    actor_staff_user_id: int | None = None
    actor_telegram_user_id: int | None = None

    if scope is not None:
        if scope.scope_type == "patient":
            actor_patient_id = scope.patient_id
            actor_telegram_user_id = scope.telegram_user_id
        elif scope.scope_type == "staff":
            actor_staff_user_id = scope.staff_user_id
            actor_telegram_user_id = scope.telegram_user_id
    elif actor_user is not None:
        # JWT endpoints serve both staff users and Patient self-access.
        # Preserve the actor axis used by Mini App scopes instead of
        # misclassifying every JWT principal as staff.
        if str(getattr(actor_user, "role", "")).strip().casefold() == "patient":
            actor_patient_id = getattr(getattr(actor_user, "patient", None), "id", None)
        else:
            actor_staff_user_id = getattr(actor_user, "id", None)

    if type(actor_patient_id) is not int or actor_patient_id <= 0:
        actor_patient_id = None
    if type(actor_staff_user_id) is not int or actor_staff_user_id <= 0:
        actor_staff_user_id = None

    if actor_patient_id is not None:
        actor_type = "self" if actor_patient_id == subject_patient_id else "patient"
    elif actor_staff_user_id is not None:
        actor_type = "staff"
    else:
        actor_type = "unknown"

    # Bound request metadata to the audit columns' lengths BEFORE the
    # insert. The helper is deliberately non-blocking: if an oversized
    # User-Agent / X-Forwarded-For made the insert fail, the rollback
    # below would silently DROP the read trail — an authenticated staff
    # user could then enumerate patient PHI without any audit row
    # (AGENTS.md threat model requires an audit log on every patient
    # read). Truncation keeps the trail writable for any header size.
    request_ip = _get_client_ip(request)
    if request_ip and len(request_ip) > 45:
        request_ip = request_ip[:45]
    request_ua = _get_user_agent(request)
    if request_ua and len(request_ua) > 512:
        request_ua = request_ua[:512]

    return PatientAccessAuditLog(
        subject_patient_id=subject_patient_id,
        actor_patient_id=actor_patient_id,
        actor_staff_user_id=actor_staff_user_id,
        actor_type=actor_type,
        actor_telegram_user_id=actor_telegram_user_id,
        resource_type=resource_type,
        resource_id=resource_id,
        action=action,
        outcome=outcome,
        ip_address=request_ip,
        user_agent=request_ua,
        session_id=session_id,
        correlation_id=correlation_id,
        extra_data=extra_data,
    )


def log_patient_access(
    db: Session,
    *,
    scope: TelegramMiniAppSessionScope | None = None,
    actor_user: User | None = None,
    subject_patient_id: int | None = None,
    resource_type: str,
    resource_id: str | None = None,
    action: str,
    outcome: str = "success",
    request: Request | None = None,
    extra_data: dict[str, Any] | None = None,
    correlation_id: str | None = None,
    session_id: str | None = None,
) -> None:
    """Log a PHI access event to patient_access_audit_logs (one commit)."""
    try:
        entry = _build_patient_access_entry(
            db,
            scope=scope,
            actor_user=actor_user,
            subject_patient_id=subject_patient_id,
            resource_type=resource_type,
            resource_id=resource_id,
            action=action,
            outcome=outcome,
            request=request,
            extra_data=extra_data,
            correlation_id=correlation_id,
            session_id=session_id,
        )
        if entry is None:
            return

        db.add(entry)
        db.commit()

    except Exception as exc:
        # Non-blocking: audit-log failure must NOT break the request.
        # Rollback to avoid polluting the session, then log warning.
        # Note: do NOT log subject_patient_id or other PHI here —
        # CodeQL flags this as clear-text logging of sensitive information.
        try:
            db.rollback()
        except Exception:
            pass
        logger.warning(
            "Failed to write patient access audit log "
            "(resource_type=%s, action=%s, error_type=%s)",
            resource_type,
            action,
            type(exc).__name__,
        )


class PatientAccessAuditError(Exception):
    """The required read trail could not be committed in full."""


def stage_registrar_cart_access(
    db: Session,
    *,
    actor_user: User,
    patient_id: int,
    invoice_id: int,
    request: Request | None,
    replay: bool = False,
) -> None:
    """Require a staff read trail. The caller must commit before disclosure."""
    try:
        entry = _build_patient_access_entry(
            db,
            actor_user=actor_user,
            subject_patient_id=patient_id,
            resource_type="registrar_cart",
            resource_id=str(invoice_id),
            action="view",
            request=request,
            extra_data={"replay": True} if replay else None,
        )
        if entry is None or entry.actor_staff_user_id is None:
            raise PatientAccessAuditError()
        db.add(entry)
        # Flush only this entry. The cart and its deferred constraints still
        # belong to the caller's transaction, including the final expiry check.
        db.flush([entry])
    except Exception as exc:
        logger.warning("Required cart access audit failed (%s)", type(exc).__name__)
        raise PatientAccessAuditError() from None


def log_patient_access_many(
    db: Session,
    *,
    actor_user: User | None = None,
    subject_patient_ids: list[int] | None = None,
    resource_entries: list[tuple[int, str | None]] | None = None,
    resource_type: str,
    action: str,
    request: Request | None = None,
    required: bool = False,
) -> None:
    """Batch PHI read-trail: one transaction for EVERY subject in the list.

    With required=True a missing entry or failed commit aborts the entire
    batch and raises PatientAccessAuditError without driver details.

    Codex round-7 P2: ``log_patient_access`` commits per call, so a permitted
    ``perPage: 1000`` admin query executed up to 1000 sequential transactions
    (and production SessionLocal expires on commit, forcing row reloads).
    GraphQL list resolvers use this variant to persist one audit entry per
    read subject in a single commit — still an entry per subject, still
    non-blocking on failure.
    """
    try:
        # A resource list represents individual records read, so duplicate
        # patient IDs must remain distinct when their resource IDs differ.
        # The legacy subject-only form still dedupes to one entry per patient.
        entries = (
            resource_entries
            if resource_entries is not None
            else [(pid, None) for pid in dict.fromkeys(subject_patient_ids or [])]
        )
        added = 0
        for pid, resource_id in entries:
            entry = _build_patient_access_entry(
                db,
                actor_user=actor_user,
                subject_patient_id=pid,
                resource_type=resource_type,
                resource_id=resource_id,
                action=action,
                request=request,
            )
            if entry is None:
                if required:
                    raise PatientAccessAuditError()
                continue
            db.add(entry)
            added += 1
        if added:
            db.commit()
    except Exception as exc:
        try:
            db.rollback()
        except Exception:
            pass
        logger.warning(
            "Failed to write batched patient access audit logs "
            "(resource_type=%s, action=%s, subjects=%s, error_type=%s)",
            resource_type,
            action,
            len(resource_entries or subject_patient_ids or []),
            type(exc).__name__,
        )
        if required:
            raise PatientAccessAuditError() from None

"""One completion decision for doctor queues, appointments and visit transitions."""

from __future__ import annotations

import hashlib
from collections.abc import Iterable
from datetime import UTC, datetime
from typing import Literal

from fastapi import HTTPException
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.specialties import (
    CARDIOLOGY_FAMILY_SPELLINGS,
    DERMATOLOGY_FAMILY_SPELLINGS,
    canonical_specialty,
)
from app.models.audit import AuditLog
from app.models.clinic import ClinicSettings
from app.models.visit import Visit

CompletionPolicy = Literal["optional", "saved", "signed"]
EMR_REQUIRED_DETAIL = "Для завершения приёма сохраните ЭМК со статусом не «черновик»"
EMR_SIGNATURE_DETAIL = "Для завершения приёма подпишите ЭМК"
_KEY_PREFIX = "emr_completion_v1:"


def _canonical(specialty: str | None) -> str:
    code = (canonical_specialty(specialty) or "").lower()
    if code in CARDIOLOGY_FAMILY_SPELLINGS or code in {"кардиология", "кардиолог"}:
        return "cardiology"
    if code in DERMATOLOGY_FAMILY_SPELLINGS or code in {"дерматология", "дерматолог"}:
        return "dermatology"
    return code


def requires_saved_emr(specialty: str | None) -> bool:
    """Compatibility rule for records predating the first explicit decision."""
    return _canonical(specialty) in {"cardiology", "dermatology"}


def is_completion_setting(key: str) -> bool:
    return key.strip().lower().startswith(_KEY_PREFIX)


def _key(code: str) -> str:
    # ClinicSettings.key and the unprefixed specialty code can both be 100 chars.
    return _KEY_PREFIX + hashlib.sha256(code.encode()).hexdigest()


class PolicyChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    effective_at: AwareDatetime
    policy: CompletionPolicy


class PolicyHistory(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str
    changes: list[PolicyChange] = Field(default_factory=list)

    @property
    def version(self) -> int:
        return len(self.changes)

    def at(
        self, created_at: datetime | None = None, *, legacy_requires_emr: bool = False
    ) -> CompletionPolicy:
        # Creation is immutable on both Visit and Appointment. Neither model
        # has a reliable start timestamp. A policy edit only affects new visits.
        if created_at is not None and created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=UTC)  # SQLite
        for change in reversed(self.changes):
            if created_at is None or change.effective_at <= created_at:
                return change.policy
        return (
            "saved"
            if legacy_requires_emr or requires_saved_emr(self.code)
            else "optional"
        )


def _decode(row: ClinicSettings, code: str) -> PolicyHistory:
    try:
        history = PolicyHistory.model_validate(row.value)
        if (
            history.code != code
            or not history.changes
            or any(
                later.effective_at <= earlier.effective_at
                for earlier, later in zip(
                    history.changes, history.changes[1:], strict=False
                )
            )
        ):
            raise ValueError
        return history
    except (ValidationError, ValueError) as exc:
        raise HTTPException(503, "Правила завершения приёма требуют проверки") from exc


def read_policies(db: Session, codes: Iterable[str]) -> dict[str, PolicyHistory]:
    lookup = {code: _canonical(code) for code in codes}
    histories = {code: PolicyHistory(code=code) for code in lookup.values()}
    keys = {_key(code): code for code in histories if code}
    if keys:
        for row in db.scalars(
            select(ClinicSettings)
            .where(ClinicSettings.key.in_(keys))
            .execution_options(populate_existing=True)
        ):
            code = keys[row.key]
            histories[code] = _decode(row, code)
    return {name: histories[code] for name, code in lookup.items()}


def read_policy(db: Session, specialty: str | None) -> PolicyHistory:
    return read_policies(db, [specialty or ""])[specialty or ""]


def stage_policy(
    db: Session,
    *,
    code: str,
    policy: CompletionPolicy,
    actor_id: int,
    expected_version: int | None,
    creating: bool = False,
) -> None:
    """The catalog writer locks its specialty first and commits all three rows."""
    canonical = _canonical(code)
    if canonical != code:
        raise HTTPException(409, f"Измените правило основной специальности {canonical}")
    key = _key(code)
    row = db.scalar(
        select(ClinicSettings)
        .where(ClinicSettings.key == key)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    history = _decode(row, code) if row else PolicyHistory(code=code)
    if not creating and expected_version != history.version:
        raise HTTPException(409, "Правило завершения изменилось. Обновите каталог.")
    old = history.at()
    if row and old == policy and not creating:
        return
    now = datetime.now(UTC)
    if history.changes and history.changes[-1].effective_at >= now:
        raise HTTPException(409, "Проверьте время изменения правила завершения")
    history.changes.append(PolicyChange(effective_at=now, policy=policy))
    if row is None:
        row = ClinicSettings(key=key, category="emr_completion")
        db.add(row)
    row.value = history.model_dump(mode="json")
    row.updated_by = actor_id
    db.flush()
    db.add(
        AuditLog(
            action="emr_completion_policy_updated",
            event_type="EMR_COMPLETION_POLICY_UPDATED",
            entity_type="clinic_settings",
            entity_id=row.id,
            actor_user_id=actor_id,
            actor_role="Admin",
            actor_type="staff",
            outcome="success",
            payload={
                "code": code,
                "before": old,
                "after": policy,
                "version": history.version,
            },
        )
    )


def emr_evidence(
    db: Session, candidates: Iterable[tuple[int | None, int | None]]
) -> dict[tuple[int, int], CompletionPolicy]:
    """Fetch once per queue, never match the patient or visit independently."""
    pairs = {(v, p) for v, p in candidates if v is not None and p is not None}
    if not pairs:
        return {}
    from app.models.emr_v2 import EMRRecord

    rows = db.execute(
        select(
            EMRRecord.visit_id,
            EMRRecord.patient_id,
            EMRRecord.status,
            EMRRecord.signed_by,
            EMRRecord.signed_at,
        ).where(
            EMRRecord.visit_id.in_({v for v, _ in pairs}),
            EMRRecord.is_active.is_(True),
            EMRRecord.status != "draft",
        )
    )
    evidence: dict[tuple[int, int], CompletionPolicy] = {}
    for row in rows:
        pair = (row.visit_id, row.patient_id)
        if pair not in pairs:
            continue
        if (
            row.status in {"signed", "amended", "locked"}
            and row.signed_by is not None
            and row.signed_at is not None
        ):
            evidence[pair] = "signed"
        else:
            evidence.setdefault(pair, "saved")
    return evidence


def meets_policy(policy: CompletionPolicy, evidence: CompletionPolicy | None) -> bool:
    return (
        policy == "optional"
        or evidence == "signed"
        or (policy == "saved" and evidence == "saved")
    )


def require_evidence(
    db: Session, policy: CompletionPolicy, visit_id: int | None, patient_id: int | None
) -> None:
    if policy == "optional":
        return
    pair = (visit_id, patient_id)
    if not meets_policy(policy, emr_evidence(db, [pair]).get(pair)):
        raise HTTPException(
            409, EMR_SIGNATURE_DETAIL if policy == "signed" else EMR_REQUIRED_DETAIL
        )


def require_saved_emr_for_visit(
    db: Session, visit: Visit, *, specialty_override: str | None = None
) -> None:
    """Canonical lifecycle and direct-completion guard, independent of callers."""
    doctor = getattr(visit, "doctor", None)
    specialty = specialty_override or getattr(doctor, "specialty", None)
    if not specialty:
        # Resource-only departments do not inherit a doctor's new policy.
        if requires_saved_emr(getattr(visit, "department", None)):
            require_evidence(db, "saved", visit.id, visit.patient_id)
        return
    policy = read_policy(db, specialty).at(visit.created_at)
    require_evidence(db, policy, visit.id, visit.patient_id)

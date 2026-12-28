"""Read live queue/catalog facts. Saving a draft never provisions a clinic."""

from collections import defaultdict

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.roles import is_doctor_role_spelling
from app.core.specialties import expand_queue_tags
from app.crud.clinic import clinic_today, get_queue_settings
from app.db.trusted_schema import TrustedSchemaUnavailable, pin_application_schema
from app.models.audit import AuditLog
from app.models.clinic import ClinicSettings, Doctor, Schedule
from app.models.nurse_workplace import NurseWorkplaceAssignment
from app.models.service import Service
from app.models.user import User
from app.models.user_profile import UserProfile
from app.schemas.clinic_wizard import (
    Check,
    ClinicInfo,
    NameCandidate,
    Readiness,
    StoredProgress,
    WizardPreview,
    WizardSave,
    WizardState,
)
from app.services import diagnostic_lab
from app.services.diagnostic_study import IMAGING_TAGS, signers
from app.services.queue_admin_directions_read_service import (
    build_admin_queue_directions,
)
from app.services.registrar_doctor_eligibility import (
    accepted_specialty_variants_for_department_key,
    doctor_booking_unavailable_reason,
    is_named_eligible_real_doctor,
    resource_routed_tags_for_day,
)
from app.services.registrar_tabs import RegistrarTabsService

_KEY = "clinic_wizard_progress"


def _progress(row, existing: bool) -> StoredProgress:
    if row is None:
        return StoredProgress(
            version=0, mode="existing" if existing else "new", step=1, selected=[]
        )
    try:
        return StoredProgress.model_validate(row.value)
    except ValidationError as exc:
        raise HTTPException(409, "invalid_wizard_progress") from exc


def _service_codes(services):
    return sorted(str(s.service_code or s.code or f"#{s.id}") for s in services)


def _facts(db: Session):
    directions = build_admin_queue_directions(db).directions
    # Use the registrar's resolved view, not the administrator's catalog of
    # possible tabs. Doctor tabs are identified by Doctor.id and have no tags.
    desk = RegistrarTabsService(db).read()
    profile_tabs = {t.target_id for t in desk.tabs if t.target_kind == "profile"}
    doctor_tabs = {t.target_id for t in desk.tabs if t.target_kind == "doctor"}
    doctors = {}
    missing_names = 0
    for doctor, user in db.query(Doctor, User).join(User, Doctor.user_id == User.id):
        if is_named_eligible_real_doctor(doctor, user):
            doctors[doctor.id] = doctor.specialty.strip().lower()
        elif doctor.active and user.is_active and not (user.full_name or "").strip():
            missing_names += 1
    scheduled = {
        ident
        for (ident,) in db.query(Schedule.doctor_id).filter(
            Schedule.active.is_(True),
            Schedule.start_time < Schedule.end_time,
            Schedule.weekday.between(0, 6),
        )
    }
    room_doctors = signers(db)
    nurses = defaultdict(set)
    for assignment in (
        db.query(NurseWorkplaceAssignment)
        .join(User, User.id == NurseWorkplaceAssignment.user_id)
        .filter(
            NurseWorkplaceAssignment.is_active.is_(True),
            User.is_active.is_(True),
            User.role == "Nurse",
        )
    ):
        nurses[assignment.queue_resource_id].add(assignment.user_id)
    lab_problems = None
    lab_codes: set[str] = set()
    resource_tags = resource_routed_tags_for_day(db, clinic_today(db))
    catalog = db.query(Service).filter(Service.active.is_(True)).all()
    profiles = []
    # Overlapping profiles can expose the same service. Preview totals count it once.
    ids = {}
    for direction in directions:
        profile = direction.profile
        tags = set(expand_queue_tags(profile.queue_tags or [profile.key]))
        active = direction.effective_availability == "available" and profile.is_active
        services = [s for s in catalog if s.queue_tag in tags]
        rooms = defaultdict(set)
        clinicians = defaultdict(set)
        for target in direction.booking_targets:
            if not target.is_active or not target.eligible_for_new_booking:
                continue
            if target.owner_type == "resource":
                rooms[target.queue_tag].add(target.owner_id)
            elif target.owner_id in doctors:
                clinicians[target.queue_tag].add(target.owner_id)
        staff = set().union(*clinicians.values())
        resources = set().union(*rooms.values())
        assigned = set().union(*(nurses[room] for room in resources))
        kind = "unresolved"
        if resources or tags & resource_tags:
            kind = "resource"
        elif staff or any(
            s.requires_doctor or s.is_consultation or s.doctor_id for s in services
        ):
            kind = "doctor"
        issues = []
        if not active:
            issues.append("inactive")
        if (staff and resources) or any(len(r) > 1 for r in rooms.values()):
            issues.append("ambiguous")
            kind = "unresolved"
        elif kind == "doctor":
            if not staff:
                issues.append("no_doctor")
            elif staff - scheduled:
                issues.append("no_schedule")
        elif not resources:
            issues.append("no_resource")
        # A group tab with overlapping tags is not a separate direction.
        # Personal tabs can stand in for a physician profile only when every
        # eligible owner is covered. Imaging signers never own the room tab.
        covered = kind == "doctor" and bool(staff) and staff <= doctor_tabs
        if active and profile.id not in profile_tabs and not covered:
            issues.append("registrar_tab_missing")
        if not services:
            issues.append("no_services")
        bookable = set()
        for service in services:
            if (
                not active
                or kind == "unresolved"
                or service.price is None
                or service.price < 0
            ):
                continue
            if doctor_booking_unavailable_reason(service, resource_tags):
                continue
            if kind == "resource":
                if rooms.get(service.queue_tag):
                    bookable.add(service.id)
                continue
            variants = accepted_specialty_variants_for_department_key(
                service.department_key
            )
            if any(
                (not service.doctor_id or service.doctor_id == ident)
                and (variants is None or doctors[ident] in variants)
                for ident in clinicians.get(service.queue_tag, ())
            ):
                bookable.add(service.id)

        service_issues = {}
        if len(bookable) != len(services):
            service_issues["unbookable"] = _service_codes(
                s for s in services if s.id not in bookable
            )
            issues.append("unbookable")
        ids[profile.key] = ({s.id for s in services}, bookable)
        registration = bool(services and len(bookable) == len(services))
        result = None
        if lab_tags := tags & diagnostic_lab.LAB_TAGS:
            # Keep the two reasons separate even when no one can release a report.
            if lab_problems is None:
                lab_problems = diagnostic_lab.release_team_issues(db)
                lab_codes = diagnostic_lab.published_codes(db)
            room_ready = (
                kind == "resource"
                and any(rooms.get(tag) for tag in lab_tags)
                and all(len(rooms.get(s.queue_tag, ())) == 1 for s in services)
            )
            if lab_problems or not room_ready:
                issues.extend(["lab_config", *lab_problems])
                if not room_ready:
                    issues.append("lab_room")
            missing_bindings = _service_codes(
                s for s in services if not diagnostic_lab.has_binding(s, lab_codes)
            )
            if not services or missing_bindings:
                issues.append("lab_template")
                service_issues["lab_template"] = missing_bindings
            result = registration and not {"lab_config", "lab_template"}.intersection(
                issues
            )
        elif tags & IMAGING_TAGS:
            staff.update(set().union(*(room_doctors[r] for r in resources)))
            result = bool(resources) and all(room_doctors[r] for r in resources)
            if not result:
                issues.append("diagnostic_signer")
        elif resources and any(not nurses[room] for room in resources):
            issues.append("no_nurse")
        profiles.append(
            Readiness(
                key=profile.key,
                title=profile.title_ru or profile.title,
                kind=kind,
                active=active,
                doctors=len(staff),
                resources=len(resources),
                nurses=len(assigned),
                services=len(services),
                bookable=len(bookable),
                registration_ready=registration,
                service_ready=registration
                and result is not False
                and not {"no_nurse", "no_schedule"}.intersection(issues),
                result_ready=result,
                qr_ready=direction.public_availability
                and direction.permanent_address_exists,
                issues=issues,
                service_issues=service_issues,
            )
        )
    return profiles, ids, missing_names, desk.mode


def _selected(keys, profiles):
    by_key = {profile.key: profile for profile in profiles}
    if set(keys) - by_key.keys():
        raise HTTPException(422, "unknown_wizard_profile")
    return [by_key[key] for key in keys]


def _registrar_connection_ready(db: Session) -> bool:
    """Probe the same schema and role prerequisites as idempotent cart writes.

    Never create a ticket or modify the connection used by the caller.
    PostgreSQL SET LOCAL is confined to a rolled-back savepoint.
    """
    dialect = db.get_bind().dialect
    if dialect.name != "postgresql":
        return False
    schema, owner = settings.TRUSTED_DB_SCHEMA, settings.TRUSTED_DB_SCHEMA_OWNER
    if (
        not schema
        or not owner
        or schema != dialect.default_schema_name
        or settings.DOCTOR_PRICE_DB_SCHEMA not in (None, schema)
        or settings.INVITATION_DB_SCHEMA not in (None, schema)
        or settings.DOCTOR_PRICE_DB_SCHEMA_OWNER not in (None, owner)
        or settings.INVITATION_DB_SCHEMA_OWNER not in (None, owner)
    ):
        return False
    try:
        savepoint = db.begin_nested()
        try:
            pin_application_schema(
                db,
                schema=schema,
                expected_owner=owner,
                expected_runtime_role=settings.TRUSTED_DB_RUNTIME_ROLE,
                trusted_owner_members=settings.TRUSTED_DB_OWNER_MEMBERS,
                expected_auth_owner=settings.TRUSTED_AUTH_TABLE_OWNER,
                trusted_auth_owner_members=settings.TRUSTED_AUTH_OWNER_MEMBERS,
                trusted_auth_read_roles=settings.TRUSTED_AUTH_READ_ROLES,
                trusted_auth_write_roles=settings.TRUSTED_AUTH_WRITE_ROLES,
                expected_users_owner=settings.TRUSTED_AUTH_USERS_OWNER,
                trusted_users_owner_members=settings.TRUSTED_AUTH_USERS_OWNER_MEMBERS,
                trusted_users_write_roles=settings.TRUSTED_AUTH_USERS_WRITE_ROLES,
            )
        finally:
            savepoint.rollback()
    except (TrustedSchemaUnavailable, SQLAlchemyError):
        return False
    return True


def preview(db: Session, keys: list[str]) -> WizardPreview:
    profiles, ids, _, _ = _facts(db)
    chosen = _selected(keys, profiles)
    return WizardPreview(
        profiles=chosen,
        ready=bool(chosen)
        and _registrar_connection_ready(db)
        and all(
            p.service_ready
            and p.result_ready is not False
            and "registrar_tab_missing" not in p.issues
            for p in chosen
        ),
        service_count=len(set().union(*(ids[key][0] for key in keys))),
        bookable_count=len(set().union(*(ids[key][1] for key in keys))),
    )


def read(db: Session) -> WizardState:
    profiles, _, missing, tabs_mode = _facts(db)
    settings = {
        s.key: s
        for s in db.query(ClinicSettings).filter(
            ClinicSettings.key.in_((_KEY, "clinic_name", "currency", "clinic_currency"))
        )
    }

    def value(key):
        return settings[key].value if key in settings else None

    progress = _progress(settings.get(_KEY), bool(profiles or value("clinic_name")))
    selected = set(progress.selected)
    hidden = sum(
        p.key in selected and "registrar_tab_missing" in p.issues for p in profiles
    )

    def check(code, count, severity="blocked"):
        return Check(code=code, count=count, status=severity if count else "ok")

    candidates = (
        db.query(Doctor, User, UserProfile)
        .join(User, Doctor.user_id == User.id)
        .join(UserProfile, UserProfile.user_id == User.id)
        .filter(
            Doctor.active.is_(True),
            Doctor.show_on_website.is_(False),
            User.is_active.is_(True),
            UserProfile.full_name.isnot(None),
        )
        .order_by(Doctor.id)
    )
    return WizardState(
        names=[
            NameCandidate(
                doctor_id=d.id,
                user_id=u.id,
                username=u.username,
                name=p.full_name,
                specialty=d.specialty,
            )
            for d, u, p in candidates
            if not (u.full_name or "").strip()
            and (p.full_name or "").strip()
            and is_doctor_role_spelling(u.role)
        ],
        **progress.model_dump(),
        profiles=profiles,
        tabs_mode=tabs_mode,
        clinic=ClinicInfo(
            name=value("clinic_name") or "",
            timezone=get_queue_settings(db)["timezone"],
            currency=value("clinic_currency") or value("currency") or "UZS",
        ),
        checks=[
            check("registrar_connection", int(not _registrar_connection_ready(db))),
            check("missing_names", missing),
            check(
                "lab_configuration",
                sum(
                    bool({"lab_config", "lab_template"}.intersection(p.issues))
                    for p in profiles
                ),
            ),
            check("nurse_assignments", sum("no_nurse" in p.issues for p in profiles)),
            check("registrar_tabs", hidden, "warning"),
        ],
    )


def save(db: Session, data: WizardSave, actor: User) -> WizardState:
    try:
        row = (
            db.query(ClinicSettings)
            .filter_by(key=_KEY)
            .populate_existing()
            .with_for_update()
            .first()
        )
        current = _progress(row, False)
        if current.version != data.expected_version:
            raise HTTPException(409, "wizard_version_conflict")
        _selected(
            data.selected,
            [d.profile for d in build_admin_queue_directions(db).directions],
        )
        if row is None:
            row = ClinicSettings(key=_KEY, category="setup")
            db.add(row)
        row.value = dict(
            data.model_dump(exclude={"expected_version"}), version=current.version + 1
        )
        row.updated_by = actor.id
        db.flush()
        db.add(
            AuditLog(
                action="clinic_wizard_saved",
                event_type="CLINIC_WIZARD_SAVED",
                entity_type="clinic_settings",
                entity_id=row.id,
                actor_user_id=actor.id,
                actor_type="staff",
                actor_role=actor.role,
                outcome="success",
                payload={
                    "version": current.version + 1,
                    "step": data.step,
                    "mode": data.mode,
                },
            )
        )
        db.flush()
        output = read(db)
        db.commit()
        return output
    except IntegrityError as exc:
        db.rollback()
        if (
            db.query(ClinicSettings).filter_by(key=_KEY).first()
            and data.expected_version == 0
        ):
            raise HTTPException(409, "wizard_version_conflict") from exc
        raise
    except Exception:
        db.rollback()
        raise

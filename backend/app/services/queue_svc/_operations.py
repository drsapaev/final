"""Operations mixin for QueueBusinessService.

Split from queue_service.py.
"""

from __future__ import annotations

from typing import Any, NoReturn

from sqlalchemy import select  # RQ-14.a: row-lock
from sqlalchemy.exc import IntegrityError

from app.core.specialties import expand_queue_tags
from app.crud import queue_resource_routing
from app.crud.daily_queue_creation_policy import (
    ONLINE_ISSUANCES_V1_POLICY_VERSION,
    daily_queue_creation_snapshot,
    evaluate_online_admission_window,
    online_admission_window,
)
from app.crud.queue_resource_routing import (
    lock_daily_queue_creation,  # Lock-parity follow-up to the #3511 review
    lock_queue_tag_claim_scope,  # Round-6 (P1-2): canonical batch pre-lock
)
from app.models.online_queue import DailyQueue, QueueResource

# RQ-16.d (E-055 §11): the provision retry loop generates FRESH opaque
# codes; imported by NAME at module level so tests can monkeypatch the
# generator on this module (the global UNIQUE constraint arbitrates).
from app.models.queue_direction_public_address import generate_public_code
from app.models.queue_entry_transfer import QueueEntryTransfer
from app.services import morning_qr
from app.services.queue_claim_service import (
    QueueClaimConflictError,
    lock_and_resolve_active_tag_claim,
)
from app.services.queue_svc._base import *  # noqa: F401, F403
from app.services.queue_svc._base import QueueBusinessServiceMixinBase, _now
from app.services.queue_svc._core import (
    qr_doctor_owner_eligibility_filters,
    queue_settings_command,
)
from app.services.queue_svc._ticket_visibility import (
    QueueNumberVisibilityError,
    ticket_visibility,
)
from app.services.user_mgmt._base import (
    INCOMPLETE_DOCTOR_SPECIALTY,
    is_doctor_profile_incomplete,
)


def _unbookable_doctor_ids(
    db: Session,
    doctors: list[Doctor],
    day,
    queue_tag: str | None = None,
    settings: dict[str, Any] | None = None,
    morning: bool = False,
) -> set[int]:
    """Doctors of ``doctors`` whose online queue for ``day`` can NOT accept
    a new entry (mirror of check_queue_time_window + check_queue_limits):

    - past days: never bookable;
    - same-day joins outside the queue's effective online window: not bookable;
    - the per-(day, doctor, tag) queue already OPENED reception
      (``opened_at`` set, same-day only): not bookable;
    - a v1 queue reached its persisted successful-online-issuance cap, or a
      legacy queue reached its active waiting+called-entry cap: not bookable.

    Doctors WITHOUT a matching queue row are bookable — the join creates
    their queue with ``opened_at = NULL`` and zero entries (exactly what
    ``get_or_create_daily_queue`` would do).
    """
    if not doctors:
        return set()

    doctor_ids = [d.id for d in doctors]
    queue_settings = settings or get_queue_settings(db) or {}
    timezone = ZoneInfo(queue_settings.get("timezone", "Asia/Tashkent"))
    now = morning_qr.now() if morning else _now(timezone)
    today = now.date()
    if day < today:
        return set(doctor_ids)
    same_day = day == today

    # Per-queue state: the row the join would use is
    # (day, specialist_id, queue_tag, active) — first row wins, mirroring
    # get_or_create_daily_queue's .first() lookup.
    query = db.query(DailyQueue).filter(
        DailyQueue.day == day,
        DailyQueue.specialist_id.in_(doctor_ids),
        DailyQueue.active == True,  # noqa: E712 — same filter as get_or_create
    )
    if queue_tag:
        query = query.filter(DailyQueue.queue_tag == queue_tag)
    queues = query.order_by(DailyQueue.id.asc()).all()

    unbookable: set[int] = set()
    active_counts: dict[int, int] = {}
    if queues:
        count_rows = (
            db.query(
                OnlineQueueEntry.queue_id,
                func.count(OnlineQueueEntry.id),
            )
            .filter(
                OnlineQueueEntry.queue_id.in_([q.id for q in queues]),
                OnlineQueueEntry.status.in_(["waiting", "called"]),
            )
            .group_by(OnlineQueueEntry.queue_id)
            .all()
        )
        active_counts = dict(count_rows)

    queues_by_doctor: dict[int, DailyQueue] = {}
    for queue in queues:
        queues_by_doctor.setdefault(queue.specialist_id, queue)

    for doctor_id in doctor_ids:
        queue = queues_by_doctor.get(doctor_id)
        if morning and morning_qr.closed(queue):
            unbookable.add(doctor_id)
            continue
        window = morning_qr.admission_window(
            daily_queue=queue, settings=queue_settings, morning=morning
        )
        if evaluate_online_admission_window(day, now, window) != "available":
            unbookable.add(doctor_id)
            continue
        if same_day and queue is not None and queue.opened_at is not None:
            unbookable.add(doctor_id)
            continue
        if queue is None:
            continue
        if queue.policy_version == ONLINE_ISSUANCES_V1_POLICY_VERSION:
            if queue.online_issued_count >= queue.max_online_entries:
                unbookable.add(doctor_id)
            continue
        # Codex round-2 P2: DailyQueue persists the online cap as
        # ``max_online_entries`` (dev_seed sets 20, legacy crud honors it);
        # the old getattr(queue, "max_slots", ...) never existed on the
        # model, so every queue silently fell back to DEFAULT_MAX_SLOTS=15
        # and the picker disagreed with the configured bookability. Same
        # fallback shape as the legacy crud path (falsy -> default).
        max_slots = (
            queue.max_online_entries or QueueBusinessServiceMixinBase.DEFAULT_MAX_SLOTS
        )
        if active_counts.get(queue.id, 0) >= max_slots:
            unbookable.add(doctor_id)
    return unbookable


def _lock_and_resolve_tag_claim(
    db: Session,
    *,
    day,
    queue_tag: str,
    patient_id: int | None,
    phone: str | None,
    telegram_id: int | str | None,
    patient_name: str | None = None,
):
    """Acquire the tag/day claim lock and expose domain-safe conflicts.

    RQ-25.a.1 (S-22, the merged-main ruling reconciled onto the claim
    coordinator): pass the typed ``patient_name`` so the coordinator's
    legacy-phone bridge is name-narrowed — family members sharing one
    phone each keep their own claim (the identity scope is the PATIENT;
    ``patient_id`` is primary, the phone arm only bridges legacy rows
    with no patient link). The coordinator replaces main's inline
    `_find_clinic_wide_duplicate` with the wider tag-scoped search plus
    explicit cross-owner conflict checks at every call site."""
    try:
        return lock_and_resolve_active_tag_claim(
            db,
            day=day,
            queue_tag=queue_tag,
            patient_id=patient_id,
            phone=phone,
            telegram_id=telegram_id,
            patient_name=patient_name,
        )
    except QueueClaimConflictError as exc:
        raise QueueConflictError(
            "У пациента уже есть неоднозначная активная запись в этом направлении"
        ) from exc


def _queue_owner_matches(left: DailyQueue, right: DailyQueue) -> bool:
    """Return whether two queue rows name the same exact routing owner."""
    return (
        left.specialist_id == right.specialist_id
        and left.queue_resource_id == right.queue_resource_id
    )


def _raise_cross_owner_claim_conflict() -> NoReturn:
    raise QueueConflictError(
        "У пациента уже есть активная запись в другую очередь этого направления"
    )


class OperationsMixin(QueueBusinessServiceMixinBase):
    """Operations methods."""

    @classmethod
    def _qr_doctor_direction_key(cls, specialty: str) -> str:
        """Collapse only the specialty variants already accepted by registrar."""
        from app.services.registrar_doctor_eligibility import (
            DOCTOR_QUEUE_SPECIALTY_VARIANTS,
        )

        normalized = str(specialty or "").strip().lower()
        if not normalized:
            return ""
        for variants in DOCTOR_QUEUE_SPECIALTY_VARIANTS.values():
            group = {str(value).strip().lower() for value in variants if value}
            if normalized in group:
                return f"doctor:{min(group)}"
        return f"doctor:{cls._normalize_qr_specialty_key(normalized)}"

    @classmethod
    def _qr_profile_owner_scope_from_targets(
        cls,
        profile: Any,
        *,
        resource_route_tags: set[str],
        eligible_doctor_specialties: set[str],
    ) -> tuple[tuple[str, str] | None, str | None]:
        """Resolve configured tags to one concrete owner direction, if any.

        Tags without a current booking owner do not create a second target.
        Several accepted specialty spellings may still name one direction;
        independent doctor families or resources are an internal overview.
        """
        from app.core.specialties import expand_queue_tags

        profile_key = getattr(profile, "key", None)
        if not profile_key:
            return None, "no_bookable_owner"
        queue_tags = set(
            expand_queue_tags(
                list(getattr(profile, "queue_tags", None) or [profile_key])
            )
        )
        resources = sorted(queue_tags & resource_route_tags)
        # ADR-001 QD-2C resolves an active registry surface before doctor selection.
        # A doctor with the same specialty spelling is not a second routing
        # target for that tag; doctors on other configured tags remain
        # independent targets and still make the profile an internal overview.
        doctor_specialties = sorted(
            (queue_tags & eligible_doctor_specialties) - set(resources)
        )

        if len(resources) > 1 or (resources and doctor_specialties):
            return None, "mixed_direction_targets"
        if resources:
            return ("resource", resources[0]), None
        if not doctor_specialties:
            return None, "no_bookable_owner"

        doctor_directions = {
            cls._qr_doctor_direction_key(specialty) for specialty in doctor_specialties
        }
        if len(doctor_directions) != 1:
            return None, "mixed_direction_targets"
        return ("doctor", next(iter(doctor_directions))), None

    @classmethod
    def _qr_profile_owner_scope(
        cls,
        db: Session,
        profile: Any,
        *,
        day: date,
    ) -> tuple[tuple[str, str] | None, str | None, list[str], set[str]]:
        """Resolve a profile's live owner direction using canonical eligibility."""
        from app.core.specialties import expand_queue_tags

        profile_key = getattr(profile, "key", None)
        if not profile_key:
            return None, "no_bookable_owner", [], set()
        queue_tags = expand_queue_tags(
            list(getattr(profile, "queue_tags", None) or [profile_key])
        )
        resource_tags = cls._qr_profile_resource_tags(db, profile, day)
        doctor_specialties = {
            row[0]
            for row in (
                db.query(Doctor.specialty)
                .join(User, Doctor.user_id == User.id)
                .filter(
                    Doctor.active.is_(True),
                    Doctor.specialty.in_(queue_tags),
                    Doctor.specialty != INCOMPLETE_DOCTOR_SPECIALTY,
                    *qr_doctor_owner_eligibility_filters(),
                )
                .distinct()
                .all()
            )
            if row[0]
        }
        scope, conflict = cls._qr_profile_owner_scope_from_targets(
            profile,
            resource_route_tags=set(resource_tags),
            eligible_doctor_specialties=doctor_specialties,
        )
        return scope, conflict, resource_tags, doctor_specialties

    @classmethod
    def _qr_profile_owner_scopes_for_catalog(
        cls,
        db: Session,
        profiles: list[Any],
        *,
        day: date,
    ) -> tuple[dict[Any, tuple[str, str] | None], set[str]]:
        """Resolve owner scopes and eligible doctor tags with bounded reads."""
        if not profiles:
            return {}, set()

        queue_tags: set[str] = set()
        for profile in profiles:
            profile_key = getattr(profile, "key", None)
            route_tags = expand_queue_tags(
                list(
                    getattr(profile, "queue_tags", None)
                    or ([profile_key] if profile_key else [])
                )
            )
            queue_tags.update(tag for tag in route_tags if tag)

        resource_route_tags: set[str] = set()
        eligible_doctor_specialties: set[str] = set()
        if queue_tags:
            sorted_queue_tags = sorted(queue_tags)
            active_registry_tags = {
                row[0]
                for row in db.query(QueueResource.queue_tag)
                .filter(
                    QueueResource.active.is_(True),
                    QueueResource.queue_tag.in_(sorted_queue_tags),
                )
                .all()
            }
            first_active_queue_owner_by_tag: dict[str, int | None] = {}
            active_queue_rows = (
                db.query(DailyQueue.queue_tag, DailyQueue.queue_resource_id)
                .filter(
                    DailyQueue.day == day,
                    DailyQueue.active.is_(True),
                    DailyQueue.queue_tag.in_(sorted_queue_tags),
                )
                .order_by(DailyQueue.id.asc())
                .all()
            )
            for tag, resource_id in active_queue_rows:
                first_active_queue_owner_by_tag.setdefault(tag, resource_id)
            resource_route_tags = active_registry_tags | {
                tag
                for tag, resource_id in first_active_queue_owner_by_tag.items()
                if resource_id is not None
            }
            eligible_doctor_specialties = {
                row[0]
                for row in (
                    db.query(Doctor.specialty)
                    .join(User, Doctor.user_id == User.id)
                    .filter(
                        Doctor.active.is_(True),
                        Doctor.specialty.in_(sorted_queue_tags),
                        Doctor.specialty != INCOMPLETE_DOCTOR_SPECIALTY,
                        *qr_doctor_owner_eligibility_filters(),
                    )
                    .distinct()
                    .all()
                )
                if row[0]
            }

        owner_scope_by_profile: dict[Any, tuple[str, str] | None] = {}
        for profile in profiles:
            profile_key = getattr(profile, "key", None)
            if not profile_key:
                owner_scope_by_profile[profile] = None
                continue
            route_tags = expand_queue_tags(
                list(getattr(profile, "queue_tags", None) or [profile_key])
            )
            owner_scope, owner_conflict = cls._qr_profile_owner_scope_from_targets(
                profile,
                resource_route_tags=resource_route_tags,
                eligible_doctor_specialties=eligible_doctor_specialties,
            )
            owner_scope_by_profile[profile] = (
                None if owner_conflict or not route_tags else owner_scope
            )
        return owner_scope_by_profile, eligible_doctor_specialties

    @classmethod
    def _qr_profile_candidates_are_unambiguous(
        cls,
        profiles: list[Any],
        db: Session,
        availability_by_profile: dict[Any, Any],
        *,
        route_queue_tag: str | None = None,
        day: date | None = None,
        owner_scope_by_profile: dict[Any, tuple[str, str] | None] | None = None,
    ) -> bool:
        """Require every shared-tag candidate to describe the same public target.

        A legacy token stores a queue tag, not a QueueProfile ID. Internal
        overview profiles are not booking targets, so only profiles with
        saved publication intent participate. If published profiles sharing
        the tag disagree on route identity, availability, or resolved parent,
        the token cannot identify which target it was issued for and must fail
        closed. Doctor routes use each profile key as the route identity;
        resource/profile routes pass their actual shared ``queue_tag``.
        """
        target_profiles = [
            profile
            for profile in profiles
            if bool(getattr(profile, "show_on_qr_page", False))
        ]
        if not target_profiles:
            return False

        target_scopes: set[tuple[str, str, str | None, tuple[str, str]]] = set()
        for profile in target_profiles:
            availability = availability_by_profile.get(profile)
            if availability is None or not cls._is_qr_visible_profile(
                profile,
                db,
                availability=availability,
            ):
                logger.warning(
                    "[QR availability] rejected unavailable published QueueProfile target: candidates=%d",
                    len(target_profiles),
                )
                return False
            if owner_scope_by_profile is not None:
                owner_scope = owner_scope_by_profile.get(profile)
            elif db is None:
                # These policy-only unit tests intentionally provide no ORM
                # session. Use the explicitly supplied route as the resource
                # identity, or the one configured tag as a doctor identity.
                tags = list(getattr(profile, "queue_tags", None) or [])
                owner_scope = (
                    ("resource", route_queue_tag)
                    if route_queue_tag
                    else (
                        ("doctor", cls._qr_doctor_direction_key(tags[0]))
                        if len(tags) == 1
                        else None
                    )
                )
            else:
                if day is None:
                    from app.crud.clinic import clinic_today

                    resolved_day = clinic_today(db)
                else:
                    resolved_day = day
                owner_scope, owner_conflict, _resources, _doctors = (
                    cls._qr_profile_owner_scope(db, profile, day=resolved_day)
                )
                if owner_conflict:
                    logger.warning(
                        "[QR availability] rejected QueueProfile owner scope: reason=%s",
                        owner_conflict,
                    )
                    return False
            if owner_scope is None:
                logger.warning(
                    "[QR availability] rejected QueueProfile without one owner scope"
                )
                return False
            target_scopes.add(
                (
                    (
                        route_queue_tag
                        if route_queue_tag is not None
                        else str(profile.key)
                    ),
                    availability.state,
                    (
                        availability.parent_department_key
                        if route_queue_tag is None
                        else None
                    ),
                    owner_scope,
                )
            )

        if len(target_scopes) != 1:
            logger.warning(
                "[QR availability] rejected ambiguous shared QueueProfile tag: candidates=%d",
                len(target_profiles),
            )
            return False
        return True

    @classmethod
    def _qr_profile_target_is_unambiguous(
        cls,
        db: Session,
        queue_tag: str,
        selected_profile: Any,
        *,
        profiles: list[Any] | None = None,
        lock_parent_rows: bool = False,
        day: date | None = None,
    ) -> bool:
        """Validate all published profiles that can resolve ``queue_tag``."""
        from app.services.queue_profile_availability import (
            load_queue_profile_availability,
        )

        candidates = cls._get_qr_profile_candidates_for_tag(
            db, queue_tag, profiles=profiles
        )
        selected_key = getattr(selected_profile, "key", None)
        if not selected_key or not any(
            getattr(candidate, "key", None) == selected_key for candidate in candidates
        ):
            return False
        availability_by_profile = load_queue_profile_availability(
            db, candidates, lock_parent_rows=lock_parent_rows
        )
        return cls._qr_profile_candidates_are_unambiguous(
            candidates,
            db,
            availability_by_profile,
            route_queue_tag=queue_tag,
            day=day,
        )

    @classmethod
    def _qr_profile_resource_tag(
        cls,
        db: Session,
        profile: Any,
        day: date,
    ) -> str | None:
        """Resolve the first resource tag a profile join would use today.

        Keep this resolver shared by token target planning, profile admission,
        and the public catalog so their interpretation of QueueResource
        routing cannot drift.
        """
        profile_key = getattr(profile, "key", None)
        if not profile_key:
            return None
        queue_tags = expand_queue_tags(
            list(getattr(profile, "queue_tags", None) or [profile_key])
        )
        return next(
            (
                tag
                for tag in queue_tags
                if queue_resource_routing.tag_routes_to_resource(db, tag, day)
                is not None
                or queue_resource_routing.resolve_tag_resource(db, tag) is not None
            ),
            None,
        )

    @classmethod
    def _qr_profile_resource_tags(
        cls,
        db: Session,
        profile: Any,
        day: date,
    ) -> list[str]:
        """Return every configured tag that currently routes to a resource."""
        profile_key = getattr(profile, "key", None)
        if not profile_key:
            return []
        queue_tags = expand_queue_tags(
            list(getattr(profile, "queue_tags", None) or [profile_key])
        )
        if not queue_tags:
            return []

        active_registry_tags = {
            row[0]
            for row in db.query(QueueResource.queue_tag)
            .filter(
                QueueResource.active.is_(True),
                QueueResource.queue_tag.in_(queue_tags),
            )
            .all()
        }
        first_active_queue_owner_by_tag: dict[str, int | None] = {}
        active_queue_rows = (
            db.query(DailyQueue.queue_tag, DailyQueue.queue_resource_id)
            .filter(
                DailyQueue.day == day,
                DailyQueue.active.is_(True),
                DailyQueue.queue_tag.in_(queue_tags),
            )
            .order_by(DailyQueue.id.asc())
            .all()
        )
        for tag, resource_id in active_queue_rows:
            first_active_queue_owner_by_tag.setdefault(tag, resource_id)
        active_resource_queue_tags = {
            tag
            for tag, resource_id in first_active_queue_owner_by_tag.items()
            if resource_id is not None
        }
        return sorted(active_registry_tags | active_resource_queue_tags)

    @classmethod
    def qr_profile_publication_conflict(
        cls,
        db: Session,
        profile: Any,
        *,
        day: date,
        lock_parent_rows: bool = False,
    ) -> str | None:
        """Return the reason a public QR booking target cannot be selected.

        A public direction resolves through current queue owners, not merely
        the number of configured service tags. Multiple doctors in one
        accepted specialty family are valid; independent owner directions are
        internal overviews and cannot be published as one booking target.
        """
        from app.services.queue_profile_availability import (
            load_queue_profile_availability,
            queue_profile_is_qr_selectable,
        )

        if not getattr(profile, "is_active", False):
            return "profile_inactive"
        if not getattr(profile, "show_on_qr_page", False):
            return "profile_unpublished"

        availability = load_queue_profile_availability(
            db, [profile], lock_parent_rows=lock_parent_rows
        )[profile]
        if not queue_profile_is_qr_selectable(profile, availability):
            return "profile_unavailable"
        owner_scope, owner_conflict, resource_tags, doctor_specialties = (
            cls._qr_profile_owner_scope(db, profile, day=day)
        )
        if owner_conflict:
            return owner_conflict
        if owner_scope is None:
            return "no_bookable_owner"

        if resource_tags:
            if not cls._qr_profile_target_is_unambiguous(
                db,
                resource_tags[0],
                profile,
                lock_parent_rows=lock_parent_rows,
                day=day,
            ):
                return "ambiguous_profile_target"
            return None

        # The set of profile rows is a small configuration catalog. Resolve it
        # once, then lock/revalidate only candidates for the owner's tags; do
        # not take Department locks for unrelated directions.
        from app.models.queue_profile import QueueProfile

        profiles = db.query(QueueProfile).all()
        selected_key = getattr(profile, "key", None)
        checked_candidates: set[tuple[str, ...]] = set()
        for specialty in sorted(doctor_specialties):
            candidates = cls._get_qr_profile_candidates_for_tag(
                db,
                specialty,
                profiles=profiles,
                prefer_exact_key=True,
            )
            if not any(
                getattr(candidate, "key", None) == selected_key
                for candidate in candidates
            ):
                return "ambiguous_profile_target"
            candidate_keys = tuple(
                sorted(str(getattr(candidate, "key", "")) for candidate in candidates)
            )
            if candidate_keys in checked_candidates:
                continue
            checked_candidates.add(candidate_keys)
            availability_by_profile = load_queue_profile_availability(
                db, candidates, lock_parent_rows=lock_parent_rows
            )
            if not cls._qr_profile_candidates_are_unambiguous(
                candidates,
                db,
                availability_by_profile,
                day=day,
            ):
                return "ambiguous_profile_target"
        return None if checked_candidates else "no_bookable_owner"

    @classmethod
    def is_qr_profile_target_bookable(
        cls,
        db: Session,
        profile: Any,
        *,
        day: date,
        availability: Any | None = None,
    ) -> bool:
        """Apply the same published-target guard used by profile admission.

        Public catalog entries are actionable choices, not merely published
        records. A shared resource tag is selectable only when every published
        profile that resolves to that target is available and unambiguous.
        """
        return cls.qr_profile_publication_conflict(db, profile, day=day) is None

    @classmethod
    def public_qr_catalog_bookable_profiles(
        cls,
        db: Session,
        profiles: list[Any],
        *,
        day: date,
        availability_by_profile: dict[Any, Any],
        candidate_profiles: list[Any] | None = None,
        owner_scope_by_profile: dict[Any, tuple[str, str] | None] | None = None,
        eligible_doctor_specialties: set[str] | None = None,
    ) -> list[Any]:
        """Filter a loaded profile catalog using bounded batch reads.

        Admission treats every published profile sharing the resolved tag as
        one target. The public catalog must use that same set while avoiding
        per-profile QueueProfile, Department, QueueResource, and DailyQueue
        queries.
        """
        if not profiles:
            return []

        # Candidate precedence in admission considers hidden profiles too:
        # an exact-key hidden profile can suppress a published alias profile.
        # Load that small configuration catalog once for resolution, while
        # keeping the returned rows limited to the caller's published set.
        from app.models.queue_profile import QueueProfile

        all_candidate_profiles = (
            candidate_profiles
            if candidate_profiles is not None
            else db.query(QueueProfile).all()
        )
        profiles_by_tag: dict[str, list[Any]] = {}
        for profile in all_candidate_profiles:
            profile_key = getattr(profile, "key", None)
            raw_profile_tags = getattr(profile, "queue_tags", None)
            route_tags = expand_queue_tags(
                list(raw_profile_tags or ([profile_key] if profile_key else []))
            )
            candidate_tags = set(route_tags)
            if profile_key:
                candidate_tags.add(profile_key)
            for tag in candidate_tags:
                if not tag:
                    continue
                normalized_tag = cls._normalize_qr_specialty_key(tag)
                if normalized_tag:
                    profiles_by_tag.setdefault(normalized_tag, []).append(profile)

        if owner_scope_by_profile is None or eligible_doctor_specialties is None:
            resolved_owner_scopes, resolved_doctor_specialties = (
                cls._qr_profile_owner_scopes_for_catalog(
                    db, all_candidate_profiles, day=day
                )
            )
            if owner_scope_by_profile is None:
                owner_scope_by_profile = resolved_owner_scopes
            if eligible_doctor_specialties is None:
                eligible_doctor_specialties = resolved_doctor_specialties

        bookable: list[Any] = []
        for profile in profiles:
            availability = availability_by_profile.get(profile)
            if availability is None or not cls._is_qr_visible_profile(
                profile, db, availability=availability
            ):
                continue

            profile_key = getattr(profile, "key", None)
            if not profile_key:
                continue
            route_tags = expand_queue_tags(
                list(getattr(profile, "queue_tags", None) or [profile_key])
            )
            owner_scope = owner_scope_by_profile.get(profile)
            if owner_scope is None:
                continue
            resource_tag = owner_scope[1] if owner_scope[0] == "resource" else None
            route_tag = resource_tag or profile_key
            candidates = profiles_by_tag.get(
                cls._normalize_qr_specialty_key(route_tag), []
            )
            if not any(
                getattr(candidate, "key", None) == profile_key
                for candidate in candidates
            ):
                continue
            if not cls._qr_profile_candidates_are_unambiguous(
                candidates,
                db,
                availability_by_profile,
                route_queue_tag=route_tag,
                day=day,
                owner_scope_by_profile=owner_scope_by_profile,
            ):
                continue

            if not resource_tag:
                doctor_targets = [
                    specialty
                    for specialty in eligible_doctor_specialties
                    if specialty in route_tags
                ]
                if not doctor_targets:
                    continue
                # Admission checks every owner specialty, so the catalog must reject
                # the card when even one alias resolves to another profile.
                selected_for_all_doctors = bool(doctor_targets)
                for specialty in sorted(doctor_targets):
                    doctor_candidates = cls._get_qr_profile_candidates_for_tag(
                        db,
                        specialty,
                        profiles=all_candidate_profiles,
                        prefer_exact_key=True,
                    )
                    selected_for_doctor = any(
                        getattr(candidate, "key", None) == profile_key
                        for candidate in doctor_candidates
                    ) and cls._qr_profile_candidates_are_unambiguous(
                        doctor_candidates,
                        db,
                        availability_by_profile,
                        day=day,
                        owner_scope_by_profile=owner_scope_by_profile,
                    )
                    if not selected_for_doctor:
                        selected_for_all_doctors = False
                        break
                if not selected_for_all_doctors:
                    continue

            bookable.append(profile)
        return bookable

    @classmethod
    def _queue_profiles_are_bookable_under_parent_locks(
        cls, db: Session, daily_queue: DailyQueue
    ) -> bool:
        """Recheck a token queue's profile targets under Department locks."""
        from app.services.queue_profile_availability import (
            load_queue_profile_availability,
        )

        profile_candidates = cls._get_qr_profile_candidates_for_tag(
            db,
            daily_queue.queue_tag,
            prefer_exact_key=daily_queue.queue_resource_id is None,
        )
        if (
            not profile_candidates
            and daily_queue.queue_resource_id is None
            and daily_queue.specialist_id is not None
        ):
            # Legacy doctor queues may have no configured tag. Mirror token
            # validation's specialty fallback before taking the parent locks.
            doctor = (
                db.query(Doctor).filter(Doctor.id == daily_queue.specialist_id).first()
            )
            if doctor is not None:
                profile_candidates = cls._get_qr_profile_candidates_for_doctor(
                    db, doctor
                )
        if not profile_candidates:
            return True
        availability_by_profile = load_queue_profile_availability(
            db, profile_candidates, lock_parent_rows=True
        )
        return cls._qr_profile_candidates_are_unambiguous(
            profile_candidates,
            db,
            availability_by_profile,
            route_queue_tag=(
                daily_queue.queue_tag
                if daily_queue.queue_resource_id is not None
                else None
            ),
            day=daily_queue.day,
        )

    @classmethod
    def check_queue_time_window(
        cls,
        target_date: date,
        queue_opened_at: datetime | None = None,
        *,
        daily_queue: DailyQueue | None = None,
        settings: dict[str, Any] | None = None,
    ) -> tuple[bool, str]:
        """
        Проверить, доступна ли онлайн-запись по времени

        Returns:
            (is_allowed, message)
        """
        queue_settings = settings or {
            "timezone": "Asia/Tashkent",
            "queue_start_hour": cls.ONLINE_QUEUE_START_TIME.hour,
        }
        timezone = ZoneInfo(queue_settings.get("timezone", "Asia/Tashkent"))
        now = _now(timezone)
        window = online_admission_window(
            daily_queue=daily_queue, settings=queue_settings
        )
        outcome = evaluate_online_admission_window(target_date, now, window)
        if outcome == "date_past":
            return False, "❌ QR код устарел. Обратитесь в регистратуру за новым кодом."

        if outcome == "before_start":
            return (
                False,
                f"⏰ Онлайн-запись откроется в {window.start_time.strftime('%H:%M')}. Текущее время: {now.strftime('%H:%M')}",
            )

        if outcome == "after_end":
            return (
                False,
                f"Онлайн-запись закрыта в {window.end_time.strftime('%H:%M')}",
            )

        if target_date == now.date() and queue_opened_at:
            opened_time = queue_opened_at.strftime("%H:%M")
            return (
                False,
                f"🚪 Прием уже открыт в {opened_time}. Онлайн-запись закрыта. Обратитесь в регистратуру.",
            )

        # Для будущих дней разрешаем запись
        return True, ""

    @classmethod
    def check_queue_limits(
        cls, db: Session, daily_queue: DailyQueue
    ) -> tuple[bool, str]:
        """
        Проверить лимиты очереди

        Returns:
            (is_allowed, message)
        """
        if daily_queue.policy_version == ONLINE_ISSUANCES_V1_POLICY_VERSION:
            max_slots = daily_queue.max_online_entries
            if daily_queue.online_issued_count >= max_slots:
                return (
                    False,
                    f"🚫 Достигнут лимит мест ({max_slots}). Обратитесь в регистратуру.",
                )
            return True, ""

        current_entries = (
            db.query(OnlineQueueEntry)
            .filter(
                OnlineQueueEntry.queue_id == daily_queue.id,
                OnlineQueueEntry.status.in_(["waiting", "called"]),
            )
            .count()
        )

        # Codex round-2 P2 (companion of the _unbookable_doctor_ids fix):
        # the enforcement side carried the same phantom ``max_slots``
        # attribute — the admin-configured ``max_online_entries`` cap was
        # never honored here, so a capacity-30 queue still rejected at 15
        # while a capacity-10 queue stayed eligible. Read the persisted cap
        # exactly like the legacy crud path (falsy -> DEFAULT_MAX_SLOTS).
        max_slots = daily_queue.max_online_entries or cls.DEFAULT_MAX_SLOTS

        if current_entries >= max_slots:
            return (
                False,
                f"🚫 Достигнут лимит мест ({max_slots}). Обратитесь в регистратуру.",
            )

        return True, ""

    @classmethod
    def check_uniqueness(
        cls,
        db: Session,
        daily_queue: DailyQueue,
        phone: str | None = None,
        telegram_id: str | None = None,
        source: str = "online",  # ✅ Added source parameter
        patient_id: int | None = None,
        patient_name: str | None = None,
    ) -> tuple[OnlineQueueEntry | None, str]:
        """
        Проверить уникальность записи

        RQ-25.a.1 (S-22): дедуп скоупится на ПАЦИЕНТА, а не на телефон.
        Первичный матч — ``entry.patient_id`` (QR-путь заполняет его
        всегда); телефонный матч остается только для легаси-записей без
        ``patient_id`` и сужается введенным именем записи, чтобы члены
        семьи с общим телефоном не получали талоны друг друга.
        Telegram-матч не изменен.

        Returns:
            (existing_entry, duplicate_reason)
        """
        if not phone and not telegram_id and not patient_id:
            return None, ""

        # ✅ SKIP CHECK for trusted sources (desk, morning_assignment)
        # This allows registrars to add multiple services/appointments for the same patient
        # The uniqueness check is primarily for online/QR users to prevent spam
        # We need to pass 'source' to check_uniqueness or check it before calling
        # ✅ ALLOW DUPLICATES for trusted sources
        if source in ["desk", "morning_assignment"]:
            return None, ""

        # RQ-25.a.1: primary identity match — the patient record itself.
        if patient_id:
            patient_entry = (
                db.query(OnlineQueueEntry)
                .filter(
                    OnlineQueueEntry.queue_id == daily_queue.id,
                    OnlineQueueEntry.patient_id == patient_id,
                    OnlineQueueEntry.status.in_(["waiting", "called"]),
                )
                .first()
            )
            if patient_entry:
                return patient_entry, "повторная запись этого пациента"

        if phone:
            phone_query = db.query(OnlineQueueEntry).filter(
                OnlineQueueEntry.queue_id == daily_queue.id,
                OnlineQueueEntry.phone == phone,
                OnlineQueueEntry.status.in_(["waiting", "called"]),
            )
            if patient_id:
                # RQ-25.a.1: the caller carries a resolved patient
                # identity — the primary patient_id match above already
                # covers THIS patient. A phone match against an entry
                # owned by a DIFFERENT patient_id is another family
                # member, not a duplicate; only legacy rows without a
                # patient link may still dedup (narrowed by the typed
                # entry name so family members stay separate).
                legacy_query = phone_query.filter(OnlineQueueEntry.patient_id.is_(None))
                if patient_name:
                    legacy_query = legacy_query.filter(
                        func.lower(func.trim(OnlineQueueEntry.patient_name))
                        == patient_name.strip().casefold()
                    )
                legacy_entry = legacy_query.first()
                if legacy_entry:
                    return legacy_entry, f"телефону {phone}"
            else:
                # Legacy callers without a resolved patient: keep the
                # historical phone-only spam guard untouched.
                phone_entry = phone_query.first()
                if phone_entry:
                    return phone_entry, f"телефону {phone}"

        # Проверяем по Telegram ID
        if telegram_id:
            telegram_entry = (
                db.query(OnlineQueueEntry)
                .filter(
                    OnlineQueueEntry.queue_id == daily_queue.id,
                    OnlineQueueEntry.telegram_id == telegram_id,
                    OnlineQueueEntry.status.in_(["waiting", "called"]),
                )
                .first()
            )

            if telegram_entry:
                return telegram_entry, f"Telegram ID {telegram_id}"

        return None, ""

    @staticmethod
    def _last_transferred_ticket(db: Session, queue_id: int | None) -> int:
        """Moving a ticket never releases either of its issued numbers."""
        history = QueueEntryTransfer
        source = select(func.max(history.source_number))
        target = select(func.max(history.target_number))
        if queue_id is not None:
            source = source.where(history.source_queue_id == queue_id)
            target = target.where(history.target_queue_id == queue_id)
        old, new, visible = db.execute(
            select(
                source.scalar_subquery(),
                target.scalar_subquery(),
                ticket_visibility(db),
            )
        ).one()
        if visible is not True:
            raise QueueNumberVisibilityError()
        return max(old or 0, new or 0)

    @classmethod
    def calculate_next_number(cls, db: Session, daily_queue: DailyQueue) -> int:
        """Вычислить следующий номер в очереди.

        QD-2C: ресурсная очередь (queue_resource_id установлен) берёт
        стартовый номер из строки реестра
        (QueueResource.start_number_online — сиды 0059 перенесли
        LIVE-значения синтетика, до QD-2E значения совпадают)."""
        max_number = (
            db.query(func.max(OnlineQueueEntry.number))
            .filter(OnlineQueueEntry.queue_id == daily_queue.id)
            .scalar()
        ) or 0

        # RQ-13.b (D-06, E-039): колонка существует с 0067 — снапшот дня
        # (заморожен при создании) теперь реально читается; живые рериды
        # ниже — defense для строк без снапшота (легаси/восстановление).
        start_number = getattr(daily_queue, "start_number", None)
        if not start_number and daily_queue.queue_resource_id:
            resource = db.get(QueueResource, daily_queue.queue_resource_id)
            if resource is not None and resource.start_number_online:
                start_number = int(resource.start_number_online)
        if not start_number:
            start_number = cls.SPECIALTY_START_NUMBERS.get("default", 1)
        if daily_queue.specialist_id is not None:
            max_number = max(
                max_number, cls._last_transferred_ticket(db, daily_queue.id)
            )
        return max(max_number + 1, start_number)

    @classmethod
    def get_queue_statistics(cls, db: Session, daily_queue: DailyQueue) -> dict:
        """Получить статистику очереди"""
        entries = (
            db.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.queue_id == daily_queue.id)
            .all()
        )

        stats = {
            "total_entries": len(entries),
            "waiting": len([e for e in entries if e.status == "waiting"]),
            "called": len([e for e in entries if e.status == "called"]),
            "completed": len([e for e in entries if e.status == "completed"]),
            "cancelled": len([e for e in entries if e.status == "cancelled"]),
            "max_slots": getattr(daily_queue, "max_slots", None)
            or cls.DEFAULT_MAX_SLOTS,
            "available_slots": max(
                0,
                (getattr(daily_queue, "max_slots", None) or cls.DEFAULT_MAX_SLOTS)
                - len([e for e in entries if e.status in ["waiting", "called"]]),
            ),
            "is_open": daily_queue.opened_at is not None,
            "opened_at": (
                daily_queue.opened_at.isoformat() if daily_queue.opened_at else None
            ),
        }

        return stats

    @classmethod
    def validate_queue_entry_data(
        cls,
        patient_name: str,
        phone: str | None = None,
        telegram_id: str | None = None,
    ) -> tuple[bool, str]:
        """Валидация данных записи в очередь"""
        if not patient_name or not patient_name.strip():
            return False, "❌ Укажите ваше ФИО"

        if not phone and not telegram_id:
            return False, "❌ Укажите телефон или Telegram ID"

        if phone:
            # Простая валидация телефона
            cleaned_phone = (
                phone.replace("+", "")
                .replace("-", "")
                .replace(" ", "")
                .replace("(", "")
                .replace(")", "")
            )
            if not cleaned_phone.isdigit() or len(cleaned_phone) < 9:
                return False, "❌ Неверный формат телефона"

        return True, ""

    # ----- Новые SSOT-функции (будут внедряться в следующих подэтапах) -----

    @queue_settings_command
    def get_or_create_daily_queue(
        self,
        db: Session,
        *,
        day: date,
        specialist_id: int | None,
        queue_tag: str | None = None,
        defaults: dict[str, Any] | None = None,
        reuse_other_doctor_tags: bool = True,
    ) -> DailyQueue:
        """
        Получить или создать ежедневную очередь

        QD-2C runtime switch: если queue_tag имеет активную строку в
        queue_resources (прямо сейчас lab/ecg — сиды 0059), очередь
        тега принадлежит РЕСУРСУ, а не врачу: существующая активная
        (day, tag)-очередь возвращается как есть (унификация тег-первый
        — мост двойного владения и ресурсные строки это ОДНА и та же
        поверхность), новой очередью становится resource-owned строка
        (specialist NULL, queue_resource_id, капы из реестра).
        specialist_id в этой ветке игнорируется (в т.ч. синтетик —
        doctorless-тег не форкает параллельную очередь на враче).
        Теги без строки реестра идут по прежнему пути врача
        байт-идентично (general/stomatology/специальности до QD-2E).

        Args:
            db: Database session
            day: Дата очереди
            specialist_id: ID врача (ForeignKey на doctors.id); None
                допустим ТОЛЬКО для тега со строкой реестра (ресурсная
                ветка не требует врача)
            queue_tag: Тег очереди (опционально)
            defaults: Значения по умолчанию
            reuse_other_doctor_tags: Reuse another tag for ordinary doctor-day
                bookings. A QR direction with tag-scoped admission and claims
                disables this fallback.

        Returns:
            DailyQueue instance

        Raises:
            ValueError: Если врач с specialist_id не существует (ветка
                врача; ресурсная ветка врача не требует)
        """
        defaults = defaults or {}

        # QD-2C: тег реестра → ресурсная ось (унификация тег-первый).
        # Codex round-3 P1: поверхность деактивационно-устойчива —
        # существующая resource-owned очередь тега остаётся поверхностью
        # даже при деактивации строки реестра (пациенты не исчезают,
        # параллельная очередь не форкается); НОВЫЕ ресурсные очереди
        # создаются только при АКТИВНОЙ строке.
        if queue_tag:
            surface = queue_resource_routing.tag_routes_to_resource(db, queue_tag, day)
            if surface is not None:
                return surface
            resource = queue_resource_routing.resolve_tag_resource(db, queue_tag)
            if resource is not None:
                queue_resource_routing.lock_registry_tag_creation(db, queue_tag, day)
                # Codex round-4 P2: перепроверка ПОСЛЕ лока — деактивация
                # строки между resolve и lock не должна создавать очередь;
                # round-6 P2: перепроверка под row-lock (FOR UPDATE) и с
                # populate_existing — кэш сессии не возвращает устаревший
                # активный объект, блокировка строки держится до вставки
                resource = queue_resource_routing.resolve_tag_resource_locked(
                    db, queue_tag
                )
            if resource is not None:
                existing = queue_resource_routing.find_active_tag_queue(
                    db, day, queue_tag
                )
                if existing is not None:
                    return existing
                queue_settings = self._load_queue_settings(db)
                daily_queue = DailyQueue(
                    day=day,
                    specialist_id=None,
                    queue_resource_id=int(resource.id),
                    queue_tag=queue_tag,
                    active=True,
                    max_online_entries=(
                        queue_resource_routing.resource_queue_defaults(resource)[
                            "max_online_entries"
                        ]
                    ),
                    # RQ-13.b (D-06, E-039): снимок применённого стартового
                    # номера реестра — дальнейшие изменения живой строки
                    # реестра не сдвигают базовую линию действующего дня.
                    **daily_queue_creation_snapshot(
                        db,
                        day=day,
                        resource=resource,
                        queue_tag=queue_tag,
                        settings=queue_settings,
                    ),
                    # Codex round-7 P1: кабинет ОБЩЕЙ очереди тега — из
                    # реестра (default_cabinet; сиды 0059 держат NULL —
                    # канонического источника нет), НЕ из кабинета
                    # направившего врача в defaults: строка
                    # переиспользуется всеми пациентами тега/дня, а
                    # тикеты/уведомления читают cabinet_number очереди —
                    # первый создатель не должен уводить весь lab/ecg в
                    # свой кабинет. floor/building у реестра нет — NULL.
                    cabinet_number=resource.default_cabinet,
                    cabinet_floor=None,
                    cabinet_building=None,
                )
                db.add(daily_queue)
                try:
                    db.flush()
                except Exception as e:
                    # Codex round-24 P2: NO db.rollback() here — the same
                    # #3092 P1 contract as the doctor branch below: a full
                    # rollback erases the CALLER's uncommitted rows in this
                    # transaction (the morning pre-create loop's earlier
                    # iterations, a wizard cart's staged flushes), so a
                    # catch-and-continue caller would report success for
                    # rows that no longer exist. The failure PROPAGATES;
                    # catch-and-continue callers isolate the call in their
                    # own per-tag savepoint (morning_assignment does).
                    logger.error(
                        "Failed to create resource DailyQueue: day=%s, "
                        "queue_resource_id=%s, queue_tag=%s, error=%s",
                        day,
                        resource.id,
                        queue_tag,
                        e,
                    )
                    raise
                logger.info(
                    "Created resource DailyQueue id=%s day=%s resource=%s "
                    "queue_tag=%s",
                    daily_queue.id,
                    day,
                    resource.id,
                    queue_tag,
                )
                return daily_queue

        # ✅ SECURITY: Проверяем существование врача перед созданием очереди
        # SSOT: DailyQueue.specialist_id ссылается на Doctor.id
        doctor = db.query(Doctor).filter(Doctor.id == specialist_id).first()
        if not doctor:
            logger.error(
                f"Cannot create DailyQueue: Doctor with ID={specialist_id} does not exist"
            )
            raise ValueError(
                f"Врач с ID {specialist_id} не найден. Невозможно создать очередь."
            )
        # ✅ ИСПРАВЛЕНО: Используем doctor.id для specialist_id (ForeignKey на doctors.id)
        actual_specialist_id = doctor.id

        # RQ-14.a: serialize first arrivals for the same (day, specialist).
        # The select-then-INSERT below had no serialization and no UNIQUE
        # on (day, specialist_id, queue_tag) for doctor-owned rows (the
        # 0063 partial unique covers only the resource axis), so two
        # concurrent get_or_create calls forked TWO rows for one key
        # (E-033 pin). Transaction-scoped advisory lock — the loser blocks
        # here until the winner commits, then re-reads and reuses the
        # committed row (same pattern as the RQ-25.a.1 patient-identity
        # fix). The resource branch above is already serialized by
        # lock_registry_tag_creation. PostgreSQL-only: the SQLite
        # conftest tests skip this branch harmlessly.
        #
        # Lock-parity follow-up to the #3511 review: the key spelling
        # moved to queue_resource_routing (one SSOT shared with the four
        # legacy creation paths) — byte-identical identity, see
        # daily_queue_creation_lock_key.
        lock_daily_queue_creation(db, day, actual_specialist_id, queue_tag=queue_tag)

        # PR-26: ARCHITECTURE FIX — queue is owned by DOCTOR, not by queue_tag.
        #
        # Previous code searched by (day, queue_tag) IGNORING specialist_id,
        # which caused all doctors of the same specialty to share ONE queue.
        # This broke multi-doctor clinics: second cardiologist got 403 when
        # calling patients from a queue owned by the first cardiologist.
        #
        # New logic: search by (day, specialist_id) first.
        # queue_tag is still stored for routing/display but does NOT
        # override the per-doctor ownership.
        query = db.query(DailyQueue).filter(
            DailyQueue.day == day,
            DailyQueue.specialist_id == actual_specialist_id,
            DailyQueue.active == True,
        )
        if queue_tag:
            query = query.filter(DailyQueue.queue_tag == queue_tag)
        daily_queue = query.first()
        if daily_queue:
            return daily_queue

        # Per-doctor single-queue contract (PR-26 text made effective): a
        # doctor owns ONE active queue per day. The exact-tag lookup above
        # misses when another writer (wizard cart, online join, batch)
        # already opened this doctor's queue under a different tag
        # spelling ("cardio" vs "cardiology", "dermatology" vs
        # "procedures"). Reusing the doctor's existing active queue of
        # the day keeps the owner axis singular instead of forking
        # parallel tag queues for one doctor — two queues meant two
        # numbering sequences and the same patient holding two numbers
        # in one doctor's worklist. The existing row's queue_tag stays
        # the routing/display metadata of the first writer and does NOT
        # override per-doctor ownership. Pre-existing parallel queues
        # keep their committed entries; only NEW resolutions converge.
        # The advisory lock above serializes (day, specialist) creators,
        # so this read cannot race a concurrent doctor-queue insert.
        if queue_tag and reuse_other_doctor_tags:
            doctor_day_queue = (
                db.query(DailyQueue)
                .filter(
                    DailyQueue.day == day,
                    DailyQueue.specialist_id == actual_specialist_id,
                    DailyQueue.active == True,
                )
                .order_by(DailyQueue.id.asc())
                .first()
            )
            if doctor_day_queue is not None:
                return doctor_day_queue

        # Fallback: if no queue exists for this specific doctor on this day,
        # check if there's an active queue for the same queue_tag+day that
        # belongs to a DIFFERENT doctor (legacy shared-queue scenario).
        # We do NOT reuse it — we create a new per-doctor queue instead.
        # This is the correct behavior: each doctor has their own queue.

        settings = self._load_queue_settings(db)
        daily_queue = DailyQueue(
            day=day,
            specialist_id=actual_specialist_id,  # ✅ Используем doctor.id для ForeignKey
            queue_tag=queue_tag,
            active=True,
            max_online_entries=defaults.get("max_online_entries"),
            # RQ-13.b (D-06, E-039): снимок эффективного стартового номера
            # дня (владелец → клиника) — живые настройки не сдвигают день.
            **daily_queue_creation_snapshot(
                db,
                day=day,
                doctor=doctor,
                queue_tag=queue_tag,
                settings=settings,
            ),
            cabinet_number=defaults.get("cabinet_number"),
            cabinet_floor=defaults.get("cabinet_floor"),
            cabinet_building=defaults.get("cabinet_building"),
        )
        db.add(daily_queue)
        try:
            db.flush()
            logger.info(
                "Created DailyQueue id=%s day=%s specialist=%s queue_tag=%s",
                daily_queue.id,
                day,
                actual_specialist_id,
                queue_tag,
            )
            return daily_queue
        except Exception as e:
            # Codex R3 #3092 (P1): a full db.rollback() here erased the
            # CALLER's uncommitted rows in the same transaction (the atomic
            # registrar cart stages visits/invoice flush-but-uncommitted),
            # so the wizard endpoint could commit "success" for rows that no
            # longer existed — phantom 200 with dead IDs. The two available
            # isolation mechanisms both fail their constraints: a session-
            # level savepoint (begin_nested) breaks the savepoint-isolated
            # test fixture (P2-1b warned exactly this — verified A/B), and a
            # rollback is the poison itself. The failure therefore simply
            # PROPAGATES: the session is unusable for further writes, no
            # caller can commit a half-dead transaction, and the client
            # retries with the idempotency key. Catch-and-continue callers
            # (morning-assignment pre-create loop) clean their own session
            # where a rollback is safe.
            logger.error(
                f"Failed to create DailyQueue: day={day}, specialist_id={actual_specialist_id}, "
                f"queue_tag={queue_tag}, error={e}"
            )
            raise

    @queue_settings_command
    def get_next_queue_number(
        self,
        db: Session,
        *,
        daily_queue: DailyQueue | None = None,
        queue_id: int | None = None,
        default_start: int | None = None,
        queue_tag: str | None = None,
        scope: str = "per_queue",
        live_numbering: bool = False,
    ) -> int:
        """
        Возвращает следующий номер в очереди.

        Args:
            daily_queue: уже загруженная очередь (предпочтительно)
            queue_id: если очередь не загружена, можно передать её ID
            default_start: стартовое значение, если в daily_queue отсутствует start_number
            queue_tag: используется для выбора дефолтного стартового номера из настроек
            scope: 'per_queue' (по умолчанию) или 'global' для глобального счётчика
        """
        if scope not in {"per_queue", "global"}:
            raise QueueValidationError("scope must be 'per_queue' or 'global'")

        settings = self._load_queue_settings(db)
        start_numbers = settings.get("start_numbers", {})

        fallback_start = default_start
        if fallback_start is None:
            # RQ-13.b: снимок дня (0067) СТАРШЕ живого реестра — при
            # наличии снапшота живое значение реестра игнорируется
            # (D-06: «новые настройки не меняют ... текущего дня»).
            if daily_queue is not None and getattr(daily_queue, "start_number", None):
                fallback_start = int(daily_queue.start_number)
            elif daily_queue is not None and daily_queue.queue_resource_id:
                # QD-2C: ресурсная очередь стартует с нумерации реестра
                # (QueueResource.start_number_online — сиды 0059 перенесли
                # LIVE-значения синтетика, до QD-2E значения совпадают)
                resource = db.get(QueueResource, daily_queue.queue_resource_id)
                if resource is not None and resource.start_number_online:
                    fallback_start = int(resource.start_number_online)
        if fallback_start is None:
            tag_key = queue_tag or "default"
            fallback_start = start_numbers.get(
                tag_key, self.SPECIALTY_START_NUMBERS.get(tag_key, 1)
            )

        if fallback_start is None:
            fallback_start = self.SPECIALTY_START_NUMBERS.get("default", 1)

        if scope == "global":
            max_number = db.query(func.max(OnlineQueueEntry.number)).scalar() or 0
            max_number = max(max_number, self._last_transferred_ticket(db, None))
            return max(max_number + 1, fallback_start)

        if daily_queue is None:
            if queue_id is None:
                raise QueueValidationError("daily_queue or queue_id must be provided")
            daily_queue = (
                db.query(DailyQueue)
                .filter(DailyQueue.id == queue_id)
                .with_for_update()
                .first()
            )
            if not daily_queue:
                raise QueueNotFoundError(f"DailyQueue {queue_id} not found")
        else:
            # RQ-14.a: an already-loaded daily_queue used to skip the row
            # lock entirely — every live writer (QR join, desk wizard,
            # crud, batch, visit confirmation) passes one, so two
            # concurrent writers read the same MAX(number) and committed
            # the SAME number (E-033 pin). Take the same FOR UPDATE row
            # lock the queue_id branch takes: all writers of one queue
            # serialize from the max-read until the caller's commit, so
            # the next writer re-reads a fresh snapshot (READ COMMITTED)
            # after the previous number landed. Per-queue scope only —
            # numbers may still repeat ACROSS queues.
            locked_id = db.execute(
                select(DailyQueue.id)
                .where(DailyQueue.id == daily_queue.id)
                .with_for_update()
            ).scalar_one_or_none()
            # A stale or RLS-filtered queue can yield no row and take no lock.
            if locked_id is None:
                raise QueueNotFoundError(f"DailyQueue {daily_queue.id} not found")

        if live_numbering:
            # Bare historical "online" rows can be morning QR entries.
            # Do not infer remote reservations from that ambiguous source.
            # A still-waiting, never-called confirmation may reserve a slot
            # ahead of the live sequence, but no existing number is reused.
            occupied_numbers: set[int] = set()
            last_issued = 0
            for number, source, status, called_at in db.execute(
                select(
                    OnlineQueueEntry.number,
                    OnlineQueueEntry.source,
                    OnlineQueueEntry.status,
                    OnlineQueueEntry.called_at,
                ).where(
                    OnlineQueueEntry.queue_id == daily_queue.id,
                    OnlineQueueEntry.number >= 1,
                )
            ):
                occupied_numbers.add(number)
                if not (
                    source == "confirmation"
                    and status == "waiting"
                    and called_at is None
                ):
                    last_issued = max(last_issued, number)

            if daily_queue.specialist_id is not None:
                last_issued = max(
                    last_issued, self._last_transferred_ticket(db, daily_queue.id)
                )
            candidate = last_issued + 1
            while candidate in occupied_numbers:
                candidate += 1
            return candidate

        return self.calculate_next_number(db, daily_queue)

    @queue_settings_command
    def assign_queue_token(
        self,
        db: Session,
        *,
        specialist_id: int | None,
        department: str | None,
        generated_by_user_id: int | None,
        target_date: date | None = None,
        expires_hours: int = 24,
        is_clinic_wide: bool = False,
        queue_tag: str | None = None,
        commit: bool = True,
        morning: bool = False,
    ) -> tuple[str, dict[str, Any]]:
        """
        Создаёт QR-токен для очереди и возвращает его вместе с метаданными.
        """
        queue_settings = self._load_queue_settings(db)
        timezone = ZoneInfo(queue_settings.get("timezone", "Asia/Tashkent"))
        now_local = _now(timezone)

        day = target_date
        if day is None:
            cutoff_hour = queue_settings.get("queue_qr_cutoff_hour", 9)
            day = now_local.date()
            if now_local.hour >= int(cutoff_hour):
                day += timedelta(days=1)

        doctor: Doctor | None = None
        daily_queue: DailyQueue | None = None
        doctor_id: int | None = None

        if not is_clinic_wide:
            if specialist_id is None:
                raise QueueValidationError("specialist_id is required for QR токена")

            doctor = (
                db.query(Doctor)
                .filter(
                    or_(
                        Doctor.id == specialist_id,
                    ),
                    Doctor.active.is_(True),
                )
                .first()
            )
            if not doctor:
                raise QueueValidationError(
                    f"Doctor {specialist_id} not found or inactive"
                )
            doctor_id = doctor.id

            daily_queue = self.get_or_create_daily_queue(
                db,
                day=day,
                specialist_id=doctor.id,
                queue_tag=queue_tag or doctor.specialty,
                defaults={
                    "start_number": queue_settings.get("start_numbers", {}).get(
                        doctor.specialty or "default", 1
                    ),
                    "max_online_entries": queue_settings.get("max_per_day", {}).get(
                        doctor.specialty or "default", 15
                    ),
                },
            )

        expires_minutes = self._bounded_queue_token_ttl_minutes(expires_hours)
        expires_at = now_local + timedelta(minutes=expires_minutes)

        token_value = secrets.token_urlsafe(32)
        if morning:
            # Private, short-lived and minted only by a verified poster scan.
            morning_qr.require_open_day(day)
            token_value = morning_qr.SESSION_PREFIX + token_value
        queue_token = QueueToken(
            token=token_value,
            day=day,
            specialist_id=doctor_id if not is_clinic_wide else None,
            department=department or (doctor.specialty if doctor else None),
            is_clinic_wide=is_clinic_wide,
            generated_by_user_id=generated_by_user_id,
            expires_at=expires_at,
            active=True,
        )
        db.add(queue_token)
        if commit:
            db.commit()
            db.refresh(queue_token)
        else:
            db.flush()

        current_count = 0
        max_slots = queue_settings.get("max_per_day", {}).get(
            (doctor.specialty if doctor else "clinic"),
            queue_settings.get("default_max_slots", 15),
        )
        if daily_queue:
            current_count = (
                db.query(OnlineQueueEntry)
                .filter(OnlineQueueEntry.queue_id == daily_queue.id)
                .count()
            )
            if daily_queue.max_online_entries:
                max_slots = daily_queue.max_online_entries

        specialist_name = None
        if doctor and doctor.user:
            specialist_name = doctor.user.full_name or doctor.user.username

        # QD-2C (Codex round-12 P2): поверхность = ресурсная очередь —
        # владелец/кабинет QR-метаданных с оси ресурса (реестр), а не с
        # синтетика: иначе /online-queue/qrcode и /registrar/generate-qr
        # рекламируют устаревший/отсутствующий кабинет при живом
        # реестровом назначении
        cabinet = getattr(doctor, "cabinet", None) if doctor else None
        if daily_queue is not None and daily_queue.queue_resource_id is not None:
            resource = daily_queue.queue_resource
            specialist_name = (
                resource.display_name if resource is not None else "Ресурс очереди"
            )
            cabinet = daily_queue.cabinet_number or (
                resource.default_cabinet if resource is not None else None
            )

        admission_window = online_admission_window(
            daily_queue=daily_queue,
            settings=queue_settings,
        )

        metadata = {
            "day": day,
            "queue_id": daily_queue.id if daily_queue else None,
            "specialist_name": specialist_name
            or ("Все специалисты" if is_clinic_wide else None),
            "specialty": doctor.specialty if doctor else "clinic",
            "cabinet": cabinet,
            "start_time": admission_window.start_time.strftime("%H:%M"),
            "end_time": (
                admission_window.end_time.strftime("%H:%M")
                if admission_window.end_time is not None
                else None
            ),
            "policy_version": admission_window.policy_version,
            "max_slots": max_slots,
            "current_count": current_count,
            "expires_at": queue_token.expires_at,
            "ttl_minutes": expires_minutes,
            "is_clinic_wide": is_clinic_wide,
        }

        return token_value, metadata

    @queue_settings_command
    def validate_queue_token(
        self, db: Session, token: str
    ) -> tuple[QueueToken, dict[str, Any]]:
        queue_token = db.query(QueueToken).filter(QueueToken.token == token).first()
        if not queue_token:
            raise QueueValidationError("Неверный или истёкший QR токен")

        if not queue_token.active:
            raise QueueValidationError("QR токен деактивирован")

        queue_settings = self._load_queue_settings(db)
        timezone = ZoneInfo(queue_settings.get("timezone", "Asia/Tashkent"))
        now_local = _now(timezone)

        expires_cmp = queue_token.expires_at
        if expires_cmp:
            if expires_cmp.tzinfo is None:
                expires_cmp = expires_cmp.replace(tzinfo=timezone)
            if expires_cmp <= now_local:
                raise QueueValidationError("Срок действия QR токена истёк")

        daily_queue: DailyQueue | None = None
        if not queue_token.is_clinic_wide and queue_token.specialist_id:
            # ✅ ИСПРАВЛЕНО: DailyQueue.specialist_id ссылается на doctors.id,
            # а не на users.id. queue_token.specialist_id уже содержит doctor.id
            daily_queue = (
                db.query(DailyQueue)
                .filter(
                    DailyQueue.day == queue_token.day,
                    DailyQueue.specialist_id == queue_token.specialist_id,
                )
                .first()
            )
            # QD-2C (Codex round-2 P1): очередь тега реестра может быть
            # resource-owned (specialist NULL) — токен по-прежнему
            # именует тег через specialty синтетика: резолвим (day, tag)-
            # поверхность, иначе валидация токена отвергала живую очередь.
            # Codex round-5 P1: НЕАКТИВНАЯ легаси-строка не должна
            # затенять живую ресурсную поверхность — lookup без active-
            # предиката возвращал выключенную очередь.
            daily_queue = queue_resource_routing.prefer_registry_surface(
                db, daily_queue, queue_token.day, queue_token.specialist_id
            )
            if not daily_queue:
                raise QueueNotFoundError(
                    "Очередь ещё не создана для выбранного специалиста"
                )

            # A staff-issued legacy token may outlive a department/profile
            # change. Re-check the current profile binding here, at token
            # validation time. Tags that never had a QueueProfile retain
            # their legacy resource-token behavior; a configured profile
            # that is now archived, parent-off, dangling, or conflicting
            # cannot be bypassed by an already-issued token.
            specialist = queue_token.specialist or (
                db.query(Doctor).filter(Doctor.id == queue_token.specialist_id).first()
            )
            if specialist is not None:
                profile_candidates = self._get_qr_profile_candidates_for_tag(
                    db,
                    daily_queue.queue_tag,
                    prefer_exact_key=(
                        getattr(daily_queue, "queue_resource_id", None) is None
                    ),
                )
                if not profile_candidates:
                    profile_candidates = self._get_qr_profile_candidates_for_doctor(
                        db, specialist
                    )
                if profile_candidates:
                    from app.services.queue_profile_availability import (
                        load_queue_profile_availability,
                    )

                    availability_by_profile = load_queue_profile_availability(
                        db, profile_candidates
                    )
                    if not self._qr_profile_candidates_are_unambiguous(
                        profile_candidates,
                        db,
                        availability_by_profile,
                        route_queue_tag=(
                            daily_queue.queue_tag
                            if daily_queue.queue_resource_id is not None
                            else None
                        ),
                        day=daily_queue.day,
                    ):
                        raise QueueValidationError(
                            "Специалист недоступен для QR-записи"
                        )

        # QD-2C (Codex round-18 P2): токен резолвится в ресурсную очередь —
        # владелец/кабинет join-метаданных с оси ресурса (реестр): публичный
        # экран QueueJoin и join-ответы показывают registry-назначение, а не
        # «Врач ID ...» синтетика 0055 (без full_name) с null-кабинетом;
        # врач-токены байт-идентичны (cabinet в метаданных отсутствовал и
        # раньше — get() отдавал None)
        specialist_name = (
            queue_token.specialist.user.full_name
            if queue_token.specialist
            and queue_token.specialist.user
            and queue_token.specialist.user.full_name
            else None
        )
        cabinet = None
        if daily_queue is not None and daily_queue.queue_resource_id is not None:
            resource = daily_queue.queue_resource
            specialist_name = (
                resource.display_name if resource is not None else "Ресурс очереди"
            )
            cabinet = daily_queue.cabinet_number or (
                resource.default_cabinet if resource is not None else None
            )

        metadata = {
            "day": queue_token.day,
            "expires_at": expires_cmp,
            "timezone": timezone,
            "daily_queue": daily_queue,
            "is_clinic_wide": queue_token.is_clinic_wide,
            "department": queue_token.department,
            "specialist_name": specialist_name,
            "cabinet": cabinet,
        }
        return queue_token, metadata

    @staticmethod
    def _pick_least_loaded_doctor(
        db: Session,
        doctors: list[Doctor],
        day,
        queue_tag: str | None = None,
        settings: dict[str, Any] | None = None,
        morning: bool = False,
    ) -> Doctor | None:
        """D-2 least-loaded routing: pick the doctor with the shortest
        ACTIVE queue (waiting+called entries) for ``day``; ties break to
        the lowest ``Doctor.id`` so the choice is deterministic.

        ``doctors`` are assumed already filtered to active/eligible rows.
        Doctors without a DailyQueue for the day have load 0 — a fresh
        doctor wins over an already loaded one, and equal loads keep the
        historical lowest-id preference.

        Codex round-1 P1 (bookable-state routing): a doctor whose own
        queue can no longer accept an online entry for ``day`` — reception
        already opened (``opened_at`` set), the per-queue online cap
        reached, or (for same-day joins) the 07:00 online window not yet
        reached — is NOT routed to while another candidate remains
        bookable. Otherwise the later ``check_queue_time_window`` /
        ``check_queue_limits`` validation rejected the WHOLE
        specialty-wide join even though a sibling doctor still accepted
        patients. Ranking happens over the bookable subset first; when NO
        candidate is bookable the original least-loaded pick stands, so
        the precise downstream error (opened reception / limit reached /
        window not open yet) surfaces unchanged.
        """
        if not doctors:
            return None
        if len(doctors) == 1:
            return doctors[0]

        doctor_ids = [d.id for d in doctors]
        load_query = (
            db.query(
                DailyQueue.specialist_id,
                func.count(OnlineQueueEntry.id),
            )
            .join(
                OnlineQueueEntry,
                OnlineQueueEntry.queue_id == DailyQueue.id,
            )
            .filter(
                DailyQueue.day == day,
                DailyQueue.specialist_id.in_(doctor_ids),
                # Codex round-2 P2: only ACTIVE queues carry live load —
                # historical same-day entries in an inactive queue (the row
                # the join would NOT use — get_or_create_daily_queue filters
                # active) must not inflate a doctor's ranking.
                DailyQueue.active.is_(True),
                OnlineQueueEntry.status.in_(["waiting", "called"]),
            )
        )
        if queue_tag:
            # Codex round-3 P2: the join targets the (day, doctor, TAG) row
            # — a doctor's entries under OTHER tags (e.g. a legacy
            # 'dentistry' queue) must not make their empty target-tag queue
            # look loaded.
            load_query = load_query.filter(DailyQueue.queue_tag == queue_tag)
        load_rows = load_query.group_by(DailyQueue.specialist_id).all()
        active_loads = dict(load_rows)

        # Codex round-1 P1: rank BOOKABLE doctors first (see docstring).
        unbookable_ids = _unbookable_doctor_ids(
            db, doctors, day, queue_tag, settings=settings, morning=morning
        )
        candidates = [d for d in doctors if d.id not in unbookable_ids]
        if not candidates:
            # Nobody bookable: keep the legacy least-loaded pick so the
            # downstream window/limit validation produces its precise,
            # actionable message for the patient instead of a generic one.
            candidates = doctors
        return min(candidates, key=lambda d: (active_loads.get(d.id, 0), d.id))

    # RQ-16.d: the reserved department PREFIX of a direction-scoped
    # token minted by the public-address start. Legacy tokens never carry
    # it (admin clinic-wide tokens historically carry "clinic" or a raw
    # specialty), so the session binding below can never misfire on them.
    PUBLIC_ADDRESS_DEPARTMENT_PREFIX = "qdir:"

    # The ``clinic`` key is the clinic-wide QR sentinel — a direction
    # token minted with department == "clinic" would be indistinguishable
    # from a legacy admin clinic token and the session binding could not
    # be enforced.
    PUBLIC_ADDRESS_FORBIDDEN_KEYS = frozenset({"clinic"})

    def direction_resolves_to_bookable_surface(self, db: Session, profile) -> bool:
        """RQ-16.d read-only eligibility probe (E-055 §8: "canonical
        eligibility/resolution allows booking").

        Consumes the SAME primitives the join path uses — the registry-
        backed resource surface first (QD-2C tag-first), then the canonical
        owner-eligibility doctor filter (active Doctor, completed specialty,
        active owner with a doctor-family role, decision #13) — and answers
        ONE question: can this direction resolve to a concrete bookable
        owner at all? No routing decision and no queue mutation happens
        here; the join itself (``join_queue_with_token``) keeps every
        routing rule and enforces time windows / limits at booking time.
        """
        from app.crud.clinic import clinic_today

        return (
            self.qr_profile_publication_conflict(db, profile, day=clinic_today(db))
            is None
        )

    def provision_public_address(self, db: Session, *, profile):
        """RQ-16.d provision/enable of the permanent public address
        (E-055 §3): the code is generated by the server ONCE and persisted
        forever. Idempotent: an existing active (retired_at IS NULL) row is
        returned unchanged (archive/reactivate cycles keep the SAME
        address, E-055 §7). On the astronomically unlikely global-UNIQUE
        collision the loop retries with a FRESH code (E-055 §11); the
        savepoint keeps a failed insert from poisoning the outer
        transaction. Rotation/revoke is a separate future workstream
        (E-055 §6) — nothing here retires an address.

        Returns ``(row, created)``.
        """
        from app.crud.queue_owner_invariant import lock_profile_link_scopes
        from app.models.queue_direction_public_address import (
            QueueDirectionPublicAddress,
        )
        from app.models.queue_profile import QueueProfile

        # Rebinding takes these same transaction-scoped owner-config locks
        # before locking the profile row. This gives address creation the
        # same serialization boundary as other profile links; if a rebind
        # wins while this writer waits, reject the stale provisioning
        # attempt before inserting the address.
        lock_profile_link_scopes(
            db,
            queue_tags=[profile.key, *(profile.queue_tags or [])],
            department_keys=[profile.department_key],
        )

        # Binding updates take the same row lock before checking usage. This
        # makes address creation and binding mutation linearizable: whichever
        # operation obtains the profile lock first commits before the other
        # checks its dependencies.
        locked_profile = (
            db.query(QueueProfile)
            .filter(QueueProfile.id == profile.id)
            .with_for_update()
            .populate_existing()
            .first()
        )
        if locked_profile is None:
            raise QueueValidationError("Направление больше не существует")
        profile = locked_profile

        existing = (
            db.query(QueueDirectionPublicAddress)
            .filter(
                QueueDirectionPublicAddress.queue_profile_id == profile.id,
                QueueDirectionPublicAddress.retired_at.is_(None),
            )
            .first()
        )
        if existing is not None:
            return existing, False

        last_error: IntegrityError | None = None
        for _ in range(8):
            code = generate_public_code()
            try:
                with db.begin_nested():
                    row = QueueDirectionPublicAddress(
                        queue_profile_id=profile.id,
                        public_code=code,
                    )
                    db.add(row)
                    db.flush()
            except IntegrityError as exc:
                # The nested transaction has rolled back the failed insert.
                # Keep the outer transaction and profile lock alive while
                # checking idempotency and retrying a burned global code.
                winner = (
                    db.query(QueueDirectionPublicAddress)
                    .filter(
                        QueueDirectionPublicAddress.queue_profile_id == profile.id,
                        QueueDirectionPublicAddress.retired_at.is_(None),
                    )
                    .first()
                )
                if winner is not None:
                    return winner, False
                last_error = exc
                continue
            db.commit()
            db.refresh(row)
            return row, True
        raise QueueValidationError(
            "Не удалось сгенерировать уникальный публичный код направления"
        ) from last_error

    # ------------------------------------------------------------------
    # Round-6 (PR #3362 review, P1-2): canonical multi-tag lock order for
    # multi-specialist join batches. The batch pre-resolves every
    # selection's tag-claim scope READ-ONLY and pre-acquires the scopes
    # in sorted (day, queue_tag) order BEFORE the first write — the same
    # restore-of-order the registrar cart performs with
    # ``prelock_cart_tag_claim_scopes`` (QD-2E P1). Transaction-scoped
    # advisory locks are idempotent while held, so the re-acquisition
    # inside the allocations below stays free.
    # ------------------------------------------------------------------

    @queue_settings_command
    def resolve_join_batch_tag_targets(
        self,
        db: Session,
        *,
        token_str: str,
        specialist_ids: list[int],
        specialist_entity_types: list[str] | None = None,
    ) -> dict[int, str]:
        """Map each selection index to its tag-claim scope tag, read-only.

        Mirrors EXACTLY the tag resolution ``join_queue_with_token``
        performs per selection (profile → expanded tags → first registry
        resource surface, else the profile key; untyped → the doctor's
        QR-visible profile key; non-clinic-wide token → its own queue's
        tag) so the pre-locks below cover every scope the batch will
        claim. Selections whose target cannot be resolved (invisible
        profile, ghost doctor, ...) are OMITTED — the allocation loop
        reports their real error; pre-locking them is pointless.
        """
        token_obj, token_meta = self.validate_queue_token(db, token_str)
        day = token_meta.get("day") or token_obj.day
        if day is None:
            return {}

        if not token_obj.is_clinic_wide:
            daily_queue = token_meta.get("daily_queue")
            queue_tag = daily_queue.queue_tag if daily_queue is not None else None
            if not queue_tag:
                return {}
            return dict.fromkeys(range(len(specialist_ids)), queue_tag)

        targets: dict[int, str] = {}
        from app.models.queue_profile import QueueProfile
        from app.services.queue_profile_availability import (
            load_queue_profile_availability,
        )

        profile_selection_ids: set[int] = set()
        doctor_selection_ids: set[int] = set()
        for index, specialist_id in enumerate(specialist_ids):
            specialist_type = (
                str(specialist_entity_types[index]).strip().lower()
                if specialist_entity_types is not None
                and index < len(specialist_entity_types)
                else None
            )
            if specialist_type == "profile":
                profile_selection_ids.add(specialist_id)
            elif specialist_type in (None, "doctor"):
                doctor_selection_ids.add(specialist_id)

        if doctor_selection_ids:
            profile_rows = db.query(QueueProfile).all()
        elif profile_selection_ids:
            profile_rows = (
                db.query(QueueProfile)
                .filter(QueueProfile.id.in_(sorted(profile_selection_ids)))
                .all()
            )
        else:
            profile_rows = []
        profiles_by_id = {profile.id: profile for profile in profile_rows}
        availability_by_profile = load_queue_profile_availability(db, profile_rows)
        doctors_by_id: dict[int, Doctor] = {}
        if doctor_selection_ids:
            eligible_doctors = (
                db.query(Doctor)
                .join(User, Doctor.user_id == User.id)
                .filter(
                    Doctor.active.is_(True),
                    Doctor.id.in_(sorted(doctor_selection_ids)),
                    *qr_doctor_owner_eligibility_filters(),
                )
                .all()
            )
            doctors_by_id = {doctor.id: doctor for doctor in eligible_doctors}

        for index, specialist_id in enumerate(specialist_ids):
            specialist_type = (
                str(specialist_entity_types[index]).strip().lower()
                if specialist_entity_types is not None
                and index < len(specialist_entity_types)
                else None
            )
            try:
                if not token_obj.is_clinic_wide:
                    continue
                if specialist_type == "profile":
                    queue_profile = profiles_by_id.get(specialist_id)
                    if queue_profile is None or not self._is_qr_visible_profile(
                        queue_profile,
                        db,
                        availability=availability_by_profile[queue_profile],
                    ):
                        continue
                    tag = self._qr_profile_resource_tag(db, queue_profile, day)
                    tag = tag or queue_profile.key
                    if tag and self._qr_profile_target_is_unambiguous(
                        db, tag, queue_profile, day=day
                    ):
                        targets[index] = tag
                    continue
                if specialist_type in (None, "doctor"):
                    doctor = doctors_by_id.get(specialist_id)
                    if not doctor or is_doctor_profile_incomplete(doctor.specialty):
                        continue
                    qr_profile = self._get_qr_visible_profile_for_doctor(
                        db,
                        doctor,
                        profiles=profile_rows,
                        availability_by_profile=availability_by_profile,
                    )
                    if qr_profile is None:
                        continue
                    targets[index] = qr_profile.key
            except Exception:  # noqa: BLE001 — one bad selection never
                # blocks the pre-lock of the resolvable ones; the
                # allocation loop surfaces the true error for it.
                continue
        return targets

    @queue_settings_command
    def prelock_join_batch_tag_scopes(
        self,
        db: Session,
        *,
        lock_targets: dict[int, str],
        day: date | None = None,
        token_str: str | None = None,
    ) -> None:
        """Acquire every distinct (day, tag) claim scope, sorted.

        The canonical order from ``lock_queue_tag_claim_scope`` (QD-2E
        P1): the lock is transaction-scoped and idempotent while held, so
        taking a scope here and re-taking it through the claim
        coordinator inside the same transaction is free, while an
        inverted order across concurrent transactions can deadlock
        PostgreSQL.
        """
        if not lock_targets:
            return
        resolved_day = day
        if resolved_day is None:
            if not token_str:
                return
            token_obj, token_meta = self.validate_queue_token(db, token_str)
            resolved_day = token_meta.get("day") or token_obj.day
        if resolved_day is None:
            return
        for queue_tag in sorted(set(lock_targets.values())):
            lock_queue_tag_claim_scope(db, queue_tag, resolved_day)

    @queue_settings_command
    def join_queue_with_token(
        self,
        db: Session,
        *,
        token_str: str,
        patient_name: str,
        phone: str | None = None,
        telegram_id: int | None = None,
        specialist_id_override: int | None = None,
        specialist_type: str | None = None,
        patient_id: int | None = None,
        source: str = "online",
        commit: bool = True,
    ) -> dict[str, Any]:
        """
        Единая точка входа для присоединения к очереди через QR-токен.

        Round-5 (PR #3362 review, P1-2): ``commit=False`` lets the
        join-session complete flow run the allocation INSIDE its own
        single transaction boundary (claim → patient → entry → outcome →
        joined status → one commit). Default stays True — every other
        caller keeps the historical commit-on-return semantics.

        Returns:
            dict с полями entry, duplicate, specialist_name и т.д.
        """
        token_obj, token_meta = self.validate_queue_token(db, token_str)
        morning = token_str.startswith(morning_qr.SESSION_PREFIX)
        queue_settings = self._load_queue_settings(db)

        day = token_meta.get("day") or token_obj.day
        daily_queue: DailyQueue | None = token_meta.get("daily_queue")
        specialist_name = token_meta.get("specialist_name")
        cabinet = token_meta.get("cabinet")
        queue_tag = daily_queue.queue_tag if daily_queue is not None else None
        resolved_claim_entry: OnlineQueueEntry | None = None

        # Поддержка общего QR (clinic-wide)
        if token_obj.is_clinic_wide:
            if specialist_id_override is None:
                raise QueueValidationError("Выберите специалиста для записи")

            # RQ-09.b (D-01 APPROVED 2026-09-15): Doctor.id,
            # QueueResource.id и QueueProfile.id — разные пространства; тип
            # выбора передаётся ЯВНО и никогда не выводится из совпадения
            # числового ID. Удалённый probe ``QueueProfile.id ==
            # specialist_id_override`` молча переадресовывал выбранного
            # пациентом врача на профильный маршрут (least-loaded /
            # ресурс-поверхность), когда малый QueueProfile.id совпадал с
            # переданным Doctor.id. Нетипизированный payload означает
            # выбор ВРАЧА: публичная подборка (selectable_specialists)
            # испускает только Doctor.id; профильный выбор остаётся
            # доступным только при явно переданном типе "profile".
            if specialist_type is not None:
                specialist_type = str(specialist_type).strip().lower()
            if specialist_type == "profile":
                from app.models.queue_profile import QueueProfile

                queue_profile = (
                    db.query(QueueProfile)
                    .filter(QueueProfile.id == specialist_id_override)
                    .first()
                )
                if queue_profile is None or not self._is_qr_visible_profile(
                    queue_profile, db
                ):
                    raise QueueValidationError("Специалист недоступен для QR-записи")
            elif specialist_type in (None, "doctor"):
                queue_profile = None
            else:
                raise QueueValidationError("Недопустимый тип специалиста")

            # RQ-16.d (E-055 §9): a session opened through the permanent
            # public address of a direction is scoped to THAT direction for
            # its whole short life. The minted token carries the
            # reserved-prefixed direction key in ``department``
            # (PUBLIC_ADDRESS_DEPARTMENT_PREFIX) — legacy tokens never
            # carry the prefix, so only direction sessions are narrowed:
            # they can only complete for the typed profile selection of
            # their own direction — never for another direction and never
            # for an untyped/doctor choice.
            _public_department = token_obj.department or ""
            _direction_scoped = bool(
                token_obj.is_clinic_wide
                and _public_department.startswith(self.PUBLIC_ADDRESS_DEPARTMENT_PREFIX)
            )
            if _direction_scoped and (
                queue_profile is None
                or queue_profile.key
                != _public_department.removeprefix(
                    self.PUBLIC_ADDRESS_DEPARTMENT_PREFIX
                )
            ):
                raise QueueValidationError(
                    "Сессия ограничена направлением постоянного адреса"
                )

            if queue_profile:
                # ⭐ Это QueueProfile.id - ищем врача по specialty, соответствующему профилю
                # QueueProfile.key - это "cardiology", "dermatology", etc.
                # QueueProfile.queue_tags - это список возможных doctor.specialty значений
                profile_key = queue_profile.key
                # D-1 canonical vocabulary: expand queue_tags with every
                # dental-family spelling, so a canonical "dentistry"
                # doctor is visible to the stomatology profile even when
                # its stored tags predate migration 0049.
                queue_tags = expand_queue_tags(
                    queue_profile.queue_tags or [profile_key]
                )

                # QD-2C (Codex round-19 P1): a registry-backed profile tag
                # routes onto the RESOURCE surface BEFORE doctor selection.
                # The seeded lab/ECG profiles' only owners are the 0055
                # synthetic Doctors, and 0057 moved them to the internal
                # 'Resource' role — the eligible-doctor query below
                # (DOCTOR_ROLE_SPELLINGS) returns [] for a clinic without
                # real lab/ECG doctors, so the clinic-wide QR join failed
                # with «Нет активных врачей» even though the registry row
                # (0059) is ACTIVE. The FIRST profile tag with a registry
                # surface wins (deactivation-proof, round-3 P1: an existing
                # resource-owned (day, tag) queue routes even when the row
                # was deactivated mid-day): the (day, tag) resource queue is
                # the ONE surface every other writer (wizard, batch, morning
                # pre-create, GQL joinQueue) uses — routing through doctor
                # selection here would fork a parallel legacy queue and
                # re-create the split-queue incident class.
                resource_tag = self._qr_profile_resource_tag(db, queue_profile, day)
                if specialist_type == "profile":
                    target_conflict = self.qr_profile_publication_conflict(
                        db,
                        queue_profile,
                        day=day,
                        lock_parent_rows=True,
                    )
                    if target_conflict:
                        message = (
                            "Профиль направления неоднозначен для QR-записи"
                            if target_conflict
                            in {
                                "mixed_direction_targets",
                                "ambiguous_profile_target",
                            }
                            else "Профиль направления недоступен для QR-записи"
                        )
                        raise QueueValidationError(message)
                if resource_tag is not None:
                    tag_claim = _lock_and_resolve_tag_claim(
                        db,
                        day=day,
                        queue_tag=resource_tag,
                        patient_id=patient_id,
                        phone=phone,
                        telegram_id=telegram_id,
                        patient_name=patient_name,
                    )
                    queue_tag = resource_tag
                    if tag_claim is not None:
                        expected_surface = (
                            queue_resource_routing.tag_routes_to_resource(
                                db, resource_tag, day
                            )
                        )
                        expected_resource = queue_resource_routing.resolve_tag_resource(
                            db, resource_tag
                        )
                        expected_resource_id = (
                            expected_surface.queue_resource_id
                            if expected_surface is not None
                            else (
                                expected_resource.id
                                if expected_resource is not None
                                else None
                            )
                        )
                        claim_queue = tag_claim.daily_queue
                        if (
                            expected_resource_id is None
                            or claim_queue.specialist_id is not None
                            or claim_queue.queue_resource_id != expected_resource_id
                        ):
                            _raise_cross_owner_claim_conflict()
                        daily_queue = claim_queue
                        resolved_claim_entry = tag_claim.entry
                    else:
                        daily_queue = self.get_or_create_daily_queue(
                            db,
                            day=day,
                            specialist_id=None,
                            queue_tag=resource_tag,
                        )
                    # Round-18 pattern (validate_queue_token): the join
                    # metadata advertises the REGISTRY owner — display_name
                    # over the 0055 synthetic's «Врач ID ...» — and the
                    # queue's registry-sourced cabinet; the profile title is
                    # the stable fallback for a legacy-shape surface.
                    resource = (
                        daily_queue.queue_resource
                        if daily_queue.queue_resource_id is not None
                        else None
                    )
                    specialist_name = (
                        resource.display_name
                        if resource is not None and resource.display_name
                        else (queue_profile.title_ru or queue_profile.title)
                    )
                    cabinet = daily_queue.cabinet_number or (
                        resource.default_cabinet if resource is not None else None
                    )
                else:
                    tag_claim = _lock_and_resolve_tag_claim(
                        db,
                        day=day,
                        queue_tag=profile_key,
                        patient_id=patient_id,
                        phone=phone,
                        telegram_id=telegram_id,
                        patient_name=patient_name,
                    )
                    # Ищем врачей с specialty из queue_tags профиля.
                    # Incomplete ("general" sentinel) profiles are explicitly
                    # excluded: they are not clinical-eligible for specialty QR
                    # routing even if an admin ever tags a profile with
                    # "general" (defense in depth, Codex P1-D).
                    # Codex round-3 P2: the candidate query applies the SAME
                    # owner-eligibility contract as the appointment writers
                    # (services/appointment_eligibility.py): an active Doctor
                    # row whose owner is missing (decision #13 — userless rows
                    # violate the linkage contract), deactivated or demoted to
                    # a non-doctor role is a legacy ghost — and the least-load
                    # ranking would PREFER it (load 0) over healthy doctors.
                    eligible_doctors = (
                        db.query(Doctor)
                        .join(User, Doctor.user_id == User.id)
                        .filter(
                            Doctor.active.is_(True),
                            Doctor.specialty.in_(queue_tags),
                            Doctor.specialty != INCOMPLETE_DOCTOR_SPECIALTY,
                            *qr_doctor_owner_eligibility_filters(),
                        )
                        .order_by(Doctor.id.asc())
                        .all()
                    )
                    # D-2 least-loaded routing (NEEDS DECISION resolved): with
                    # several active doctors per specialty the new patient goes
                    # to the doctor with the shortest ACTIVE queue for the day
                    # (waiting+called), ties break to the lowest Doctor.id.
                    # queue_tag scopes the bookability pre-check to the exact
                    # (day, doctor, tag) row the join will use (Codex round-1 P1).
                    # Resolve an existing identity claim while the common
                    # tag/day transaction lock is held, before least-load
                    # routing can select a sibling owner. RQ-25.a.1 (S-22):
                    # the claim coordinator resolves the patient's identity
                    # (patient_id primary, the phone arm bridges only legacy
                    # rows, name-narrowed) — the merged-main ruling.
                    eligible_doctor_ids = {doctor.id for doctor in eligible_doctors}
                    if tag_claim is not None:
                        existing_queue = tag_claim.daily_queue
                        if (
                            existing_queue.queue_resource_id is not None
                            or existing_queue.specialist_id not in eligible_doctor_ids
                        ):
                            _raise_cross_owner_claim_conflict()
                        resolved_claim_entry = tag_claim.entry
                        doctor = existing_queue.specialist or (
                            db.query(Doctor)
                            .filter(Doctor.id == existing_queue.specialist_id)
                            .first()
                        )
                        daily_queue = existing_queue
                        queue_tag = profile_key
                        specialist_name = (
                            (doctor.user.full_name or doctor.user.username)
                            if doctor and doctor.user
                            else None
                        )
                        specialist_name = (
                            specialist_name
                            or queue_profile.title_ru
                            or f"Врач #{existing_queue.specialist_id}"
                        )
                        cabinet = doctor.cabinet if doctor else None
                    else:
                        doctor = self._pick_least_loaded_doctor(
                            db,
                            eligible_doctors,
                            day,
                            queue_tag=profile_key,
                            settings=queue_settings,
                            morning=morning,
                        )

                        # Если не нашли - это ошибка сопоставления профиля, а не повод
                        # подставлять случайного активного врача.
                        if not doctor:
                            raise QueueValidationError(
                                f"Нет активных врачей для профиля {queue_profile.title_ru or queue_profile.title}"
                            )
                        else:
                            # Нашли врача - используем его данные
                            queue_tag = profile_key  # ⭐ Используем ключ профиля, не doctor.specialty
                            defaults = {
                                "start_number": doctor.start_number_online,
                                "max_online_entries": doctor.max_online_per_day,
                                "cabinet_number": doctor.cabinet,
                            }
                            daily_queue = self.get_or_create_daily_queue(
                                db,
                                day=day,
                                specialist_id=doctor.id,
                                queue_tag=queue_tag,
                                defaults=defaults,
                                reuse_other_doctor_tags=False,
                            )
                            if doctor.user:
                                specialist_name = (
                                    doctor.user.full_name or doctor.user.username
                                )
                            specialist_name = (
                                specialist_name
                                or queue_profile.title_ru
                                or f"Врач #{doctor.id}"
                            )
                            cabinet = doctor.cabinet
            else:
                # Legacy: specialist_id_override is Doctor.id
                # RQ-09.a: mirror the Path A eligible-doctors predicate —
                # the appointment_eligibility contract ("the QR/online
                # queue join excludes ghosts") requires the owner to
                # exist, be active and carry a doctor-family role; the
                # Doctor-row-only check let owner-ghosts join when their
                # id was submitted directly.
                doctor = (
                    db.query(Doctor)
                    .join(User, Doctor.user_id == User.id)
                    .filter(
                        Doctor.active.is_(True),
                        Doctor.id == specialist_id_override,
                        *qr_doctor_owner_eligibility_filters(),
                    )
                    .first()
                )
                if not doctor or is_doctor_profile_incomplete(doctor.specialty):
                    # Incomplete ("general" sentinel) profiles are not
                    # bookable via QR/online paths (Codex P1-D); a missing
                    # or ineligible owner row resolves to the same refusal.
                    raise QueueValidationError("Специалист недоступен для записи")

                qr_profile = self._get_qr_visible_profile_for_doctor(
                    db, doctor, lock_parent_rows=True
                )
                if not qr_profile:
                    raise QueueValidationError("Специалист недоступен для QR-записи")
                target_conflict = self.qr_profile_publication_conflict(
                    db,
                    qr_profile,
                    day=day,
                    lock_parent_rows=True,
                )
                if target_conflict:
                    message = (
                        "Профиль направления неоднозначен для QR-записи"
                        if target_conflict
                        in {
                            "mixed_direction_targets",
                            "ambiguous_profile_target",
                        }
                        else "Профиль направления недоступен для QR-записи"
                    )
                    raise QueueValidationError(message)

                # RQ-14.b (D-01 APPROVED 2026-09-15): the canonical queue tag
                # of the doctor's QR direction is the QR-visible profile's
                # registry key — the SAME source the profile-pick branch uses
                # (queue_tag = profile_key). The raw ``doctor.specialty`` was
                # a per-surface fallback that forked the (day, doctor)
                # identity whenever the stored specialty spelling drifted
                # from the profile key (E-033 pin; the dental family is the
                # documented live case). Desk keeps its approved source
                # (service.queue_tag); nothing is merged or renumbered —
                # rows with genuinely different tags stay separate.
                queue_tag = qr_profile.key
                defaults = {
                    "start_number": doctor.start_number_online,
                    "max_online_entries": doctor.max_online_per_day,
                    "cabinet_number": doctor.cabinet,
                }
                tag_claim = _lock_and_resolve_tag_claim(
                    db,
                    day=day,
                    queue_tag=queue_tag,
                    patient_id=patient_id,
                    phone=phone,
                    telegram_id=telegram_id,
                    patient_name=patient_name,
                )
                if tag_claim is not None:
                    claim_queue = tag_claim.daily_queue
                    if (
                        claim_queue.specialist_id != doctor.id
                        or claim_queue.queue_resource_id is not None
                    ):
                        _raise_cross_owner_claim_conflict()
                    daily_queue = claim_queue
                    resolved_claim_entry = tag_claim.entry
                else:
                    daily_queue = self.get_or_create_daily_queue(
                        db,
                        day=day,
                        specialist_id=doctor.id,
                        queue_tag=queue_tag,
                        defaults=defaults,
                        reuse_other_doctor_tags=False,
                    )
                if doctor.user:
                    specialist_name = doctor.user.full_name or doctor.user.username
                specialist_name = specialist_name or f"Врач #{doctor.id}"
                cabinet = doctor.cabinet
        else:
            if specialist_id_override and token_obj.specialist_id:
                if specialist_id_override not in {
                    token_obj.specialist_id,
                    (
                        token_obj.specialist.user_id
                        if token_obj.specialist and token_obj.specialist.user
                        else None
                    ),
                }:
                    raise QueueValidationError(
                        "QR токен принадлежит другому специалисту"
                    )
            if not daily_queue:
                raise QueueNotFoundError("Очередь ещё не активна")
            queue_tag = daily_queue.queue_tag
            # Token validation may have read the parent Department before a
            # concurrent admin toggle. Re-resolve and hold shared parent-row
            # locks here, before the DailyQueue lock and admission write, so
            # either the ticket commits first or this join observes the
            # committed inactive state.
            if not self._queue_profiles_are_bookable_under_parent_locks(
                db, daily_queue
            ):
                raise QueueValidationError("Специалист недоступен для QR-записи")
            if queue_tag:
                tag_claim = _lock_and_resolve_tag_claim(
                    db,
                    day=day,
                    queue_tag=queue_tag,
                    patient_id=patient_id,
                    phone=phone,
                    telegram_id=telegram_id,
                    patient_name=patient_name,
                )
                if tag_claim is not None:
                    if not _queue_owner_matches(tag_claim.daily_queue, daily_queue):
                        _raise_cross_owner_claim_conflict()
                    daily_queue = tag_claim.daily_queue
                    resolved_claim_entry = tag_claim.entry

            # RQ-09.c: the token names a Doctor.id — mirror the Path A/B
            # owner-eligibility predicate, but ONLY when the resolved
            # surface is doctor-owned. A resource-owned registry surface
            # (QD-2C) is joined as the RESOURCE: its legacy synthetic
            # token owner ('Lab'/'Nurse') deliberately fails the
            # doctor-role check, so gating there would break resource
            # joins.
            if daily_queue.queue_resource_id is None:
                token_doctor = (
                    db.query(Doctor)
                    .join(User, Doctor.user_id == User.id)
                    .filter(
                        Doctor.active.is_(True),
                        Doctor.id == token_obj.specialist_id,
                        *qr_doctor_owner_eligibility_filters(),
                    )
                    .first()
                )
                if not token_doctor or is_doctor_profile_incomplete(
                    token_doctor.specialty
                ):
                    raise QueueValidationError("Специалист недоступен для записи")

        # Валидации пациента
        is_valid, validation_message = self.validate_queue_entry_data(
            patient_name, phone, telegram_id
        )
        if not is_valid:
            raise QueueValidationError(validation_message)

        # The claim coordinator's resolved entry is THE duplicate for
        # this patient (identity resolved under the (day, tag) lock:
        # patient_id primary, the legacy-phone bridge name-narrowed —
        # RQ-25.a.1 S-22). The time window and the limits deliberately
        # run AFTER the duplicate return: an exact-token re-scan must
        # hand the patient's existing ticket back even when the queue
        # has since filled or closed (the QD-2E re-scan contract,
        # pinned by test_exact_token_returns_same_owner_claim_without_
        # capacity_rejection); a genuinely NEW entry still passes both
        # gates below.
        if resolved_claim_entry is not None:
            existing_entry = resolved_claim_entry
            duplicate_reason = "существующей активной записи"
        else:
            existing_entry, duplicate_reason = self.check_uniqueness(
                db,
                daily_queue,
                phone,
                telegram_id,
                source=source,
                patient_id=patient_id,
                patient_name=patient_name,
            )

        queue_length_before = (
            db.query(func.count(OnlineQueueEntry.id))
            .filter(
                OnlineQueueEntry.queue_id == daily_queue.id,
                OnlineQueueEntry.status.in_(["waiting", "called"]),
            )
            .scalar()
            or 0
        )
        estimated_wait_minutes = queue_length_before * int(
            queue_settings.get("estimated_wait_minutes", 15)
        )

        if existing_entry:
            return {
                "entry": existing_entry,
                "duplicate": True,
                "duplicate_reason": duplicate_reason,
                "specialist_name": specialist_name,
                "cabinet": cabinet,
                "queue_length_before": queue_length_before,
                "estimated_wait_minutes": estimated_wait_minutes,
                "daily_queue": daily_queue,
                "token": token_obj,
            }

        # Admission must be serialized with writes to this queue. In
        # particular, a request can wait here past the v1 cutoff; refresh
        # the loaded row after acquiring the lock and evaluate the window
        # only after the wait has finished. The tag/day claim lock above
        # remains first in the established lock order.
        locked_queue_id = db.execute(
            select(DailyQueue.id)
            .where(DailyQueue.id == daily_queue.id)
            .with_for_update()
        ).scalar_one_or_none()
        if locked_queue_id is None:
            raise QueueNotFoundError("Очередь больше не активна")
        db.refresh(daily_queue)

        if morning:
            # Re-read after locking. A form opened before reception cannot
            # allocate a number once the registrar has opened the desk.
            rejection = morning_qr.refusal(day, daily_queue)
            if rejection:
                raise QueueValidationError(rejection)
        else:
            time_allowed, time_message = self.check_queue_time_window(
                day,
                daily_queue.opened_at,
                daily_queue=daily_queue,
                settings=queue_settings,
            )
            if not time_allowed:
                raise QueueValidationError(time_message)

        limits_ok, limits_message = self.check_queue_limits(db, daily_queue)
        if not limits_ok:
            raise QueueConflictError(limits_message)

        entry = self.create_queue_entry(
            db,
            daily_queue=daily_queue,
            patient_id=patient_id,
            patient_name=patient_name,
            phone=phone,
            telegram_id=telegram_id,
            source=source,
            auto_number=True,
            live_numbering=True,
            commit=False,
        )

        if daily_queue.policy_version == ONLINE_ISSUANCES_V1_POLICY_VERSION:
            daily_queue.online_issued_count += 1

        self._increment_token_usage(token_obj)
        if commit:
            db.commit()
            db.refresh(entry)
        else:
            # Round-5 (P1-2): the caller owns the transaction boundary —
            # the entry stays uncommitted until the single outer commit.
            db.flush()
            db.refresh(entry)

        return {
            "entry": entry,
            "duplicate": False,
            "duplicate_reason": "",
            "specialist_name": specialist_name,
            "cabinet": cabinet,
            "queue_length_before": queue_length_before,
            "estimated_wait_minutes": estimated_wait_minutes,
            "daily_queue": daily_queue,
            "token": token_obj,
        }

    @queue_settings_command
    def create_queue_entry(
        self,
        db: Session,
        *,
        daily_queue: DailyQueue | None = None,
        payload: dict[str, Any] | None = None,
        queue_id: int | None = None,
        number: int | None = None,
        patient_id: int | None = None,
        patient_name: str | None = None,
        phone: str | None = None,
        telegram_id: str | None = None,
        visit_id: int | None = None,
        visit_type: str = "paid",
        discount_mode: str = "none",
        services: list[dict[str, Any]] | None = None,
        service_codes: list[str] | None = None,
        total_amount: int | None = None,
        source: str = "desk",
        status: str = "waiting",
        queue_time: datetime | None = None,
        auto_number: bool = False,
        live_numbering: bool = False,
        commit: bool = True,
    ) -> OnlineQueueEntry:
        """
        Создаёт запись в очереди и возвращает её.
        """
        queue_obj = daily_queue
        if queue_obj is None:
            if queue_id is None:
                raise QueueValidationError("daily_queue or queue_id must be provided")
            queue_obj = db.query(DailyQueue).filter(DailyQueue.id == queue_id).first()
            if not queue_obj:
                raise QueueNotFoundError(f"DailyQueue {queue_id} not found")

        if payload:
            normalized = self.normalize_queue_payload(payload)
            patient_id = normalized.get("patient_id") or patient_id
            patient_name = normalized.get("patient_name") or patient_name
            phone = normalized.get("phone") or phone
            telegram_id = normalized.get("telegram_id") or telegram_id
            source = normalized.get("source") or source

        if number is None or auto_number:
            number = self.get_next_queue_number(
                db,
                daily_queue=queue_obj,
                queue_tag=queue_obj.queue_tag,
                live_numbering=live_numbering or source in {"desk", "qr"},
            )

        queue_dt = queue_time or self.get_local_timestamp(db)

        # ⭐ session_id для группировки услуг пациента в одной очереди
        session_id = None
        if patient_id:
            session_id = get_or_create_session_id(
                db, patient_id, queue_obj.id, queue_obj.day
            )
        else:
            # Fallback for entries without patient
            session_id = None  # Will be filled after flush with entry.id

        entry = OnlineQueueEntry(
            queue_id=queue_obj.id,
            number=number,
            patient_id=patient_id,
            patient_name=patient_name,
            phone=phone,
            telegram_id=telegram_id,
            visit_id=visit_id,
            visit_type=visit_type,
            discount_mode=discount_mode,
            source=source,
            status=status,
            queue_time=queue_dt,
            updated_at=queue_dt,
            total_amount=total_amount or 0,
            session_id=session_id,  # ⭐ NEW: Session grouping
        )

        if services is not None:
            entry.services = services
            if service_codes is None:
                service_codes = [
                    svc.get("code")
                    for svc in services
                    if isinstance(svc, dict) and svc.get("code")
                ]
        if service_codes is not None:
            entry.service_codes = service_codes

        db.add(entry)
        if commit:
            db.commit()
            db.refresh(entry)
        else:
            db.flush()

        return entry

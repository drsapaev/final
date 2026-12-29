"""Canonical authorization for calls into doctor owned queue buckets.

Queue calls are bound to the active Doctor row owned by the authenticated
user. A shared specialty is not an ownership grant. Pure resource queues keep
their route-specific staff policy because they have no physician owner.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable

from sqlalchemy.orm import Session

from app.core.roles import is_doctor_role_spelling, normalize_role_value
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue
from app.models.user import User


class QueueCallAuthorizationError(PermissionError):
    """Raised before a queue call when the actor does not own the queue."""


def authorize_queue_call(
    db: Session,
    *,
    actor: object,
    queue: object,
    resource_allowed_roles: Iterable[str] | None = None,
    doctor_resolver: Callable[[int], Doctor | None] | None = None,
) -> Doctor | None:
    """Authorize a call before changing a queue entry or emitting an event.

    Physician-owned queues require the exact active Doctor row linked to the
    actor. The check intentionally uses ``specialist_id`` and does not consult
    specialty names. For a pure resource queue, callers may pass the roles
    that the existing route already permits; the default is Admin only.
    """
    actor_id = getattr(actor, "id", None)
    role = normalize_role_value(getattr(actor, "role", None))
    specialist_id = getattr(queue, "specialist_id", None)
    resource_id = getattr(queue, "queue_resource_id", None)

    if not actor_id or not getattr(actor, "is_active", True):
        raise QueueCallAuthorizationError("An active caller is required")
    if specialist_id is None:
        if resource_id is None:
            raise QueueCallAuthorizationError("Queue has no call owner")
        allowed_roles = (
            {normalize_role_value(item) for item in resource_allowed_roles}
            if resource_allowed_roles is not None
            else {"admin"}
        )
        if role not in allowed_roles:
            raise QueueCallAuthorizationError(
                "This role cannot call patients from the resource queue"
            )
        return None

    if not is_doctor_role_spelling(role):
        raise QueueCallAuthorizationError(
            "Only the owning doctor can call patients from this queue"
        )

    if doctor_resolver is None:
        doctor = (
            db.query(Doctor)
            .filter(
                Doctor.id == specialist_id,
                Doctor.user_id == actor_id,
                Doctor.active.is_(True),
            )
            .first()
        )
    else:
        # Internal repository resolvers must query an active Doctor by the
        # authenticated actor id. Still bind the result to the selected queue.
        doctor = doctor_resolver(actor_id)
    if (
        doctor is None
        or getattr(doctor, "id", None) != specialist_id
        or not getattr(doctor, "active", True)
        or getattr(doctor, "user_id", actor_id) != actor_id
    ):
        raise QueueCallAuthorizationError(
            "Only the owning doctor can call patients from this queue"
        )
    return doctor


def authorize_queue_call_by_user_id(
    db: Session,
    *,
    actor_user_id: int | None,
    queue: DailyQueue,
    resource_allowed_roles: Iterable[str] | None = None,
    doctor_resolver: Callable[[int], Doctor | None] | None = None,
) -> Doctor | None:
    """Resolve the persisted actor for services whose API accepts a user ID."""
    actor = db.get(User, actor_user_id) if actor_user_id else None
    if actor is None or not actor.is_active:
        raise QueueCallAuthorizationError(
            "Only the owning doctor can call patients from this queue"
        )
    return authorize_queue_call(
        db,
        actor=actor,
        queue=queue,
        resource_allowed_roles=resource_allowed_roles,
        doctor_resolver=doctor_resolver,
    )

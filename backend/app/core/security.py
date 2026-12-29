from __future__ import annotations

import importlib.metadata
import logging
from datetime import UTC, datetime, timedelta
from enum import Enum
from typing import Any

import argon2 as _argon2
import jwt

# PASSLIB-STATUS: passlib 1.7.4 is in maintenance mode (no releases since 2020).
# Current: passlib CryptContext with argon2 + bcrypt schemes.
# Future: migrate to argon2-cffi directly (remove passlib dependency).
# The argon2.__version__ shim below is needed for passlib compatibility.
from passlib.context import CryptContext

logger = logging.getLogger(__name__)

if "__version__" not in vars(_argon2):
    _argon2.__version__ = importlib.metadata.version("argon2-cffi")
    logger.debug("[FIX] Applied argon2 version shim for passlib compatibility")

# JWT configuration is owned by app.core.config and fails closed on invalid env.
from app.core.config import (  # noqa: E402  # manual-review: conditional import after config — intentional
    settings,  # type: ignore  # noqa: E402  # manual-review: conditional import after config — intentional
)

SECRET_KEY: str = settings.SECRET_KEY
ALGORITHM: str = settings.ALGORITHM
ACCESS_TOKEN_EXPIRE_MINUTES: int = int(settings.ACCESS_TOKEN_EXPIRE_MINUTES)

# Поддерживаем верификацию старых хэшей bcrypt, новые хешируем argon2
pwd_context = CryptContext(schemes=["argon2", "bcrypt"], deprecated="auto")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    if not hashed_password:
        return False
    try:
        return pwd_context.verify(plain_password, hashed_password)
    except Exception:
        return False


def get_password_hash(password: str) -> str:
    return pwd_context.hash(password)


def create_access_token(
    subject: str | dict[str, Any], expires_minutes: int | None = None
) -> str:
    if expires_minutes is None:
        expires_minutes = ACCESS_TOKEN_EXPIRE_MINUTES
    expire = datetime.now(UTC) + timedelta(minutes=expires_minutes)
    if isinstance(subject, str):
        to_encode: dict[str, Any] = {"sub": subject, "exp": expire}
    else:
        to_encode = {**subject, "exp": expire}
        to_encode.setdefault(
            "sub", subject.get("username") or subject.get("id") or "user"
        )
    return jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)


def _coerce_role_label(role: Any) -> str:
    """Normalize a role-like object to a trimmed string label."""
    if role is None:
        return ""

    if isinstance(role, Enum):
        role = role.value
    elif not isinstance(role, str | bytes) and hasattr(role, "value"):
        value = getattr(role, "value", None)
        if isinstance(value, str):
            role = value

    if isinstance(role, bytes):
        role = role.decode("utf-8", errors="ignore")

    return str(role).strip()


def _normalize_required_roles(*roles: Any) -> tuple[str, ...]:
    """Flatten and normalize role inputs while preserving legacy call styles."""
    normalized: list[str] = []
    for role in roles:
        if role is None:
            continue
        if isinstance(role, list | tuple | set | frozenset):
            nested_roles = tuple(role)
            nested_normalized = _normalize_required_roles(*nested_roles)
            if nested_normalized:
                # Debug-лог упразднён (CodeQL py/clear-text-logging-sensitive-data
                # #1302/#1303): CodeQL считает аргументы security-функции
                # чувствительными данными; роли — не секрет, но лог и не нужен —
                # результат детерминирован и покрыт тестами.
                normalized.extend(nested_normalized)
            continue

        role_label = _coerce_role_label(role)
        if role_label:
            normalized.append(role_label)

    return tuple(normalized)


# ===================== ФУНКЦИИ ПРАВ ДОСТУПА (SSOT) =====================


def require_roles(*roles: Any):
    """
    Dependency factory для проверки ролей (SSOT) с автоматическим логированием 403.

    Использование:
        @router.get("/secret")
        def secret(user=Depends(require_roles("Admin"))):
            ...

    Если роль пользователя не в списке roles и is_superuser=False -> 403 + audit log.
    """
    from fastapi import Depends, HTTPException, status

    from app.api.deps import get_current_user, get_db
    from app.middleware.audit_middleware import get_current_request
    from app.models.user import User

    def _dep(
        current_user: User = Depends(get_current_user),
        db=Depends(get_db),
    ) -> User:
        # Получаем Request из contextvar (установлен в AuditMiddleware)
        request = get_current_request()

        normalized_roles = _normalize_required_roles(*roles)
        logger.debug(
            "[FIX:require_roles] raw_roles=%s normalized_roles=%s user_role=%s",
            roles,
            normalized_roles,
            getattr(current_user, "role", None),
        )

        if not normalized_roles:
            return current_user

        role = getattr(current_user, "role", None)
        is_super = bool(getattr(current_user, "is_superuser", False))

        if is_super:
            return current_user

        # Проверяем роль с учетом регистра
        role_label = _coerce_role_label(role)
        role_lower = role_label.lower() if role_label else ""

        # E-4 (Receptionist alias removal): the receptionist→registrar input
        # normalization and the registrar→receptionist allowed-list expansion
        # are decommissioned. The compatibility window closed with all four
        # removal-gate conditions verified (UI_REMEDIATION_PLAN §4.1.27):
        # stored Receptionist rows = 0 (production SQL evidence 2026-09-02),
        # new writes frozen (REC-1 schema write-freeze + migration
        # normalization), frontend callers = 0 (REC-3), external callers = 0
        # (the Telegram staff scope derives the role from the DB user row,
        # not from initData content). The RBAC layer speaks the canonical
        # vocabulary only; a legacy 'Receptionist' row would now be denied
        # here instead of silently promoted to registrar.
        role_normalized = role_lower

        allowed_roles_lower = [r.lower() for r in normalized_roles]

        logger.debug(
            "RBAC role check evaluated",
            extra={
                "required_role_count": len(normalized_roles),
                "allowed_role_count": len(allowed_roles_lower),
                "user_role": role_label or None,
                "normalized_user_role": role_normalized or None,
                "request_available": request is not None,
            },
        )

        if role_normalized not in allowed_roles_lower:
            # ✅ AUDIT LOG: Логируем попытку несанкционированного доступа
            from app.core.audit import log_critical_change

            # Извлекаем resource_type из пути (если Request доступен)
            resource_type = None
            resource_id = None
            path_str = "unknown"
            method_str = "UNKNOWN"

            if request:
                path_parts = [
                    p for p in request.url.path.split("/") if p
                ]  # Убираем пустые части
                path_str = request.url.path
                method_str = request.method
                # Ищем /api/v1/{resource_type} или /api/v1/{resource_type}/{id}
                if (
                    len(path_parts) >= 3
                    and path_parts[0] == "api"
                    and path_parts[1] == "v1"
                ):
                    resource_type = path_parts[2]  # /api/v1/{resource_type}
                if len(path_parts) >= 4 and path_parts[3].isdigit():
                    resource_id = int(path_parts[3])
            else:
                # ✅ FIX: Если request недоступен, логируем с предупреждением
                audit_logger = logging.getLogger(__name__)
                audit_logger.warning(
                    "ACCESS_DENIED audit request context unavailable",
                    extra={
                        "required_role_count": len(normalized_roles),
                        "user_role": role_label or None,
                    },
                )

            # Keep operational security logs non-identifying; the audit log below
            # stores actor/resource context through the dedicated audit channel.
            audit_logger = logging.getLogger(__name__)
            audit_logger.error(
                "RBAC role check denied",
                extra={
                    "required_roles": list(normalized_roles),
                    "allowed_roles": allowed_roles_lower,
                    "user_role": role_label or None,
                    "normalized_user_role": role_normalized or None,
                    "resource_type": resource_type or "unknown",
                    "resource_id_present": resource_id is not None,
                    "request_available": request is not None,
                },
            )

            # ✅ FIX: Всегда логируем 403, даже если request недоступен (для безопасности)
            try:
                details = {
                    "required_roles": list(normalized_roles),
                    "user_role": role,
                    "request_available": request is not None,
                }
                if resource_type == "lab" and request is not None:
                    # The lab namespace is not a critical table. Record denials
                    # directly, using the matched route without patient values.
                    from app.core.audit import get_request_id, log_audit_event
                    from app.core.rate_limiter import get_client_ip

                    route = request.scope.get("route")
                    template = getattr(route, "path_format", None) or "/api/v1/lab"
                    # Included routers can expose a router-relative path_format.
                    if template.startswith("/lab/"):
                        template = f"/api/v1{template}"
                    log_audit_event(
                        db=db,
                        user_id=current_user.id,
                        action="ACCESS_DENIED",
                        table_name=resource_type,
                        new_values=details,
                        request_id=get_request_id(request),
                        ip_address=get_client_ip(request)[:45],
                        description=f"403 Forbidden: {method_str} {template}",
                    )
                else:
                    log_critical_change(
                        db=db,
                        user_id=current_user.id,
                        action="ACCESS_DENIED",
                        table_name=resource_type or "unknown",
                        row_id=resource_id,
                        old_data=None,
                        new_data=details,
                        request=request,
                        description=(
                            f"403 Forbidden: {method_str} {path_str} - требуется роль: "
                            f"{', '.join(normalized_roles)}, текущая роль: {role_label}"
                        ),
                    )
                db.commit()
            except Exception as e:
                # A failed audit must not expose bound values or change the denial.
                if resource_type == "lab":
                    try:
                        db.rollback()
                    except Exception:
                        audit_logger.error("Lab denial audit rollback failed")
                audit_logger.error(
                    "Failed to log ACCESS_DENIED audit",
                    extra={"exception_type": type(e).__name__},
                )

            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Доступ запрещен. Требуются роли: {', '.join(normalized_roles)}",
            )

        return current_user

    # Codex R6 #3092 (P1): publish the normalized roles on the dependency
    # callable so the idempotency middleware can evaluate the ENDPOINT's RBAC
    # policy at replay time (role changed but still authorized → replay the
    # committed snapshot instead of re-executing the write). SSOT stays here:
    # the middleware only reads this attribute, never re-implements the check.
    _dep.required_roles = _normalize_required_roles(*roles)

    return _dep


def _audit_resource_identity(request: Any) -> tuple[str | None, int | None]:
    """
    Codex post-settle P2 (PR #3333): audit resource identity for denial
    rows, derived from the MATCHED ROUTE TEMPLATE instead of positional
    path guessing.

    The settle-2 parser took ``path_parts[2]`` / ``path_parts[3]`` — the
    ``/api/v1/{resource}/{id}`` shape. Control-plane routes live one scope
    deeper (``/api/v1/admin/nurse-workplace-assignments/{assignment_id}/
    deactivate``), so a denial was labeled ``resource_type="admin"`` with
    ``resource_id=NULL``: the row never surfaced in
    ``CRUDUserAuditLog.get_by_resource()`` history of the assignment the
    stale token tried to reach — the id survived only inside the free-form
    description.

    Anchoring on ``request.scope["route"]`` (the router sets it BEFORE
    dependency solving; the audit middleware's ContextVar request shares
    the same mutable scope dict) makes the extraction scope-agnostic:

    * item operations — the static segment immediately preceding the
      FIRST templated ``{param}`` is the resource, the param value (digits
      only) is the row id:
      ``admin/nurse-workplace-assignments/{assignment_id}/deactivate``
      -> ("nurse_workplace_assignments", 123). Trailing action segments
      (``deactivate``) and scope segments (``admin``) can never be mistaken
      for the resource.
    * collection operations — the last static segment is the resource
      (``admin/nurse-workplace-assignments`` -> "nurse_workplace_assignments",
      no row id: a denial on create/list has no row to point at yet).
    * URL hyphens normalize to underscores — the snake_case table
      vocabulary the SUCCESS-path ledger rows already use
      (``log_audit_event(table_name="nurse_workplace_assignments",
      row_id=...)``), so ``get_by_resource()`` joins denials and mutations
      into ONE resource history.

    Degradation: a request without route metadata (fabricated Request in
    unit harnesses) falls back to the legacy positional extraction, which
    stays correct for the flat ``/api/v1/{resource}/{id}`` shape.
    """
    if request is None:
        return None, None
    scope = getattr(request, "scope", None) or {}
    path_format = getattr(scope.get("route"), "path_format", None)
    if path_format:
        segments = [p for p in path_format.split("/") if p]
        if segments[:2] == ["api", "v1"]:
            segments = segments[2:]
        resource_type: str | None = None
        resource_id: int | None = None
        for index, segment in enumerate(segments):
            if not (segment.startswith("{") and segment.endswith("}")):
                continue
            if index > 0 and not segments[index - 1].startswith("{"):
                resource_type = segments[index - 1]
            raw = (scope.get("path_params") or {}).get(segment[1:-1].split(":")[0])
            if raw is not None and str(raw).isdigit():
                resource_id = int(raw)
            # The FIRST templated param anchors the primary resource; later
            # segments (e.g. a trailing /deactivate action) are ignored.
            break
        else:
            if segments:  # collection route: no templated params at all
                resource_type = segments[-1]
        if resource_type:
            resource_type = resource_type.replace("-", "_")
        return resource_type, resource_id
    # Legacy fallback: flat /api/v1/{resource}/{id} positional shape.
    path_parts = [p for p in request.url.path.split("/") if p]
    resource_type = None
    resource_id = None
    if len(path_parts) >= 3 and path_parts[0] == "api" and path_parts[1] == "v1":
        resource_type = path_parts[2]
    if len(path_parts) >= 4 and path_parts[3].isdigit():
        resource_id = int(path_parts[3])
    return resource_type, resource_id


def require_active_roles(*roles: Any):
    """
    Dependency factory: SSOT role gate + User.is_active enforcement.

    NURSE-V2 N2-2 review P1 (PR #3333): ``require_roles()`` authenticates the
    JWT but does not enforce ``User.is_active`` — a deactivated privileged
    account keeps its role-scoped access until the token expires (there is no
    token-blacklist revoke in ``update_user()`` on ``is_active → false``).
    Control planes that mint or revoke authorization primitives (nurse
    workplace assignments) must fail closed on deactivation: this factory
    composes the SSOT role check with ``app.api.deps.get_current_active_user``
    (403 «Пользователь деактивирован» on ``is_active=False``) — the same
    active-user semantics the rest of the API already exposes through
    ``get_current_active_user``.

    Использование:
        @router.post("/admin/nurse-workplace-assignments")
        def create(user=Depends(require_active_roles("Admin"))):
            ...

    Superuser bypass and 403 audit logging stay owned by the inner
    ``require_roles`` gate; the active check applies to superusers too
    (a deactivated superuser must not operate the control plane either).

    Codex settle-2 P2 (PR #3333): the inactive-account denial is audited
    HERE, actor-attributed, before the 403 is raised. The previous
    composition resolved ``get_current_active_user`` as the first
    parameter, so a deactivated (super)admin's 403 fired BEFORE the role
    gate — the structured denial path never ran and the AuditMiddleware
    only left a pre-auth anonymous request line: the stale
    privileged-token attempt stayed unattributed. Now the plain
    ``get_current_user`` resolves the account, the audited role gate runs
    first (a wrong-role caller gets the role-gate denial WITH its own
    logging), and the active check below writes an unconditional
    ``UserAuditLog`` ACCESS_DENIED row (``log_audit_event`` — the ledger
    row must land for non-critical control-plane resources too, where
    ``log_critical_change`` table-gating would silently drop it) naming
    the actor, the required roles and the denial reason. Codex post-settle
    P2: the row's resource identity (``resource_type``/``resource_id``)
    is derived from the matched route template by
    ``_audit_resource_identity()`` — an admin-scoped denial lands in the
    assignment's ``get_by_resource()`` history, not on the meaningless
    ``resource_type="admin"`` with ``resource_id=NULL``.

    NOTE: making ``require_roles()`` itself active-aware (834 endpoint call
    sites) is deliberately NOT done here — that is a separate owner-gated
    task; this factory is the in-scope closure for the NURSE-V2 control-plane
    endpoints (and the pattern for N2-3 serving endpoints).
    """
    from fastapi import Depends, HTTPException, status

    from app.api.deps import get_current_user, get_db
    from app.models.user import User

    role_gate = require_roles(*roles)

    def _dep(
        current_user: User = Depends(get_current_user),
        db=Depends(get_db),
        _role_gated: User = Depends(role_gate),
    ) -> User:
        # The role gate above has already run (and audited its own denials);
        # every account that reaches this line carries one of the required
        # roles. The active check closes the deactivated-(super)admin hole.
        if not bool(getattr(current_user, "is_active", False)):
            from app.core.audit import log_audit_event
            from app.middleware.audit_middleware import get_current_request

            request = get_current_request()
            resource_type = None
            resource_id = None
            path_str = "unknown"
            method_str = "UNKNOWN"
            if request:
                # Codex post-settle P2: route-template-anchored identity
                # (see _audit_resource_identity) — the positional parse
                # labeled admin-scoped denials resource_type="admin",
                # resource_id=NULL, hiding them from get_by_resource().
                resource_type, resource_id = _audit_resource_identity(request)
                path_str = request.url.path
                method_str = request.method

            normalized_roles = getattr(role_gate, "required_roles", ()) or ()

            audit_logger = logging.getLogger(__name__)
            audit_logger.error(
                "ACTIVE ACCOUNT DENIED",
                extra={
                    "required_roles": list(normalized_roles),
                    "user_role": getattr(current_user, "role", None),
                    "resource_type": resource_type or "unknown",
                    "resource_id_present": resource_id is not None,
                    "request_available": request is not None,
                },
            )
            # Unconditional ledger row: log_critical_change would drop it for
            # control-plane resources (table-gated to CRITICAL_TABLES).
            try:
                log_audit_event(
                    db=db,
                    user_id=current_user.id,
                    action="ACCESS_DENIED",
                    table_name=resource_type or "unknown",
                    row_id=resource_id,
                    old_values=None,
                    new_values={
                        "required_roles": list(normalized_roles),
                        "user_role": getattr(current_user, "role", None),
                        "denial_reason": "user_deactivated",
                        "request_available": request is not None,
                    },
                    description=(
                        f"403 Forbidden: {method_str} {path_str} - учетная "
                        "запись деактивирована (требуются роли: "
                        f"{', '.join(normalized_roles)})"
                    ),
                )
                db.commit()
            except Exception as e:  # noqa: BLE001
                audit_logger.error(
                    "Failed to log ACCESS_DENIED audit",
                    extra={"exception_type": type(e).__name__},
                    exc_info=True,
                )

            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Пользователь деактивирован",
            )
        return current_user

    # Codex R6 #3092 contract: publish the normalized roles exactly the way
    # require_roles() does, so the idempotency middleware's replay-time RBAC
    # evaluation is unchanged for endpoints gated by this factory.
    _dep.required_roles = role_gate.required_roles

    return _dep


def check_permission(user: Any, permission: str) -> bool:
    """
    Проверить разрешение пользователя (SSOT).

    Args:
        user: Объект пользователя
        permission: Разрешение для проверки (например, "read:patients", "create:appointments")

    Returns:
        True если разрешение есть, False если нет
    """
    from app.crud import user as crud_user

    # Получаем разрешения пользователя
    permissions = crud_user.get_user_permissions(user)

    # Проверяем конкретное разрешение
    return permission in permissions


def get_user_permissions(user: Any) -> list[str]:
    """
    Получить список разрешений пользователя (SSOT).

    Args:
        user: Объект пользователя

    Returns:
        Список разрешений пользователя
    """
    from app.crud import user as crud_user

    return crud_user.get_user_permissions(user)


def validate_role_transition(current_role: str, new_role: str) -> bool:
    """
    Валидация перехода ролей (SSOT).

    Args:
        current_role: Текущая роль
        new_role: Новая роль

    Returns:
        True если переход допустим, False если нет
    """
    # Запрещенные переходы
    forbidden_transitions = {
        "Admin": [],  # Админ не может быть изменен (кроме суперадмина)
    }

    # Если текущая роль в списке запрещенных для изменения
    if current_role in forbidden_transitions:
        return False

    # Разрешенные роли
    allowed_roles = [
        "Admin",
        "Doctor",
        "Registrar",
        "Cashier",
        "Lab",
        "Patient",
        "cardio",
        "derma",
        "dentist",
    ]

    # Проверяем, что новая роль разрешена
    if new_role not in allowed_roles:
        return False

    return True

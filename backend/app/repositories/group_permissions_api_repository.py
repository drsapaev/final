"""Repository helpers for group_permissions endpoints."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy.orm import Session

from app.models.role_permission import (
    Permission,
    PermissionAuditLog,
    Role,
    UserGroup,
    UserPermissionOverride,
    group_roles_table,
    user_groups_table,
    user_roles_table,
)
from app.models.user import User


LAB_GRANT_REASON = "clinic_wizard_lab"
LAB_PERMISSIONS = ("lab:qc", "lab:review", "lab:release")


class GroupPermissionsApiRepository:
    """Encapsulates ORM operations used by group permissions API."""

    def __init__(self, db: Session):
        self.db = db

    def get_user(self, user_id: int) -> User | None:
        return self.db.query(User).filter(User.id == user_id).first()

    def get_user_role_names(self, user_id: int) -> list[str]:
        return [
            role.name
            for role in (
                self.db.query(Role)
                .join(user_roles_table, Role.id == user_roles_table.c.role_id)
                .filter(user_roles_table.c.user_id == user_id, Role.is_active.is_(True))
                .all()
            )
        ]

    def get_user_group_names(self, user_id: int) -> list[str]:
        return [
            group.name
            for group in (
                self.db.query(UserGroup)
                .join(user_groups_table, UserGroup.id == user_groups_table.c.group_id)
                .filter(
                    user_groups_table.c.user_id == user_id,
                    UserGroup.is_active.is_(True),
                )
                .all()
            )
        ]

    def list_groups(
        self,
        *,
        active_only: bool,
        group_type: str | None,
        limit: int,
    ) -> list[UserGroup]:
        query = self.db.query(UserGroup)
        if active_only:
            query = query.filter(UserGroup.is_active.is_(True))
        if group_type:
            query = query.filter(UserGroup.group_type == group_type)
        return query.limit(limit).all()

    def list_roles(
        self,
        *,
        active_only: bool,
        include_system: bool,
        limit: int,
    ) -> list[Role]:
        query = self.db.query(Role)
        if active_only:
            query = query.filter(Role.is_active.is_(True))
        if not include_system:
            query = query.filter(Role.is_system.is_(False))
        return query.limit(limit).all()

    def list_permissions(
        self,
        *,
        active_only: bool,
        category: str | None,
        limit: int,
    ) -> list[Permission]:
        query = self.db.query(Permission)
        if active_only:
            query = query.filter(Permission.is_active.is_(True))
        if category:
            query = query.filter(Permission.category == category)
        return query.limit(limit).all()

    def get_permission(self, permission_id: int) -> Permission | None:
        return self.db.query(Permission).filter(Permission.id == permission_id).first()

    def count_group_users(self, group_id: int) -> int:
        return (
            self.db.query(User)
            .join(user_groups_table, User.id == user_groups_table.c.user_id)
            .filter(
                user_groups_table.c.group_id == group_id,
                User.is_active.is_(True),
            )
            .count()
        )

    def count_group_roles(self, group_id: int) -> int:
        return (
            self.db.query(Role)
            .join(group_roles_table, Role.id == group_roles_table.c.role_id)
            .filter(
                group_roles_table.c.group_id == group_id,
                Role.is_active.is_(True),
            )
            .count()
        )

    def get_active_override(self, *, user_id: int, permission_id: int) -> UserPermissionOverride | None:
        return (
            self.db.query(UserPermissionOverride)
            .filter(
                UserPermissionOverride.user_id == user_id,
                UserPermissionOverride.permission_id == permission_id,
                UserPermissionOverride.is_active.is_(True),
            )
            .first()
        )

    def lock_lab_employee(self, user_id: int) -> User | None:
        return (
            self.db.query(User)
            .filter(User.id == user_id, User.role == "Lab", User.is_active.is_(True))
            .with_for_update()
            .populate_existing()
            .first()
        )

    def _wizard_grants(self, user_id: int):
        return (
            self.db.query(UserPermissionOverride)
            .join(Permission, Permission.id == UserPermissionOverride.permission_id)
            .filter(
                UserPermissionOverride.user_id == user_id,
                UserPermissionOverride.is_active.is_(True),
                UserPermissionOverride.override_type == "grant",
                UserPermissionOverride.reason == LAB_GRANT_REASON,
                UserPermissionOverride.expires_at.is_(None),
                Permission.codename.in_(LAB_PERMISSIONS),
            )
        )

    def wizard_grants(self, user_id: int) -> list[dict[str, int]]:
        return [
            {"permission_id": row.permission_id, "override_id": row.id}
            for row in self._wizard_grants(user_id).all()
        ]

    def _audit_lab_access(
        self, user_id: int, permission_id: int, actor: int, action: str
    ) -> None:
        self.db.add(PermissionAuditLog(
            user_id=actor, target_type="user", target_id=user_id,
            permission_id=permission_id, action=action, reason=LAB_GRANT_REASON,
        ))

    def revoke_lab_grant(
        self, user_id: int, permission_id: int, override_id: int, actor: int
    ) -> bool:
        grant = (
            self._wizard_grants(user_id)
            .filter(
                UserPermissionOverride.id == override_id,
                UserPermissionOverride.permission_id == permission_id,
            )
            .with_for_update(of=UserPermissionOverride)
            .populate_existing()
            .first()
        )
        if grant is None:
            return False
        grant.is_active = False
        self._audit_lab_access(user_id, permission_id, actor, "revoke")
        self.db.commit()
        return True

    def create_override(
        self,
        *,
        user_id: int,
        permission_id: int,
        override_type: str,
        reason: str | None,
        expires_at: datetime | None,
        granted_by: int,
    ) -> UserPermissionOverride:
        override = UserPermissionOverride(
            user_id=user_id,
            permission_id=permission_id,
            override_type=override_type,
            reason=reason,
            expires_at=expires_at,
            granted_by=granted_by,
        )
        self.db.add(override)
        if reason == LAB_GRANT_REASON:
            self._audit_lab_access(user_id, permission_id, granted_by, "grant")
        self.db.commit()
        self.db.refresh(override)
        return override

    def rollback(self) -> None:
        self.db.rollback()

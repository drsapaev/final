"""Opt-in Windows database identities. Never load the migration file at app startup."""

from __future__ import annotations

from pathlib import Path
from typing import NamedTuple

from dotenv import dotenv_values
from sqlalchemy import text
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError, SQLAlchemyError

PORT = 5432
DATABASE = "clinic_prod_local"
RUNTIME = "clinic_prod_runtime"
MIGRATOR = "clinic_prod_migrator"
READER = "clinic_prod_backup"
MIGRATION_FILE = Path(r"C:\ProgramData\KosMedPostgres\migration.env")


RECOVERY_PORT = 25432
RECOVERY_DATABASE = "kosmed_recovery"
RECOVERY_RUNTIME = "km17_app"
RECOVERY_MIGRATOR = "km17_migrator"
RECOVERY_READER = "km17_reader"
RECOVERY_OWNER = "km17_owner"
RECOVERY_MIGRATION_FILE = Path(r"C:\ProgramData\KosMedPostgres\pg1712\migration.env")
_RECOVERY_ROLES = (RECOVERY_RUNTIME, RECOVERY_MIGRATOR, RECOVERY_READER)


class RoleBoundaryError(RuntimeError):
    """Always use a fixed message, never a URL or a server error."""


class _Target(NamedTuple):
    port: int
    database: str


def _target(role: str) -> _Target:
    if role in (RUNTIME, MIGRATOR, READER):
        return _Target(PORT, DATABASE)
    if role in _RECOVERY_ROLES:
        return _Target(RECOVERY_PORT, RECOVERY_DATABASE)
    raise RoleBoundaryError("Unknown PostgreSQL role")


def migrator_for(runtime: str) -> str:
    if runtime == RUNTIME:
        return MIGRATOR
    if runtime == RECOVERY_RUNTIME:
        return RECOVERY_MIGRATOR
    raise RoleBoundaryError("Invalid PostgreSQL runtime role")


def local_url(raw: str, role: str) -> URL:
    target = _target(role)
    try:
        url = make_url(raw)
        if (
            url.drivername == "postgresql+psycopg"
            and url.username == role
            and url.password
            and url.host == "127.0.0.1"
            and url.port == target.port
            and url.database == target.database
            and not url.query
        ):
            return url
    except (ArgumentError, TypeError, ValueError, AttributeError):
        pass
    raise RoleBoundaryError("Invalid local PostgreSQL role or target")


def split_enabled(settings, raw: str) -> bool:
    enabled = getattr(settings, "WINDOWS_POSTGRES_ROLE_SPLIT", False)
    if not enabled:
        try:
            url = make_url(raw)
            login = url.username
            recovery = url.get_backend_name() == "postgresql" and (
                url.database == RECOVERY_DATABASE or url.port == RECOVERY_PORT
            )
        except (ArgumentError, ValueError, TypeError):
            raise RoleBoundaryError("Invalid database configuration") from None
        if recovery or login in (
            RUNTIME,
            MIGRATOR,
            READER,
            *_RECOVERY_ROLES,
            RECOVERY_OWNER,
            "km17_admin",
            "km17_backup",
        ):
            raise RoleBoundaryError("Dedicated PostgreSQL role requires split mode")
        return False
    runtime = settings.TRUSTED_DB_RUNTIME_ROLE
    if runtime not in (RUNTIME, RECOVERY_RUNTIME):
        raise RoleBoundaryError("Invalid PostgreSQL runtime role")
    local_url(raw, runtime)
    if (
        (
            runtime == RECOVERY_RUNTIME
            and settings.TRUSTED_DB_SCHEMA_OWNER != RECOVERY_OWNER
        )
        or settings.TRUSTED_DB_SCHEMA != "public"
        or not settings.TRUSTED_DB_SCHEMA_OWNER
        or settings.TRUSTED_DB_OWNER_MEMBERS
        or settings.AUTO_BACKUP_ENABLED
    ):
        raise RoleBoundaryError("Invalid trusted PostgreSQL runtime configuration")
    return True


def migration_url(runtime: str = RUNTIME) -> str:
    role = migrator_for(runtime)
    path = RECOVERY_MIGRATION_FILE if role == RECOVERY_MIGRATOR else MIGRATION_FILE
    try:
        profile = dotenv_values(path, interpolate=False)
    except (OSError, UnicodeError):
        raise RoleBoundaryError("Migration profile unavailable") from None
    if set(profile) != {"MIGRATION_DATABASE_URL"}:
        raise RoleBoundaryError("A separate migration profile is required")
    raw = profile["MIGRATION_DATABASE_URL"] or ""
    local_url(raw, role)
    return raw


# Verify the actual session, including indirect membership and object ownership.
# This does not replace endpoint-specific ACL, function integrity or RLS checks.
_IDENTITY = """
SELECT current_user = session_user AND r.rolname = %s AND current_database() = %s
  AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
      OR r.rolcreatedb OR r.rolreplication)
  AND NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles elevated
    WHERE (elevated.rolsuper OR elevated.rolbypassrls OR elevated.rolcreaterole
           OR elevated.rolcreatedb OR elevated.rolreplication)
      AND pg_catalog.pg_has_role(r.oid, elevated.oid, 'MEMBER'))
  AND NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles other
    WHERE other.rolname IN ('clinic_prod_runtime','clinic_prod_migrator','clinic_prod_backup',
                           'km17_app','km17_migrator','km17_reader','km17_owner','km17_backup','km17_admin')
      AND other.oid <> r.oid
      AND (pg_catalog.pg_has_role(r.oid, other.oid, 'MEMBER')
           OR ((other.rolname <> 'km17_admin' OR NOT other.rolsuper)
               AND pg_catalog.pg_has_role(other.oid, r.oid, 'MEMBER'))))
FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
"""

_RECOVERY_INSTANCE = """
SELECT pg_catalog.inet_server_addr() = '127.0.0.1'::inet
  AND pg_catalog.inet_server_port() = %s
  AND pg_catalog.current_setting('cluster_name') = 'kosmed_recovery_1712'
  AND pg_catalog.current_setting('server_version_num') = '170012'
  AND NOT pg_catalog.pg_is_in_recovery()
  AND EXISTS (
    SELECT FROM pg_catalog.pg_namespace n
    JOIN pg_catalog.pg_roles o ON o.oid = n.nspowner
    WHERE n.nspname = 'public' AND o.rolname = 'km17_owner'
      AND NOT o.rolcanlogin AND NOT o.rolsuper
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles m
        WHERE m.oid <> o.oid AND NOT m.rolsuper
          AND pg_catalog.pg_has_role(m.oid, o.oid, 'MEMBER')))
"""

_LIMITED = """
SELECT NOT pg_catalog.has_database_privilege(current_database(), 'CREATE')
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles other WHERE other.oid <> r.oid
      AND (pg_catalog.pg_has_role(r.oid, other.oid, 'MEMBER')
           OR (NOT other.rolsuper AND pg_catalog.pg_has_role(other.oid, r.oid, 'MEMBER'))))
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_namespace n
      WHERE pg_catalog.has_schema_privilege(n.oid, 'CREATE'))
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_class c WHERE c.relowner = r.oid)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc p WHERE p.proowner = r.oid)
  AND pg_catalog.has_schema_privilege('public', 'USAGE')
  AND pg_catalog.current_setting('row_security') = 'on'
FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
"""

_RUNTIME = """
SELECT pg_catalog.current_schemas(true) = ARRAY['pg_catalog','public']::name[]
  AND owner.rolname = %s AND (NOT owner.rolcanlogin OR owner.rolsuper)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles member
      WHERE member.oid <> owner.oid AND NOT member.rolsuper
      AND pg_catalog.pg_has_role(member.oid, owner.oid, 'MEMBER'))
FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles owner ON owner.oid = n.nspowner
WHERE n.nspname = 'public'
"""

_READER = """
SELECT NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND (
    (c.relkind IN ('r','p','f','v','m') AND (
      pg_catalog.has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
      OR pg_catalog.has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES')))
    OR (c.relkind='S' AND pg_catalog.has_sequence_privilege(c.oid,'UPDATE,USAGE'))
  ))
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND p.prosecdef
      AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE'))
"""


def verify_connection(connection, role: str, *, owner: str | None = None) -> None:
    target = _target(role)
    checks: list[tuple[str, tuple[object, ...] | None]] = [
        (_IDENTITY, (role, target.database))
    ]
    if role in _RECOVERY_ROLES:
        checks.append((_RECOVERY_INSTANCE, (target.port,)))
    if role not in (MIGRATOR, RECOVERY_MIGRATOR):
        checks.append((_LIMITED, None))
        if role in (RUNTIME, RECOVERY_RUNTIME):
            checks.append((_RUNTIME, (owner,)))
        else:
            checks.append((_READER, None))
    with connection.cursor() as cursor:
        for query, params in checks:
            cursor.execute(query, params)
            row = cursor.fetchone()
            if not row or row[0] is not True:
                raise RoleBoundaryError("PostgreSQL role boundary failed")


def verify_recovery_migration_revision(connection) -> None:
    """The pre-provisioned recovery DB must expose one version before any DDL.

    A valid LOGIN and table SELECT grant are not proof of visibility under RLS.
    An empty result must never be interpreted as a new database.
    This check does not change policies or grant permissions.
    """
    message = "PostgreSQL recovery migration revision is unavailable"
    try:
        revisions = (
            connection.execute(
                text("SELECT version_num FROM public.alembic_version LIMIT 2")
            )
            .scalars()
            .all()
        )
    except SQLAlchemyError:
        raise RoleBoundaryError(message) from None
    if (
        len(revisions) != 1
        or not isinstance(revisions[0], str)
        or not revisions[0].strip()
    ):
        raise RoleBoundaryError(message)


def guard_engine(engine, role: str, *, owner: str | None = None) -> None:
    from sqlalchemy import event

    @event.listens_for(engine, "connect")
    def check_connection(connection, _record):
        try:
            verify_connection(connection, role, owner=owner)
        finally:
            connection.rollback()

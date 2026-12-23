"""Opt-in Windows database identities. Never load the migration file at app startup."""

from __future__ import annotations

from pathlib import Path

from dotenv import dotenv_values
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError

PORT = 5432
DATABASE = "clinic_prod_local"
RUNTIME = "clinic_prod_runtime"
MIGRATOR = "clinic_prod_migrator"
READER = "clinic_prod_backup"
MIGRATION_FILE = Path(r"C:\ProgramData\KosMedPostgres\migration.env")


class RoleBoundaryError(RuntimeError):
    """Always use a fixed message, never a URL or a server error."""


def local_url(raw: str, role: str) -> URL:
    try:
        url = make_url(raw)
        if (
            role in (RUNTIME, MIGRATOR, READER)
            and url.drivername == "postgresql+psycopg"
            and url.username == role
            and url.password
            and url.host == "127.0.0.1"
            and url.port == PORT
            and url.database == DATABASE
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
            login = make_url(raw).username
        except (ArgumentError, ValueError, TypeError):
            raise RoleBoundaryError("Invalid database configuration") from None
        if login in (RUNTIME, MIGRATOR, READER):
            raise RoleBoundaryError("Dedicated PostgreSQL role requires split mode")
        return False
    local_url(raw, RUNTIME)
    if (
        settings.TRUSTED_DB_RUNTIME_ROLE != RUNTIME
        or settings.TRUSTED_DB_SCHEMA != "public"
        or not settings.TRUSTED_DB_SCHEMA_OWNER
        or settings.TRUSTED_DB_OWNER_MEMBERS
        or settings.AUTO_BACKUP_ENABLED
    ):
        raise RoleBoundaryError("Invalid trusted PostgreSQL runtime configuration")
    return True


def migration_url() -> str:
    try:
        profile = dotenv_values(MIGRATION_FILE, interpolate=False)
    except (OSError, UnicodeError):
        raise RoleBoundaryError("Migration profile unavailable") from None
    if set(profile) != {"MIGRATION_DATABASE_URL"}:
        raise RoleBoundaryError("A separate migration profile is required")
    raw = profile["MIGRATION_DATABASE_URL"] or ""
    local_url(raw, MIGRATOR)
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
    WHERE other.rolname IN ('clinic_prod_runtime','clinic_prod_migrator','clinic_prod_backup')
      AND other.oid <> r.oid
      AND (pg_catalog.pg_has_role(r.oid, other.oid, 'MEMBER')
           OR pg_catalog.pg_has_role(other.oid, r.oid, 'MEMBER')))
FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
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
    if role not in (RUNTIME, MIGRATOR, READER):
        raise RoleBoundaryError("Unknown PostgreSQL role")
    checks: list[tuple[str, tuple[str | None, ...] | None]] = [
        (_IDENTITY, (role, DATABASE))
    ]
    if role != MIGRATOR:
        checks.append((_LIMITED, None))
        checks.append((_RUNTIME, (owner,)) if role == RUNTIME else (_READER, None))
    with connection.cursor() as cursor:
        for query, params in checks:
            cursor.execute(query, params)
            row = cursor.fetchone()
            if not row or row[0] is not True:
                raise RoleBoundaryError("PostgreSQL role boundary failed")


def guard_engine(engine, role: str, *, owner: str | None = None) -> None:
    from sqlalchemy import event

    @event.listens_for(engine, "connect")
    def check_connection(connection, _record):
        try:
            verify_connection(connection, role, owner=owner)
        finally:
            connection.rollback()

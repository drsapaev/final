"""Require a complete view of consumed tickets under the caller's own role."""

from fastapi import HTTPException
from sqlalchemy import Boolean, literal, text
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement

from app.core.config import settings


class QueueNumberVisibilityError(HTTPException):
    code = "queue_number_visibility_unproven"

    def __init__(self) -> None:
        super().__init__(503, detail={"code": self.code})


def ticket_visibility(db: Session) -> ColumnElement[bool]:
    """Project the proof alongside MAX, without caching it across roles or calls.

    SELECT can succeed and silently omit every transfer. Under active RLS,
    require an applicable unconditional allow and no conditional restriction.
    Unknown expressions are never treated as proof, even on an empty queue.
    """
    dialect = db.get_bind().dialect
    if dialect.name != "postgresql":
        return literal(True)

    # Respect an explicit deployment pin. Otherwise use the schema established
    # at engine initialization, never a later change to this session's path.
    schema = settings.TRUSTED_DB_SCHEMA
    if schema is None:
        schema = dialect.default_schema_name
    if not schema:
        raise QueueNumberVisibilityError()

    return (
        text(
            """
            SELECT count(*) = 2 AS visible
            FROM pg_catalog.pg_class AS c
            JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
            WHERE n.nspname = :schema
              AND c.relkind = 'r' AND c.relpersistence = 'p'
              AND c.relname IN ('queue_entries', 'queue_entry_transfers')
              AND c.oid = pg_catalog.to_regclass(c.relname::text)
              AND (
                NOT pg_catalog.row_security_active(c.oid)
                OR (
                    SELECT bool_or(p.polpermissive AND p.unconditional)
                       AND bool_and(p.polpermissive OR p.unconditional IS TRUE)
                    FROM (
                        SELECT polpermissive,
                               polqual IS NULL OR
                               pg_catalog.pg_get_expr(polqual, polrelid) = 'true'
                                   AS unconditional
                        FROM pg_catalog.pg_policy
                        WHERE polrelid = c.oid AND polcmd IN ('r', '*')
                          AND EXISTS (
                              SELECT 1 FROM pg_catalog.unnest(polroles) AS roles(role_id)
                              WHERE CASE WHEN role_id = 0 THEN true
                                    ELSE pg_catalog.pg_has_role(role_id, 'USAGE') END
                          )
                    ) AS p
                )
              )
        """
        )
        .bindparams(schema=schema)
        .columns(visible=Boolean)
        .scalar_subquery()
    )

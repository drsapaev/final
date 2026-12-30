"""Fast metadata setup for fixtures that just issued CREATE SCHEMA."""

import re

from sqlalchemy import MetaData, text
from sqlalchemy.engine import Engine

_EMPTY_OWNED_SCHEMA = text(
    """
    SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_namespace AS ns
        WHERE ns.nspname = :schema
          AND pg_catalog.current_schemas(false) = ARRAY[ns.nspname]
          AND pg_catalog.pg_get_userbyid(ns.nspowner) = CURRENT_USER
          AND NOT EXISTS (
              SELECT FROM pg_catalog.pg_class WHERE relnamespace = ns.oid
          )
          AND NOT EXISTS (
              SELECT FROM pg_catalog.pg_type WHERE typnamespace = ns.oid
          )
    )
    """
)


def create_fresh_pg_tables(engine: Engine, schema: str, metadata: MetaData) -> None:
    """Keep per-test DDL, replacing per-table probes with one namespace check.

    Callers still guard their disposable DSN, create an exclusive UUID schema,
    and own its cleanup. Never apply to migrated, shared or populated schemas.
    """
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,29}_[0-9a-f]{32}", schema):
        raise ValueError("Expected a dedicated fixture schema")
    if any(table.schema is not None for table in metadata.tables.values()):
        raise ValueError("Fixture tables must use the isolated search path")
    if engine.dialect.name != "postgresql":
        raise ValueError("Expected a PostgreSQL fixture engine")
    with engine.begin() as conn:
        if not conn.execute(_EMPTY_OWNED_SCHEMA, {"schema": schema}).scalar_one():
            raise RuntimeError("Expected one empty, owned PostgreSQL fixture schema")
        metadata.create_all(conn, checkfirst=False)

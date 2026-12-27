"""Read-only release proof shared by the API and the host deployment check."""

from __future__ import annotations

import json
from hashlib import sha256
from pathlib import Path
from time import time

RECEIPT_PATH = (
    Path(__file__).resolve().parents[3] / ".scratch" / "runtime" / "frontend-release.json"
)
_MAX_RECEIPT_BYTES = 4096
_MAX_AGE_SECONDS = 86400


def schema_digest(schema: dict) -> str:
    """Hash the complete contract except deployment-specific top-level metadata."""
    contract = {k: v for k, v in schema.items() if k not in {"info", "servers"}}
    encoded = json.dumps(
        contract,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")
    return sha256(encoded).hexdigest()


def database_digest(connection, *, expected_head: str | None = None) -> str:
    """Bind both roles to one live production database and visible revision."""
    if connection.dialect.name != "postgresql":
        raise ValueError("Expected PostgreSQL")
    # One snapshot, including the unqualified lookup Alembic uses. Missing
    # SELECT or an RLS-hidden revision cannot establish release readiness.
    rows = connection.exec_driver_sql(
        """
        SELECT pg_catalog.host(pg_catalog.inet_server_addr()),
               pg_catalog.inet_server_port(), pg_catalog.current_database(),
               pg_catalog.current_schema(), d.oid,
               pg_catalog.to_regclass('public.alembic_version')::pg_catalog.oid,
               pg_catalog.to_regclass('alembic_version') =
                   pg_catalog.to_regclass('public.alembic_version'),
               NOT pg_catalog.pg_is_in_recovery(), v.version_num
        FROM public.alembic_version AS v
        JOIN pg_catalog.pg_database AS d ON d.datname = pg_catalog.current_database()
        LIMIT 2
        """
    ).all()
    if len(rows) != 1:
        raise ValueError("A single visible public revision is required")
    host, port, database, schema, db_oid, table_oid, visible, primary, head = rows[0]
    if (
        host not in ("127.0.0.1", "::1")
        or port != 5432
        or database != "clinic_prod_local"
        or schema != "public"
        or type(db_oid) is not int
        or db_oid <= 0
        or type(table_oid) is not int
        or table_oid <= 0
        or visible is not True
        or primary is not True
        or not isinstance(head, str)
        or not head.strip()
        or (expected_head is not None and head != expected_head)
    ):
        raise ValueError("Unexpected database target or revision")
    # OIDs also distinguish a replacement database or version table at the
    # same address. Do not include login names, which differ between roles.
    identity = [host, port, database, schema, db_oid, table_oid, head]
    encoded = json.dumps(identity, separators=(",", ":")).encode("utf-8")
    return sha256(encoded).hexdigest()


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Ambiguous release receipt")
    return fields


def verified_at(
    *,
    revision: str,
    instance: str,
    schema_sha256: str,
    database_sha256: str,
    launch_sha256: str,
) -> int | None:
    """Return the host's verification time only for a current, matching receipt."""
    try:
        if RECEIPT_PATH.is_symlink() or not RECEIPT_PATH.is_file():
            return None
        with RECEIPT_PATH.open("rb") as stream:
            raw = stream.read(_MAX_RECEIPT_BYTES + 1)
        if len(raw) > _MAX_RECEIPT_BYTES:
            return None
        receipt = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_unique_fields)
        if not isinstance(receipt, dict):
            return None
        timestamp = receipt.pop("verified_at", None)
        if type(timestamp) is not int:
            return None
        if not 0 <= int(time()) - timestamp < _MAX_AGE_SECONDS:
            return None
        if receipt != {
            "revision": revision,
            "instance": instance,
            "schema_sha256": schema_sha256,
            "database_sha256": database_sha256,
            "launch_sha256": launch_sha256,
        }:
            return None
        return timestamp
    except (OSError, ValueError, RecursionError):
        return None

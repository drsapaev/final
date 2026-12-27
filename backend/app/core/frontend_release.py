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


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Ambiguous release receipt")
    return fields


def verified_at(revision: str, instance: str, schema_sha256: str) -> int | None:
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
        }:
            return None
        return timestamp
    except (OSError, ValueError, RecursionError):
        return None

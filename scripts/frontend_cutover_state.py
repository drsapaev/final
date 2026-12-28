"""Crash recovery and single-writer control for the connected alias publisher.

The publisher holds this process open across connector calls. Only a verified
operator bootstraps a database. Never create one automatically on missing state.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sqlite3
import sys
import time
from contextlib import closing, contextmanager
from pathlib import Path

DOMAIN = "finalclinic.fyi"
PROJECT = "prj_QQmq4y7N7KoTKWKXXOcPrfcERUnB"
TEAM = "team_X2m0ic4NS292Ma0HsD1T6eDf"
TERMINAL = ("published", "rolled_back")


def initialize(path: Path) -> str:
    """One-time operation. The task pins this ID outside the checkout."""
    store_id = secrets.token_hex(16)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE store(id TEXT PRIMARY KEY)")
        db.execute("INSERT INTO store VALUES (?)", (store_id,))
        db.execute("CREATE TABLE releases(launch TEXT PRIMARY KEY, phase TEXT, data TEXT)")
    return store_id


@contextmanager
def lease(path: Path, store_id: str):
    if not path.is_file() or path.is_symlink():
        raise ValueError("Publisher journal unavailable")
    # A separate handle holds the OS-backed SQLite lock even while the journal
    # commits each transition. A dead worker cannot leave a stale lock behind.
    with closing(sqlite3.connect(str(path) + ".lock", timeout=0)) as lock:
        try:
            lock.execute("BEGIN EXCLUSIVE")
        except sqlite3.OperationalError:
            raise RuntimeError("Publisher is busy") from None
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True)) as db:
            db.execute("PRAGMA synchronous=FULL")
            if db.execute("SELECT id FROM store").fetchall() != [(store_id,)]:
                raise ValueError("Wrong publisher journal")
            yield db


def snapshot(data: dict) -> dict:
    if (
        not isinstance(data, dict) or data.get("alias") != DOMAIN
        or data.get("projectId") != PROJECT or data.get("redirect", False) is not None
        or data.get("deletedAt") is not None
        or not re.fullmatch(r"dpl_[a-zA-Z0-9]{16,64}", str(data.get("deploymentId")))
        or type(data.get("updatedAt")) is not int or not 10**12 <= data["updatedAt"] < 10**13
    ):
        raise ValueError("Invalid alias owner")
    return {k: data[k] for k in ("alias", "projectId", "deploymentId", "updatedAt", "redirect")}


def validate(proposal: dict) -> dict:
    proof = proposal.get("first")
    fields = {"revision": 40, "previous": 40, "schema_sha256": 64, "instance": 32,
              "database_sha256": 64, "launch_sha256": 64}
    if (
        not isinstance(proof, dict)
        or set(proof) != {*fields, "verified_at", "alias_updated_ms", "ci_run"}
        or json.dumps(proof, sort_keys=True) != json.dumps(proposal.get("second"), sort_keys=True)
        or any(not isinstance(proof[k], str) or not re.fullmatch("[0-9a-f]{%d}" % n, proof[k])
               for k, n in fields.items())
        or proof["revision"] == proof["previous"]
        or type(proof["ci_run"]) is not int or proof["ci_run"] <= 0
        or type(proof["verified_at"]) is not int or not 0 <= time.time() - proof["verified_at"] < 86400
        or type(proof["alias_updated_ms"]) is not int
        or not 10**12 <= proof["alias_updated_ms"] < proof["verified_at"] * 1000
        or proposal.get("old") == proposal.get("new")
        or any(not re.fullmatch(r"dpl_[a-zA-Z0-9]{16,64}", str(proposal.get(k))) for k in ("old", "new"))
    ):
        raise ValueError("Missing or conflicting gate results")
    return dict(proof, old=proposal["old"], new=proposal["new"])


def _pending(db):
    rows = db.execute(
        "SELECT phase, data FROM releases WHERE phase NOT IN (?, ?)", TERMINAL
    ).fetchall()
    if len(rows) > 1:
        raise ValueError("Ambiguous journal")
    return (rows[0][0], json.loads(rows[0][1])) if rows else (None, None)


def _persist(db, op, phase):
    with db:
        db.execute(
            "INSERT INTO releases VALUES (?, ?, ?) ON CONFLICT(launch) DO UPDATE "
            "SET phase=excluded.phase, data=excluded.data",
            (op["launch_sha256"], phase, json.dumps(op, sort_keys=True)),
        )
    return phase


def _read(bridge):
    return snapshot(bridge({"action": "get_alias"}))


def _assign(bridge, owner, target):
    # The connector bridge MUST read the alias once more and compare the whole
    # snapshot inside its assignment call. A stale read must never be retried.
    result = snapshot(bridge({"action": "assign_if_current", "expected": owner, "target": target}))
    if result["deploymentId"] != target or result["updatedAt"] <= owner["updatedAt"]:
        raise ValueError("Assignment not confirmed")
    return result


def run(path: Path, store_id: str, bridge, proposal=None) -> str:
    """Reconcile unfinished writes before evaluating any new candidate."""
    with lease(path, store_id) as db:
        phase, op = _pending(db)
        if phase and proposal is not None:
            raise ValueError("Recovery required before publishing")
        if not phase:
            if proposal is None:
                return "idle"
            op = validate(proposal)
            if db.execute("SELECT 1 FROM releases WHERE launch=?", (op["launch_sha256"],)).fetchone():
                raise ValueError("Launch already consumed")
            owner = _read(bridge)
            if owner["deploymentId"] != op["old"] or owner["updatedAt"] != op["alias_updated_ms"]:
                raise ValueError("Alias changed after release checks")
            # Commit old and new identities before the first possible write.
            phase = _persist(db, op, "assigning")
            current = _assign(bridge, owner, op["new"])
            # Only a successful connector response confirms our own write.
            # After a lost reply the same target could have been chosen by
            # an operator as the connector rejected a stale precondition.
            op["acknowledged"] = True
        else:
            current = _read(bridge)
        if phase == "assigning":
            # A transport error may have occurred after a successful write.
            # Never send the assignment twice or overwrite another owner.
            if current["deploymentId"] != op["new"] or current["updatedAt"] <= op["alias_updated_ms"]:
                raise ValueError("Unconfirmed assignment, inspect before continuing")
            op["new_ms"] = current["updatedAt"]
            phase = _persist(db, op, "verifying")
        if phase == "verifying":
            if current["deploymentId"] != op["new"] or current["updatedAt"] != op["new_ms"]:
                raise ValueError("Candidate ownership changed")
            verdict = bridge({"action": "smoke", "revision": op["revision"]})
            if _read(bridge) != current:
                raise ValueError("Alias changed during public checks")
            if verdict == "pass":
                return _persist(db, op, "published")
            if verdict != "fail":
                raise ValueError("Public check inconclusive")
            if op.get("acknowledged") is not True:
                raise ValueError("Unconfirmed ownership, manual review required")
            phase = _persist(db, op, "restoring")
            current = _assign(bridge, current, op["old"])
        if phase == "restoring":
            if current["deploymentId"] != op["old"] or current["updatedAt"] <= op["new_ms"]:
                raise ValueError("Unconfirmed rollback, inspect before continuing")
            op["restored_ms"] = current["updatedAt"]
            phase = _persist(db, op, "restored")
        if phase != "restored" or current["deploymentId"] != op["old"] or current["updatedAt"] != op["restored_ms"]:
            raise ValueError("Unexpected recovery state")
        if bridge({"action": "smoke", "revision": op["previous"]}) != "pass" or _read(bridge) != current:
            raise ValueError("Previous deployment has not been verified")
        return _persist(db, op, "rolled_back")


def exchange(event):
    print(json.dumps(event, separators=(",", ":")), flush=True)
    return json.loads(input())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("init", "recover", "publish"))
    parser.add_argument("--journal", type=Path, required=True)
    parser.add_argument("--store-id")
    args = parser.parse_args()
    if args.mode == "init":
        print(json.dumps({"store_id": initialize(args.journal)}))
        return
    if not args.store_id:
        parser.error("Missing provisioned store identifier")
    proposal = exchange({"action": "proposal"}) if args.mode == "publish" else None
    print(json.dumps({"status": run(args.journal, args.store_id, exchange, proposal)}))


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt):
        sys.exit("Hold finalclinic.fyi. Inspect journal and alias before another publication.")

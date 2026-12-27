"""Publish a short-lived local receipt after a pinned Windows API deployment.

Called under the existing deploy mutex with isolated backend Python.  This
process never receives Vercel credentials and cannot change domain routing.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import runpy
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
# Load just the shared, stdlib-only contract. Do not import the FastAPI app
# or its settings in the deploy helper before the guarded Alembic environment.
_shared = runpy.run_path(str(BACKEND / "app/core/frontend_release.py"))
RECEIPT_PATH = _shared["RECEIPT_PATH"]
schema_digest = _shared["schema_digest"]


def git(*args: str) -> bytes:
    return subprocess.check_output(
        ["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL, timeout=30
    )


def verify_checkout(revision: str) -> str:
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("Invalid release revision")
    if (
        git("symbolic-ref", "--quiet", "HEAD").strip() != b"refs/heads/main"
        or git("rev-parse", "--verify", "HEAD").strip() != revision.encode()
        or git("rev-parse", "--verify", "origin/main").strip() != revision.encode()
        or git("status", "--porcelain", "--untracked-files=all")
    ):
        raise ValueError("The selected checkout changed")
    return schema_digest(json.loads(git("show", revision + ":backend/openapi.json")))


def check_heads(expected, current) -> None:
    if len(expected) != 1 or not expected[0] or tuple(current) != tuple(expected):
        raise ValueError("Database is not at the single expected Alembic head")


def check_database(connection) -> None:
    # env.py has already resolved the guarded migration connection.  A recovery
    # restore, an SQLite fixture or a different PostgreSQL DB cannot qualify.
    from app.db.windows_roles import DATABASE, PORT

    url = connection.engine.url
    if (
        connection.dialect.name != "postgresql"
        or url.host not in ("127.0.0.1", "localhost")
        or url.port != PORT
        or url.database != DATABASE
    ):
        raise ValueError("Unexpected migration target")


def verify_migrations() -> str:
    """Use the same env.py as upgrade, without stamping or running any revision."""
    # The read-only cloud check also uses the contract and HTTP helpers.
    # Only the Windows deploy needs the database packages.
    from alembic.config import Config
    from alembic.runtime.environment import EnvironmentContext
    from alembic.script import ScriptDirectory

    config = Config("alembic.ini")
    script = ScriptDirectory.from_config(config)
    database = None

    def inspect(current, context):
        nonlocal database
        if database is not None:
            raise ValueError("Multiple migration contexts")
        check_database(context.connection)
        # env.py adds the trusted backend directory to sys.path. Several
        # revisions import app modules, which are unavailable before run_env
        # when Python is launched with -I.
        check_heads(script.get_heads(), current)
        # Check the actual PostgreSQL target, public schema and singleton
        # version on this very connection, even if the configured URL matched.
        database = _shared["database_digest"](context.connection, expected_head=current[0])
        return []

    with EnvironmentContext(config, script, fn=inspect, dont_mutate=True):
        script.run_env()
    if database is None:
        raise ValueError("Missing migration evidence")
    return database


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _read_response(response) -> dict:
    if response.status != 200 or response.headers.get_content_type() != "application/json":
        raise ValueError("Health probe unavailable")
    raw = response.read(8193)
    if len(raw) > 8192:
        raise ValueError("Invalid health response")
    return json.loads(raw, object_pairs_hook=_shared["_unique_fields"])


def read_health(*, public: bool, challenge: str) -> dict:
    if not re.fullmatch("[0-9a-f]{32}", challenge):
        raise ValueError("Invalid release challenge")
    path = "/api/v1/health?frontend_release=" + challenge
    headers = {
        "Cache-Control": "no-cache",
        "Accept": "application/json",
        "User-Agent": "FinalClinic-Release/1.0",
    }
    if public:
        request = urllib.request.Request("https://api.finalclinic.fyi" + path, headers=headers)
        client_id = os.getenv("FINALCLINIC_CF_ACCESS_CLIENT_ID")
        secret = os.getenv("FINALCLINIC_CF_ACCESS_CLIENT_SECRET")
        if client_id is not None or secret is not None:
            if not all(value and re.fullmatch("[!-~]+", value) for value in (client_id, secret)):
                raise ValueError("Invalid Cloudflare Access configuration")
            request.add_unredirected_header("CF-Access-Client-Id", client_id)
            request.add_unredirected_header("CF-Access-Client-Secret", secret)
        # Keep urllib's system proxy discovery and verified TLS. No redirect
        # can qualify, including one to an access provider's sign-in page.
        opener = urllib.request.build_opener(_NoRedirects())
        try:
            with opener.open(request, timeout=10) as response:
                return _read_response(response)
        except urllib.error.HTTPError as error:
            error.close()
            raise ValueError("Health probe unavailable") from None

    # Direct loopback only. The first challenge generates the cold API schema.
    conn = http.client.HTTPConnection("127.0.0.1", 18000, timeout=60)
    try:
        conn.request("GET", path, headers=headers)
        return _read_response(conn.getresponse())
    finally:
        conn.close()


def validate_probe(data: dict, revision: str, digest: str, challenge: str) -> str:
    probe = data.get("frontend_release") if isinstance(data, dict) else None
    if (
        not isinstance(probe, dict)
        or data.get("ok") is not True
        or data.get("db") != "ok"
        or data.get("revision") != revision
        or probe.get("challenge") != challenge
        or probe.get("schema_sha256") != digest
        or not all(
            isinstance(probe.get(field), str) and re.fullmatch("[0-9a-f]{64}", probe[field])
            for field in ("database_sha256", "launch_sha256")
        )
        or not isinstance(probe.get("instance"), str)
        or not re.fullmatch("[0-9a-f]{32}", probe["instance"])
    ):
        raise ValueError("Live API does not match the release contract")
    return probe["instance"]


def verify_and_publish(revision: str, launch_id: str) -> None:
    if not re.fullmatch("[0-9a-f]{32}", launch_id):
        raise ValueError("Invalid launch identifier")
    launch = sha256(launch_id.encode("ascii")).hexdigest()
    digest = verify_checkout(revision)
    database = verify_migrations()
    instance = None
    # The public API must reach the very same service instance. Recheck locally
    # in case a restart happened while waiting for the public response.
    for public in (False, True, False):
        challenge = secrets.token_hex(16)
        data = read_health(public=public, challenge=challenge)
        current = validate_probe(data, revision, digest, challenge)
        probe = data["frontend_release"]
        if probe["database_sha256"] != database or probe["launch_sha256"] != launch:
            raise ValueError("Live database or launch differs from the verified deployment")
        if instance is not None and instance != current:
            raise ValueError("Listener changed during verification")
        instance = current
    if verify_checkout(revision) != digest:
        raise ValueError("Checkout changed during verification")

    receipt = {
        "revision": revision, "instance": instance,
        "database_sha256": database, "launch_sha256": launch,
        "schema_sha256": digest, "verified_at": int(time.time()),
    }
    RECEIPT_PATH.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=RECEIPT_PATH.parent)
    try:
        try:
            with os.fdopen(fd, "w", encoding="utf-8", closefd=False) as stream:
                json.dump(receipt, stream)
        finally:
            # Even a failed fdopen must release the Windows file handle.
            os.close(fd)
        # No fallible cleanup after the API can see the new receipt.
        os.replace(tmp, RECEIPT_PATH)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--revision", required=True)
    parser.add_argument("--launch-id", required=True)
    args = parser.parse_args()
    try:
        if os.name != "nt" or ROOT != Path(r"C:\final") or Path.cwd() != BACKEND:
            raise ValueError("Wrong host or working directory")
        verify_and_publish(args.revision, args.launch_id)
    except Exception:
        # Native driver / Alembic errors can contain connection details.
        print("Frontend release evidence could not be verified.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

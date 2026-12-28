# app/api/v1/endpoints/health.py
from __future__ import annotations

import os
import re
from functools import lru_cache
from hashlib import sha256
from threading import Lock
from typing import Any, Literal
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel
from sqlalchemy import text

from app.core import frontend_release
from app.db.session import engine

router = APIRouter(tags=["health"])

# Keep the revision of the running process even if its checkout changes later.
_startup_revision = os.getenv("APP_GIT_REVISION", "")
if not re.fullmatch(r"[0-9a-f]{40}", _startup_revision):
    _startup_revision = ""


def _launch_digest() -> str:
    launch_id = os.getenv("APP_FRONTEND_LAUNCH_ID", "")
    if not re.fullmatch(r"[0-9a-f]{32}", launch_id):
        return ""
    return sha256(launch_id.encode("ascii")).hexdigest()


_startup_launch = _launch_digest()
_proof_lock = Lock()


@lru_cache(maxsize=1)
def _process_instance(_pid: int) -> str:
    # Forked workers must not reuse a parent's deployment receipt.
    return uuid4().hex


def _release_proof(
    request: Request, challenge: str, database_sha256: str
) -> dict[str, Any]:
    # FastAPI can serve the API with public docs disabled. Only compute the
    # contract on the first explicit challenge, never on routine health polls.
    app = request.app
    with _proof_lock:
        instance = _process_instance(os.getpid())
        digest = getattr(app.state, "frontend_release_digest", None)
        if digest is None:
            digest = frontend_release.schema_digest(app.openapi())
            app.state.frontend_release_digest = digest
    identity = {
        "instance": instance,
        "schema_sha256": digest,
        "database_sha256": database_sha256,
        "launch_sha256": _startup_launch,
    }
    verified_at = frontend_release.verified_at(revision=_startup_revision, **identity)
    proof: dict[str, Any] = {
        "challenge": challenge,
        **identity,
        "ready": verified_at is not None,
    }
    if verified_at is not None:
        proof["verified_at"] = verified_at
    return proof


class HealthUnavailable(BaseModel):
    ok: Literal[False]
    db: Literal["unavailable"]
    revision: str | None = None


@router.get(
    "/health",
    summary="Простой healthcheck + проверка БД",
    response_model=dict[str, Any],
    responses={
        503: {"model": HealthUnavailable, "description": "Database unavailable"}
    },
)
def get_health(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    health: dict[str, Any] = {"ok": True, "db": "ok"}
    challenges = request.query_params.getlist("frontend_release")
    challenge = challenges[0] if len(challenges) == 1 else ""
    database_sha256 = None
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
            if _startup_revision and _startup_launch and re.fullmatch(
                r"[0-9a-f]{32}", challenge
            ):
                try:
                    database_sha256 = frontend_release.database_digest(conn)
                except Exception:
                    # An unreadable or ambiguous revision holds the release
                    # without changing the result of the ordinary DB probe.
                    database_sha256 = None
    except Exception:
        response.status_code = 503
        health = {"ok": False, "db": "unavailable"}
    if _startup_revision:
        health["revision"] = _startup_revision
        if health["ok"] and database_sha256 is not None:
            try:
                health["frontend_release"] = _release_proof(
                    request, challenge, database_sha256
                )
            except Exception:
                # No proof means no promotion. Leave ordinary readiness intact
                # and never expose schema errors or host details to the caller.
                return health
    return health


# Небольшой алиас — кое-где фронт стучится в /status
@router.get("/status", summary="Короткий статус сервера", response_model=dict[str, Any])
def get_status():
    return {"status": "ok"}

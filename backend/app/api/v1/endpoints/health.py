# app/api/v1/endpoints/health.py
from __future__ import annotations

import os
import re
from functools import lru_cache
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

_proof_lock = Lock()


@lru_cache(maxsize=1)
def _process_instance(_pid: int) -> str:
    # Forked workers must not reuse a parent's deployment receipt.
    return uuid4().hex


def _release_proof(request: Request, challenge: str) -> dict[str, Any]:
    # FastAPI can serve the API with public docs disabled. Only compute the
    # contract on the first explicit challenge, never on routine health polls.
    app = request.app
    with _proof_lock:
        instance = _process_instance(os.getpid())
        digest = getattr(app.state, "frontend_release_digest", None)
        if digest is None:
            digest = frontend_release.schema_digest(app.openapi())
            app.state.frontend_release_digest = digest
    verified_at = frontend_release.verified_at(_startup_revision, instance, digest)
    proof = {
        "challenge": challenge,
        "instance": instance,
        "schema_sha256": digest,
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
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception:
        response.status_code = 503
        health = {"ok": False, "db": "unavailable"}
    if _startup_revision:
        health["revision"] = _startup_revision
        challenges = request.query_params.getlist("frontend_release")
        if health["ok"] and len(challenges) == 1 and re.fullmatch(
            r"[0-9a-f]{32}", challenges[0]
        ):
            try:
                health["frontend_release"] = _release_proof(request, challenges[0])
            except Exception:
                # No proof means no promotion. Leave ordinary readiness intact
                # and never expose schema errors or host details to the caller.
                return health
    return health


# Небольшой алиас — кое-где фронт стучится в /status
@router.get("/status", summary="Короткий статус сервера", response_model=dict[str, Any])
def get_status():
    return {"status": "ok"}

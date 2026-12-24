# app/api/v1/endpoints/health.py
from __future__ import annotations

import os
import re
from typing import Any, Literal

from fastapi import APIRouter, Response
from pydantic import BaseModel
from sqlalchemy import text

from app.db.session import engine

router = APIRouter(tags=["health"])

# Keep the revision of the running process even if its checkout changes later.
_startup_revision = os.getenv("APP_GIT_REVISION", "")
if not re.fullmatch(r"[0-9a-f]{40}", _startup_revision):
    _startup_revision = ""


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
def get_health(response: Response):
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
    return health


# Небольшой алиас — кое-где фронт стучится в /status
@router.get("/status", summary="Короткий статус сервера", response_model=dict[str, Any])
def get_status():
    return {"status": "ok"}

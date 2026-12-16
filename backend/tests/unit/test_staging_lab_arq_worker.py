"""Offline checks for the protected Lab staging worker. No Telegram or Redis access."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import os
import secrets
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy.engine import make_url

SCRIPTS = Path(__file__).resolve().parents[3] / "ops" / "scripts"
SPEC = importlib.util.spec_from_file_location(
    "lab_worker", SCRIPTS / "staging_lab_arq_worker.py"
)
assert SPEC and SPEC.loader
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)
SHA = "a" * 40
URL = "postgresql+psycopg://lab_seed_runtime@postgres:5432/miniapp_synthetic"


def environment():
    return {
        "ENV": "staging",
        "APP_VERSION": SHA,
        "ARQ_REDIS_URL": "redis://redis:6379/0",
        "DATABASE_URL": URL,
        "TRUSTED_DB_RUNTIME_ROLE": "lab_seed_runtime",
        "TRUSTED_DB_SCHEMA": "public",
        "TRUSTED_DB_SCHEMA_OWNER": "pg_database_owner",
        "PGTZ": "UTC",
    }


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("ENV", "production"),
        ("APP_VERSION", "b" * 40),
        ("ARQ_REDIS_URL", "redis://redis:6379/1"),
        ("DATABASE_URL", URL.replace("lab_seed_runtime", "miniapp_synthetic")),
        ("DATABASE_URL", URL.replace("@", ":unexpected@")),
        ("DATABASE_URL", URL.replace("@postgres", "@other")),
        ("DATABASE_URL", URL + "?host=other"),
        ("DATABASE_URL", URL + "_other"),
        ("TRUSTED_DB_RUNTIME_ROLE", "miniapp_synthetic"),
        ("TRUSTED_DB_SCHEMA", "other"),
        ("TRUSTED_DB_SCHEMA_OWNER", "other"),
        ("PGTZ", "localtime"),
        ("TELEGRAM_BOT_TOKEN", "unexpected"),
    ],
)
def test_preflight_rejects_environment_drift(key, value):
    with pytest.raises(ValueError):
        worker.check_environment("preflight", SHA, {**environment(), key: value})


def test_owner_is_only_for_tokenless_setup():
    env = environment()
    with pytest.raises(ValueError):
        worker.check_environment("worker", SHA, env)
    with pytest.raises(ValueError):
        worker.check_environment("provision", SHA, env)
    env["DATABASE_URL"] = URL.replace("lab_seed_runtime", "miniapp_synthetic")
    worker.check_environment("provision", SHA, env)
    env["TELEGRAM_BOT_TOKEN"] = "unexpected"
    for phase in ("provision", "worker", "other"):
        with pytest.raises(ValueError):
            worker.check_environment(phase, SHA, env)


def test_shared_source_is_pinned_before_import():
    source = (
        (SCRIPTS / "staging_miniapp_arq_check.py").read_bytes().replace(b"\r\n", b"\n")
    )
    assert hashlib.sha256(source).hexdigest() == worker.SHARED_SHA256
    with pytest.raises(ValueError):
        worker.load_shared(source + b"\n")


@pytest.mark.parametrize("phase", ["preflight", "worker"])
@pytest.mark.parametrize(
    "failure",
    [None, "role", "audit", "preference", "sent", "database", "redis", "quote"],
)
def test_only_verified_worker_can_dispatch(phase, failure):
    env = environment()
    if phase == "worker":
        env["TELEGRAM_BOT_TOKEN"] = "synthetic-marker"
    shared = MagicMock()
    shared.settings.ARQ_REDIS_URL = (
        "other" if failure == "redis" else env["ARQ_REDIS_URL"]
    )
    shared.settings.TELEGRAM_BOT_TOKEN = env.get("TELEGRAM_BOT_TOKEN")
    db = shared.SessionLocal.return_value.__enter__.return_value
    db.get_bind.return_value.url = make_url(
        URL + ("_other" if failure == "database" else "")
    )
    visit = SimpleNamespace(
        confirmation_channel="telegram",
        reminder_sent_at=1 if failure == "sent" else None,
    )
    user = SimpleNamespace(
        appointment_reminders=failure != "preference", notifications_enabled=True
    )
    shared.fixture.return_value = object(), visit, user
    shared.native_cabinet_view.return_value = failure != "audit"
    shared.run_queue_check = AsyncMock()
    stream = io.BytesIO(secrets.token_hex(32).encode() + b"\nsource")
    with (
        patch.dict(os.environ, env, clear=True),
        patch.object(worker, "load_shared", return_value=shared) as load,
        patch.object(worker, "check_worker") as check,
        patch.object(worker, "check_quote") as quote,
    ):
        if failure == "role":
            check.side_effect = ValueError
        if failure == "quote":
            quote.side_effect = ValueError
        if failure:
            with pytest.raises(ValueError):
                worker.run(phase, SHA, stream)
        else:
            worker.run(phase, SHA, stream)
            check.assert_called_once_with(db)
            quote.assert_called_once_with(db, visit)
        load.assert_called_once_with(b"source")
        if phase == "worker" and not failure:
            shared.run_queue_check.assert_awaited_once_with("worker", db, visit, user)
        else:
            shared.run_queue_check.assert_not_called()
        db.commit.assert_not_called()

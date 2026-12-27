"""Lab and Registrar worker checks without Telegram or Redis access."""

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
@pytest.mark.parametrize(
    "sha,role",
    [
        (SHA, worker.ROLE),
        (worker.REGISTRAR_SHA, worker.REGISTRAR_ROLE),
        (worker.REGISTRAR_11_SHA, worker.REGISTRAR_ROLE),
        (worker.LAB_RELEASE_SHA, worker.REGISTRAR_ROLE),
    ],
)
def test_only_verified_worker_can_dispatch(phase, failure, sha, role):
    env = environment()
    env.update(
        APP_VERSION=sha,
        TRUSTED_DB_RUNTIME_ROLE=role,
        DATABASE_URL=URL.replace(worker.ROLE, role),
    )
    if phase == "worker":
        env["TELEGRAM_BOT_TOKEN"] = "synthetic-marker"
    shared = MagicMock()
    shared.settings.ARQ_REDIS_URL = (
        "other" if failure == "redis" else env["ARQ_REDIS_URL"]
    )
    shared.settings.TELEGRAM_BOT_TOKEN = env.get("TELEGRAM_BOT_TOKEN")
    db = shared.SessionLocal.return_value.__enter__.return_value
    db.get_bind.return_value.url = make_url(
        env["DATABASE_URL"] + ("_other" if failure == "database" else "")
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
                worker.run(phase, sha, stream)
        else:
            worker.run(phase, sha, stream)
            check.assert_called_once_with(db, role)
            quote.assert_called_once_with(db, visit)
        load.assert_called_once_with(b"source")
        if phase == "worker" and not failure:
            shared.run_queue_check.assert_awaited_once_with("worker", db, visit, user)
        else:
            shared.run_queue_check.assert_not_called()
        db.commit.assert_not_called()


def test_registrar_11_role_requires_the_full_candidate_sha():
    sha = "60cfad8a4e1241c8d86beea56291940983593130"
    assert worker.REGISTRAR_11_SHA == sha
    assert worker.runtime_role(sha) == worker.REGISTRAR_ROLE
    assert worker.runtime_role(sha[:-1] + "1") != worker.REGISTRAR_ROLE


@pytest.mark.parametrize("sha", [worker.REGISTRAR_SHA, worker.REGISTRAR_11_SHA])
@pytest.mark.parametrize("bad_role", [worker.ROLE, worker.DB, "postgres"])
def test_registrar_rejects_other_roles_even_when_settings_agree(sha, bad_role):
    env = environment()
    env.update(
        APP_VERSION=sha,
        TRUSTED_DB_RUNTIME_ROLE=bad_role,
        DATABASE_URL=URL.replace(worker.ROLE, bad_role),
    )
    with pytest.raises(ValueError):
        worker.check_environment("preflight", sha, env)


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("TRUSTED_DB_SCHEMA", ""),
        ("TRUSTED_DB_SCHEMA_OWNER", "postgres"),
        ("PGPASSWORD", "unexpected"),
        ("TRUSTED_DB_RUNTIME_ROLE", ""),
        ("PGTZ", "Asia/Tashkent"),
        ("TELEGRAM_BOT_TOKEN", "unexpected"),
        (
            "DATABASE_URL",
            URL.replace(worker.ROLE, worker.REGISTRAR_ROLE) + "?options=x",
        ),
    ],
)
@pytest.mark.parametrize("sha", [worker.REGISTRAR_SHA, worker.REGISTRAR_11_SHA])
def test_registrar_preflight_rejects_misconfiguration(sha, key, value):
    env = environment()
    env.update(
        APP_VERSION=sha,
        TRUSTED_DB_RUNTIME_ROLE=worker.REGISTRAR_ROLE,
        DATABASE_URL=URL.replace(worker.ROLE, worker.REGISTRAR_ROLE),
    )
    env[key] = value
    with pytest.raises(ValueError):
        worker.check_environment("preflight", sha, env)


def test_registrar_refuses_extra_reads_before_checking_the_visit():
    """A bootstrap grant left in place must stop the worker before dispatch."""
    db = MagicMock()
    db.execute.return_value.one.return_value = (
        worker.DB,
        worker.REGISTRAR_ROLE,
        worker.REGISTRAR_ROLE,
        "UTC",
        "on",
    )
    db.scalars.return_value = [
        "patients",
        "visits",
        "doctors",
        "users",
        "telegram_users",
        "patient_onboarding_requests",
        "patient_access_audit_logs",
        "telegram_configs",
        "clinic_settings",
        "visit_services",
        "payments",
    ]
    with patch("app.services.encounter_benefit_net.require_postgres_quote_capability"):
        with pytest.raises(ValueError):
            worker.check_worker(db, worker.REGISTRAR_ROLE)
    db.scalars.assert_called_once()
    db.scalar.assert_not_called()

"""Check 5 guardrails without a Docker daemon, Redis or a database."""

import importlib.util
import io
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "check_staging_reminder", ROOT / "ops/scripts/check_staging_reminder.py"
)
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


@pytest.mark.parametrize("phase", ["prepare", "worker", "verify"])
def test_loopback_only(phase):
    probe.isolated(phase, {"lo"}, {"ENV": "staging"})
    with pytest.raises(RuntimeError):
        probe.isolated(phase, {"lo", "eth0"}, {"ENV": "staging"})


@pytest.mark.parametrize(
    "overrides",
    [
        {"ENV": "production"},
        {"DATABASE_URL": "unexpected"},
        {"PGPASSWORD": "unexpected"},
        {"SENTRY_DSN": "unexpected"},
        {"TELEGRAM_BOT_TOKEN": "unexpected"},
    ],
)
def test_reject_ambient_targets(overrides):
    with pytest.raises(RuntimeError):
        probe.isolated("worker", {"lo"}, {"ENV": "staging", **overrides})


def test_only_builtin_mock():
    class Mock:
        pass

    class Other(Mock):
        pass

    provider = Mock()
    manager = SimpleNamespace(
        providers={"mock": provider}, get_provider=lambda: provider
    )
    assert probe.mock_only(manager, Mock) is provider
    manager.providers["other"] = Other()
    with pytest.raises(RuntimeError):
        probe.mock_only(manager, Mock)
    provider = Other()
    manager.providers = {"mock": provider}
    with pytest.raises(RuntimeError):
        probe.mock_only(manager, Mock)


def test_missing_key_fails_closed(monkeypatch):
    monkeypatch.setattr(probe.sys, "stdin", io.StringIO(""))
    with pytest.raises(RuntimeError):
        probe.read_key()

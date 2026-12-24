"""Exercise the disposable CI boundary without a production or staging connection."""

import importlib.util
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github/workflows"
SCRIPT = ROOT / "scripts/ci/prepare_chaos_financial_roles.py"


@pytest.fixture
def setup(monkeypatch):
    spec = importlib.util.spec_from_file_location("chaos_setup", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setenv(
        "DATABASE_URL", "postgresql+psycopg://clinic@localhost:5432/clinicdb"
    )
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("GITHUB_JOB", "chaos-real")
    monkeypatch.setenv("RUNNER_ENVIRONMENT", "github-hosted")
    monkeypatch.setenv("TESTING", "1")
    monkeypatch.syspath_prepend(str(ROOT))
    return module


@pytest.mark.parametrize(
    "key,value",
    [
        ("GITHUB_ACTIONS", "false"),
        ("GITHUB_JOB", "other"),
        ("RUNNER_ENVIRONMENT", "self-hosted"),
        ("TESTING", "0"),
        ("DATABASE_URL", "postgresql+psycopg://clinic@other:5432/clinicdb"),
        ("DATABASE_URL", "postgresql+psycopg://clinic@localhost:5432/other"),
        (
            "DATABASE_URL",
            "postgresql+psycopg://clinic@localhost:5432/clinicdb?host=other",
        ),
        ("DATABASE_URL", "postgresql+psycopg://other@localhost:5432/clinicdb"),
    ],
)
def test_reject_unexpected_target_before_connecting(setup, monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    with patch.object(setup, "create_engine") as connect:
        with pytest.raises(RuntimeError, match="isolated chaos job"):
            setup.main()
        connect.assert_not_called()


def test_reject_existing_database_before_creating_roles(setup):
    with patch.object(setup, "create_engine") as connect:
        engine = connect.return_value
        db = engine.begin.return_value.__enter__.return_value
        db.scalar.return_value = False
        with pytest.raises(RuntimeError, match="fresh chaos"):
            setup.main()
        db.exec_driver_sql.assert_not_called()
        engine.dispose.assert_called_once()


def test_reviewed_role_order_and_no_registrar_grant(setup):
    calls = MagicMock()
    with (
        patch.object(setup, "create_engine") as connect,
        patch("scripts.provision_all_free_backend_role.provision", calls.free),
        patch("scripts.provision_encounter_financial_role.provision", calls.finance),
        patch("scripts.provision_encounter_benefit_role.provision", calls.benefit),
    ):
        engine = connect.return_value
        db = engine.begin.return_value.__enter__.return_value
        db.scalar.return_value = True
        setup.main()
        assert connect.call_args.kwargs["connect_args"]["hostaddr"] == "127.0.0.1"
        assert [c[0] for c in calls.mock_calls] == ["free", "finance", "benefit"]
        assert calls.benefit.call_args.kwargs["enable_registrar_decisions"] is False
        engine.dispose.assert_called_once()


def test_provision_both_clean_databases_before_launch():
    source = (WORKFLOWS / "nightly-chaos-real.yml").read_text(encoding="utf-8")
    _, initial, cold = source.split("alembic upgrade head")
    for section in (initial, cold):
        setup = "python -I -B ../scripts/ci/prepare_chaos_financial_roles.py"
        assert section.count(setup) == 1
        assert section.index(setup) < section.index("nohup python -m uvicorn")
        assert section.index(setup) < section.index("python -m app.scripts.dev_seed")


def test_registrar_workflows_in_mutation_collection():
    source = (WORKFLOWS / "mutation.yml").read_text(encoding="utf-8")
    copy = "cp ../.github/workflows/staging-miniapp-{native-live,pr}.yml .github/workflows/"
    assert source.index(copy) < source.index("mutmut run 2>&1")
    for name in ("native-live", "pr"):
        assert (WORKFLOWS / f"staging-miniapp-{name}.yml").is_file()


def test_mutation_provisioners_cannot_shadow_backend_scripts():
    source = (WORKFLOWS / "mutation.yml").read_text(encoding="utf-8")
    helpers = {path.name for path in (ROOT / "scripts").glob("provision_*")}
    assert "provision_all_free_backend_role.py" in helpers
    assert helpers.isdisjoint(
        path.name for path in (ROOT / "backend/scripts").iterdir()
    )
    start = source.index("for helper in ../scripts/provision_*")
    assert source.index("cp -r scripts mutants/scripts") < start
    assert source.index("cp -r scripts backend/scripts") < start
    assert source.index("ln -s ../mutants/app backend/app") < start
    copy = source.index('cp "$helper" scripts/')
    assert start < copy < source.index("mutmut run 2>&1")

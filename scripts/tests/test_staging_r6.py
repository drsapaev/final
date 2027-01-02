"""Contract checks for the one-shot staging bootstrap, without any network access."""

import importlib
import secrets
from pathlib import Path
from unittest.mock import MagicMock

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def bootstrap(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "backend"))
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    return importlib.import_module("provision_staging_r6")


def environment():
    return {
        "ENV": "staging",
        "R6_PROJECT": "r6-sandbox-1",
        "DATABASE_URL": f"postgresql+psycopg://r6_seed:{secrets.token_hex(32)}@postgres:5432/clinic_r6_staging",
        "R6_SQL_PASSWORD": secrets.token_hex(32),
        "R6_LOGIN_PASSWORD": secrets.token_hex(32),
    }


@pytest.mark.parametrize(
    "change",
    [
        {"host": "localhost"},
        {"username": "r6_api"},
        {"database": "clinicdb"},
        {"port": 55432},
        {"drivername": "postgresql"},
        {"query": {"host": "another"}},
    ],
)
def test_reject_other_cluster_before_connecting(bootstrap, change):
    env = environment()
    url = bootstrap.target(env)
    env["DATABASE_URL"] = url.set(**change).render_as_string(hide_password=False)
    with pytest.raises(RuntimeError, match="isolated"):
        bootstrap.target(env)


@pytest.mark.parametrize(
    "key,value",
    [
        ("ENV", "production"),
        ("R6_PROJECT", "clinic-staging"),
        ("R6_LOGIN_PASSWORD", ""),
        ("R6_SQL_PASSWORD", "invalid"),
    ],
)
def test_reject_other_context(bootstrap, key, value):
    with pytest.raises(RuntimeError):
        bootstrap.target({**environment(), key: value})


def test_refuse_reused_credentials(bootstrap):
    env = environment()
    for secret in (bootstrap.target(env).password, env["R6_LOGIN_PASSWORD"]):
        with pytest.raises(RuntimeError, match="independent"):
            bootstrap.target({**env, "R6_SQL_PASSWORD": secret})


def test_api_is_not_the_migrator():
    services = yaml.safe_load((ROOT / "ops/compose.staging.r6.yml").read_text())[
        "services"
    ]
    backend = services["backend"]
    env = backend["environment"]
    assert env["TRUSTED_DB_RUNTIME_ROLE"] == "r6_api"
    assert "r6_api:${R6_SQL_PASSWORD:" in env["DATABASE_URL"]
    assert "POSTGRES_PASSWORD" not in str(backend)
    assert "R6_LOGIN_PASSWORD" not in str(backend)
    assert env["RUN_ALEMBIC_ON_START"] == env["ENSURE_ADMIN"] == "0"
    assert (
        backend["depends_on"]["r6-init"]["condition"]
        == "service_completed_successfully"
    )
    assert "r6_seed:" in services["r6-init"]["environment"]["DATABASE_URL"]
    assert services["worker"]["profiles"] == ["r6-disabled"]
    assert services["worker"]["environment"]["DATABASE_URL"] == ""


def test_bootstrap_requires_current_single_head(bootstrap, monkeypatch):
    from alembic.script import ScriptDirectory

    monkeypatch.setenv("DATABASE_URL", "postgresql+psycopg://synthetic@127.0.0.1:1/clinic_test_metadata")
    heads = ScriptDirectory(str(ROOT / "backend" / "alembic")).get_heads()
    assert heads == [bootstrap.HEAD]


@pytest.mark.parametrize(
    "rows",
    [
        [],
        [("0178_visit_start_patient",)],
        [("0179_registrar_cart_total",)],
        [("0180_free_visit_guard",)],
        [("0181_diagnostic_study",)],
        [("0181_cart_rls_visibility",)],
        [("0182_repeat_study",)],
        [("0182_repeat_study",), ("0181_cart_rls_visibility",)],
        [("0182_repeat_study",), ("0181_diagnostic_study",)],
    ],
)
def test_install_rejects_revision_drift_before_writes(bootstrap, monkeypatch, rows):
    engine = MagicMock()
    db = engine.begin.return_value.__enter__.return_value
    monkeypatch.setattr(bootstrap, "check_identity", lambda conn: None)
    db.exec_driver_sql.return_value.all.return_value = rows

    with pytest.raises(RuntimeError, match="Unexpected migration state"):
        bootstrap.install(engine, secrets.token_hex(32), secrets.token_hex(32))

    db.exec_driver_sql.assert_called_once_with(
        "SELECT version_num FROM public.alembic_version"
    )

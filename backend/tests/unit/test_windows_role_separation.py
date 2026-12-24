"""Windows split mode must never substitute a more privileged profile."""

from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy.engine import URL

from app.db import windows_roles as roles


def endpoint(login):
    return URL.create(
        "postgresql+psycopg",
        username=login,
        password="SYNTHETIC-profile",
        host="127.0.0.1",
        port=5432,
        database="clinic_prod_local",
    ).render_as_string(hide_password=False)


def settings():
    return SimpleNamespace(
        WINDOWS_POSTGRES_ROLE_SPLIT=True,
        TRUSTED_DB_SCHEMA="public",
        TRUSTED_DB_SCHEMA_OWNER="pg_database_owner",
        TRUSTED_DB_OWNER_MEMBERS=(),
        TRUSTED_DB_RUNTIME_ROLE=roles.RUNTIME,
        AUTO_BACKUP_ENABLED=False,
    )


@pytest.mark.parametrize("login", [roles.READER, roles.MIGRATOR, "clinic_local_app"])
def test_no_privileged_fallback(login):
    with pytest.raises(roles.RoleBoundaryError):
        roles.split_enabled(settings(), endpoint(login))


def test_existing_installation_is_not_switched_by_import():
    config = settings()
    config.WINDOWS_POSTGRES_ROLE_SPLIT = False
    assert not roles.split_enabled(config, endpoint("clinic_local_app"))
    for login in (roles.MIGRATOR, roles.READER, roles.RUNTIME):
        with pytest.raises(roles.RoleBoundaryError):
            roles.split_enabled(config, endpoint(login))


@pytest.mark.parametrize(
    "field,value",
    [
        ("TRUSTED_DB_SCHEMA", "other"),
        ("TRUSTED_DB_SCHEMA_OWNER", None),
        ("TRUSTED_DB_RUNTIME_ROLE", roles.MIGRATOR),
        ("TRUSTED_DB_OWNER_MEMBERS", ["other"]),
        ("AUTO_BACKUP_ENABLED", True),
    ],
)
def test_runtime_requires_separate_anchors(field, value):
    config = settings()
    assert roles.split_enabled(config, endpoint(roles.RUNTIME))
    setattr(config, field, value)
    with pytest.raises(roles.RoleBoundaryError):
        roles.split_enabled(config, endpoint(roles.RUNTIME))


@pytest.mark.parametrize(
    "suffix", ["?host=localhost", "?options=-crole%3Dother", "?service=other", "_other"]
)
def test_target_cannot_be_overridden(suffix):
    with pytest.raises(roles.RoleBoundaryError):
        roles.local_url(endpoint(roles.READER) + suffix, roles.READER)


def test_migration_file_is_mandatory_and_single_purpose(tmp_path: Path, monkeypatch):
    path = tmp_path / "migration.env"
    monkeypatch.setattr(roles, "MIGRATION_FILE", path)
    monkeypatch.setenv("DATABASE_URL", endpoint(roles.RUNTIME))
    monkeypatch.setenv("MIGRATION_DATABASE_URL", endpoint(roles.MIGRATOR))
    with pytest.raises(roles.RoleBoundaryError):
        roles.migration_url()
    for value in (
        "",
        "SYNTHETIC-invalid",
        endpoint(roles.RUNTIME),
        endpoint(roles.READER),
        endpoint(roles.MIGRATOR) + "\nDATABASE_URL=other",
    ):
        path.write_text("MIGRATION_DATABASE_URL=" + value, encoding="utf-8")
        with pytest.raises(roles.RoleBoundaryError) as err:
            roles.migration_url()
        assert "SYNTHETIC" not in str(err.value)
    path.write_text(
        "MIGRATION_DATABASE_URL=" + endpoint(roles.MIGRATOR), encoding="utf-8"
    )
    assert roles.migration_url() == endpoint(roles.MIGRATOR)


def test_runtime_backup_and_restore_cannot_reuse_application_credentials(monkeypatch):
    from app.core.config import settings as config
    from app.services.backup_service import BackupSecurityError, _get_database_url

    monkeypatch.setattr(config, "WINDOWS_POSTGRES_ROLE_SPLIT", True)
    monkeypatch.setattr(config, "DATABASE_URL", endpoint(roles.RUNTIME))
    with pytest.raises(BackupSecurityError):
        _get_database_url()


def recovery_url(role):
    return URL.create(
        "postgresql+psycopg",
        role,
        "SYNTHETIC-profile",
        "127.0.0.1",
        25432,
        "kosmed_recovery",
    ).render_as_string(hide_password=False)


def test_pg1712_is_an_explicit_indivisible_profile(monkeypatch, tmp_path):
    config = settings()
    raw = recovery_url("km17_app")
    with pytest.raises(roles.RoleBoundaryError):
        roles.split_enabled(config, raw)
    config.TRUSTED_DB_RUNTIME_ROLE = "km17_app"
    with pytest.raises(roles.RoleBoundaryError):
        roles.split_enabled(config, raw)
    config.TRUSTED_DB_SCHEMA_OWNER = "km17_owner"
    assert roles.split_enabled(config, raw)
    for bad in (
        endpoint("km17_app"),
        endpoint(roles.RUNTIME),
        raw + "?service=other",
        raw.replace("25432", "5432"),
        raw.replace("kosmed_recovery", "clinic_prod_local"),
        raw.replace("127.0.0.1", "localhost"),
        recovery_url("km17_migrator"),
    ):
        with pytest.raises(roles.RoleBoundaryError):
            roles.split_enabled(config, bad)
    legacy, new = tmp_path / "legacy.env", tmp_path / "recovery.env"
    monkeypatch.setattr(roles, "MIGRATION_FILE", legacy)
    monkeypatch.setattr(roles, "RECOVERY_MIGRATION_FILE", new)
    legacy.write_text("MIGRATION_DATABASE_URL=" + endpoint(roles.MIGRATOR))
    with pytest.raises(roles.RoleBoundaryError):
        roles.migration_url("km17_app")
    for bad in (raw, endpoint(roles.MIGRATOR), recovery_url("km17_backup")):
        new.write_text("MIGRATION_DATABASE_URL=" + bad)
        with pytest.raises(roles.RoleBoundaryError):
            roles.migration_url("km17_app")
    migration = recovery_url("km17_migrator")
    new.write_text("MIGRATION_DATABASE_URL=" + migration)
    assert roles.migration_url("km17_app") == migration
    assert roles.migration_url() == endpoint(roles.MIGRATOR)


@pytest.mark.parametrize(
    "user",
    [
        "km17_app",
        "km17_migrator",
        "km17_reader",
        "km17_backup",
        "km17_owner",
        "km17_admin",
    ],
)
def test_pg1712_cannot_fall_back_to_shared_credentials(user):
    config = settings()
    config.WINDOWS_POSTGRES_ROLE_SPLIT = False
    for raw in (recovery_url(user), endpoint(user), recovery_url("other")):
        with pytest.raises(roles.RoleBoundaryError):
            roles.split_enabled(config, raw)
    with pytest.raises(roles.RoleBoundaryError):
        roles.local_url(recovery_url(user), roles.READER)
    if user not in ("km17_app", "km17_migrator", "km17_reader"):
        with pytest.raises(roles.RoleBoundaryError):
            roles.local_url(recovery_url(user), user)

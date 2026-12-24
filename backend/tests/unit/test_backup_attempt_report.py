"""Scheduled-run diagnostics use only synthetic archives and mocked I/O."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import runpy
import subprocess
import sys
from contextlib import nullcontext
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from cryptography.fernet import Fernet

from app.services import r2_uploader


@pytest.fixture
def backup(tmp_path, monkeypatch):
    script = Path(__file__).resolve().parents[3] / "ops/scripts/backup_local_to_r2.py"
    spec = importlib.util.spec_from_file_location("backup_attempt_runner", script)
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    monkeypatch.setattr(runner, "ROOT", tmp_path)
    monkeypatch.setattr(sys, "path", list(sys.path))
    values = {
        "DATABASE_URL": "postgresql://clinic_local_app:SYNTHETIC-NOT-A-SECRET@127.0.0.1:5432/clinic_prod_local",
        "ENCRYPTION_KEY": Fernet.generate_key().decode(),
        "R2_ACCOUNT_ID": "SYNTHETIC-account",
        "R2_ACCESS_KEY_ID": "SYNTHETIC-access",
        "R2_SECRET_ACCESS_KEY": "SYNTHETIC-secret",
    }
    for name in (*r2_uploader._REQUIRED_VARS, "R2_BUCKET"):
        monkeypatch.setenv(name, "SYNTHETIC-placeholder")
    monkeypatch.setattr(runner, "dotenv_values", lambda _: values)
    monkeypatch.setattr(
        runner,
        "_verified_snapshot",
        lambda url, schemas: nullcontext(
            ("SYNTHETIC", {("public", "fixture"): 1}, set())
        ),
    )

    def fake_subprocess(command, **kwargs):
        assert command[0] in (runner.PG_DUMP, runner.PG_RESTORE)
        if "--data-only" in command:
            data = b'COPY "public"."fixture" ("id") FROM stdin;\n1\n\\.\n'
            return subprocess.CompletedProcess(command, 0, data, b"")
        return subprocess.CompletedProcess(command, 0, b"PGDMP-SYNTHETIC-archive", b"")

    process = Mock(side_effect=fake_subprocess)
    upload = Mock(return_value={})
    monkeypatch.setattr(runner.subprocess, "run", process)
    monkeypatch.setattr(r2_uploader, "upload_file", upload)
    directory = tmp_path / "backups"
    directory.mkdir()
    argv = [
        "--backup-dir",
        str(directory),
        "--source",
        "local",
        "--schema",
        "public",
        "--offsite-r2",
    ]
    return SimpleNamespace(
        runner=runner, directory=directory, argv=argv, process=process, upload=upload
    )


def read_attempt(backup):
    return json.loads((backup.directory / backup.runner.ATTEMPT_FILENAME).read_text())


def test_success_records_exit_and_running_stage_before_network_call(backup):
    def upload(**kwargs):
        report = read_attempt(backup)
        assert report["state"] == "running"
        assert report["stage"] == "offsite_verification"
        assert report["exit_code"] is None
        assert report["finished_at_utc"] is None

    backup.upload.side_effect = upload
    assert backup.runner.main(backup.argv) == 0
    report = read_attempt(backup)
    assert (report["state"], report["stage"], report["exit_code"]) == (
        "succeeded",
        "completed",
        0,
    )
    assert report["failure_kind"] is None
    assert datetime.fromisoformat(report["started_at_utc"]).tzinfo is not None
    assert datetime.fromisoformat(report["finished_at_utc"]) >= datetime.fromisoformat(
        report["started_at_utc"]
    )
    assert set(report) == {
        "version",
        "run_id",
        "started_at_utc",
        "updated_at_utc",
        "finished_at_utc",
        "state",
        "stage",
        "exit_code",
        "failure_kind",
    }
    assert not list(backup.directory.glob(".backup-attempt-*.tmp"))


@pytest.mark.parametrize(
    ("prefix", "category"),
    [
        ("", "other"),
        ("password authentication failed: ", "authentication"),
        (
            "query would be affected by row-level security policy for table ",
            "permission",
        ),
    ],
)
def test_dump_failure_is_recorded_without_stderr(backup, capsys, prefix, category):
    private = "SYNTHETIC-private-database-details"
    backup.process.side_effect = None
    backup.process.return_value = subprocess.CompletedProcess(
        [], 17, b"", (prefix + private).encode()
    )
    assert backup.runner.main(backup.argv) == 1
    report = read_attempt(backup)
    assert (report["state"], report["stage"], report["exit_code"]) == (
        "failed",
        "database_dump",
        1,
    )
    assert report["database_dump_error"] == {
        "reason": "nonzero_exit",
        "category": category,
        "return_code": 17,
    }
    assert private not in json.dumps(report) + capsys.readouterr().out
    backup.upload.assert_not_called()


@pytest.mark.parametrize("reason", ["not_started", "invalid_archive"])
def test_dump_failure_has_fixed_reason_without_io_details(backup, capsys, reason):
    private = "SYNTHETIC-private-subprocess-detail"
    if reason == "not_started":
        backup.process.side_effect = OSError(private)
    else:
        backup.process.side_effect = None
        backup.process.return_value = subprocess.CompletedProcess(
            [], 0, private.encode(), b""
        )
    assert backup.runner.main(backup.argv) == 1
    report = read_attempt(backup)
    assert (report["state"], report["stage"]) == ("failed", "database_dump")
    assert report["database_dump_error"] == {"reason": reason}
    assert private not in json.dumps(report) + capsys.readouterr().out
    backup.upload.assert_not_called()


def test_failed_cloud_upload_preserves_previous_success_manifest(backup):
    assert backup.runner.main(backup.argv) == 0
    manifest = backup.directory / "last_backup_report.json"
    previous_success = manifest.read_bytes()
    backup.upload.side_effect = RuntimeError("SYNTHETIC-private-upload-details")
    assert backup.runner.main(backup.argv) == 1
    report = read_attempt(backup)
    assert report["stage"] == "offsite_verification"
    assert report["state"] == "failed"
    assert manifest.read_bytes() == previous_success


def test_failure_after_verified_upload_identifies_manifest_stage(
    backup, monkeypatch, capsys
):
    original_replace = backup.runner.os.replace
    manifest = backup.directory / "last_backup_report.json"
    previous = '{"SYNTHETIC": "previous-success-record"}'
    manifest.write_text(previous)

    def replace(source, destination):
        if Path(destination).name == "last_backup_report.json":
            raise PermissionError("SYNTHETIC-private-filesystem-details")
        return original_replace(source, destination)

    monkeypatch.setattr(backup.runner.os, "replace", replace)
    assert backup.runner.main(backup.argv) == 1
    backup.upload.assert_called_once()
    report = read_attempt(backup)
    assert (report["stage"], report["exit_code"]) == ("success_manifest", 1)
    assert (
        "SYNTHETIC-private-filesystem-details"
        not in json.dumps(report) + capsys.readouterr().out
    )
    assert manifest.read_text() == previous


@pytest.mark.parametrize("backup_exit", [0, 1])
def test_attempt_io_failure_preserves_backup_exit_and_previous_record(
    backup, monkeypatch, capsys, backup_exit
):
    report_path = backup.directory / backup.runner.ATTEMPT_FILENAME
    previous = '{"version": 1, "state": "previous"}'
    report_path.write_text(previous)
    original_replace = backup.runner.os.replace

    def replace(source, destination):
        if Path(destination).name == backup.runner.ATTEMPT_FILENAME:
            raise PermissionError("SYNTHETIC-private-journal-details")
        return original_replace(source, destination)

    monkeypatch.setattr(backup.runner.os, "replace", replace)
    if backup_exit:
        backup.upload.side_effect = RuntimeError("SYNTHETIC-failure")
    assert backup.runner.main(backup.argv) == backup_exit
    assert report_path.read_text() == previous
    assert not list(backup.directory.glob(".backup-attempt-*.tmp"))
    output = capsys.readouterr().out
    assert output.count("BACKUP ATTEMPT REPORT UNAVAILABLE") == 1
    assert "SYNTHETIC-private-journal-details" not in output


def test_unexpected_failure_has_safe_category_and_last_stage(
    backup, monkeypatch, capsys
):
    def fail(*args, **kwargs):
        raise RuntimeError("SYNTHETIC-private-runtime-details")

    monkeypatch.setattr(backup.runner, "dotenv_values", fail)
    assert backup.runner.main(backup.argv) == 1
    report = read_attempt(backup)
    assert (report["stage"], report["failure_kind"]) == (
        "configuration",
        "unexpected_exception",
    )
    assert (
        "SYNTHETIC-private-runtime-details"
        not in json.dumps(report) + capsys.readouterr().out
    )


def test_interruption_records_exit_130(backup):
    backup.process.side_effect = KeyboardInterrupt
    assert backup.runner.main(backup.argv) == 130
    report = read_attempt(backup)
    assert (report["stage"], report["exit_code"], report["failure_kind"]) == (
        "database_dump",
        130,
        "interrupted",
    )


def test_verified_dump_pins_snapshot_and_limits_schemas(backup, monkeypatch):
    monkeypatch.setenv("PGOPTIONS", "-c role=SYNTHETIC")
    assert backup.runner.main(backup.argv) == 0
    command = backup.process.call_args_list[0]
    assert "--snapshot=SYNTHETIC" in command.args[0]
    assert "--enable-row-security" in command.args[0]
    assert [v for v in command.args[0] if v.startswith("--schema=")] == [
        "--schema=public"
    ]
    assert "PGOPTIONS" not in command.kwargs["env"]


@pytest.mark.parametrize("reason", ["policy", "rows", "sequence"])
def test_no_publication_or_retention_if_coverage_unknown(backup, monkeypatch, reason):
    def proof(url, schemas):
        if reason == "policy":
            raise backup.runner._CoverageError
        counts = {("public", "fixture"): 2 if reason == "rows" else 1}
        sequences = {("public", "required")} if reason == "sequence" else set()
        return nullcontext(("SYNTHETIC", counts, sequences))

    manifest = backup.directory / "last_backup_report.json"
    manifest.write_bytes(b"SYNTHETIC-prior")
    monkeypatch.setattr(backup.runner, "_verified_snapshot", proof)
    assert backup.runner.main(backup.argv) == 1
    assert manifest.read_bytes() == b"SYNTHETIC-prior"
    assert not list(backup.directory.glob("*.dump.enc"))
    backup.upload.assert_not_called()
    if reason == "policy":
        backup.process.assert_not_called()


def test_local_only_success_is_not_cloud_success_evidence(backup):
    assert backup.runner.main(backup.argv[:-1]) == 0
    assert read_attempt(backup)["state"] == "succeeded"
    backup.upload.assert_not_called()
    assert not (backup.directory / "last_backup_report.json").exists()


def test_paired_backup_requires_opt_in_and_has_its_own_retention(backup, monkeypatch):
    root = Path(__file__).resolve().parents[3]
    monkeypatch.setattr(backup.runner, "ROOT", root)
    public = backup.directory / "local_prod_schema_public_old.dump.enc"
    public.write_bytes(b"SYNTHETIC-previous")
    monkeypatch.setattr(backup.runner, "KEEP", 1)
    assert backup.runner.main([*backup.argv, "--include-capabilities"]) == 0
    command = backup.process.call_args_list[0].args[0]
    assert [v for v in command if v.startswith("--schema=")] == [
        "--schema=public",
        "--schema=clinic_internal_5fb2309029087ddd402703a4392c9faa",
    ]
    assert public.exists()
    report = json.loads((backup.directory / "last_backup_report.json").read_text())
    assert report["schema"] == "public+capabilities"
    assert report["r2_key"].startswith("daily/encrypted-paired/local_prod_paired_")


def test_invalid_paired_scope_never_connects(backup):
    assert (
        backup.runner.main(
            ["--include-capabilities", "--backup-dir", str(backup.directory)]
        )
        == 1
    )
    backup.process.assert_not_called()
    backup.upload.assert_not_called()


def test_cli_exit_code_and_preflight_failure_are_recorded(backup, monkeypatch):
    script = Path(backup.runner.__file__)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            str(script),
            "--backup-dir",
            str(backup.directory),
            "--schema",
            "SYNTHETIC-invalid-schema",
        ],
    )
    with pytest.raises(SystemExit) as stopped:
        runpy.run_path(str(script), run_name="__main__")
    assert stopped.value.code == 1
    report = read_attempt(backup)
    assert (report["stage"], report["state"], report["exit_code"]) == (
        "preflight",
        "failed",
        1,
    )
    backup.process.assert_not_called()


@pytest.mark.parametrize(
    "outcome",
    ["upload_failed", "manifest_failed", "local_only", "verified", "cleanup_failed"],
)
def test_only_verified_manifest_replacement_allows_retention(
    backup, monkeypatch, outcome
):
    monkeypatch.setattr(backup.runner, "KEEP", 3)
    manifest = backup.directory / "last_backup_report.json"
    previous_manifest = b'{"archive": "local_prod_schema_public_previous.dump.enc"}'
    manifest.write_bytes(previous_manifest)
    previous_paths = []
    for index in range(3):
        name = "previous" if index == 2 else f"older{index}"
        path = backup.directory / f"local_prod_schema_public_{name}.dump.enc"
        path.write_bytes(f"SYNTHETIC-PREVIOUS-{index}".encode())
        backup.runner.os.utime(path, (100 + index, 100 + index))
        previous_paths.append(path)

    seen = []
    real_replace = backup.runner.os.replace
    real_unlink = Path.unlink

    def upload(*, key, filepath):
        assert key.endswith(filepath.name)
        assert manifest.read_bytes() == previous_manifest
        assert all(path.exists() for path in previous_paths)
        seen.append("upload")
        if outcome == "upload_failed":
            raise RuntimeError("SYNTHETIC-UPLOAD-FAILURE")

    def replace(source, destination):
        if Path(destination) != manifest:
            return real_replace(source, destination)
        assert all(path.exists() for path in previous_paths)
        assert manifest.read_bytes() == previous_manifest
        if outcome == "manifest_failed":
            seen.append("manifest-failed")
            raise PermissionError("SYNTHETIC-MANIFEST-FAILURE")
        result = real_replace(source, destination)
        seen.append("manifest-replaced")
        return result

    def unlink(path, *args, **kwargs):
        if path in previous_paths:
            seen.append("prune")
            report = json.loads(manifest.read_bytes())
            assert report["r2_verified"] is True
            assert (backup.directory / report["archive"]).is_file()
            if outcome == "cleanup_failed":
                raise PermissionError("SYNTHETIC-CLEANUP-FAILURE")
        return real_unlink(path, *args, **kwargs)

    backup.upload.side_effect = upload
    monkeypatch.setattr(backup.runner.os, "replace", replace)
    monkeypatch.setattr(Path, "unlink", unlink)

    args = backup.argv[:-1] if outcome == "local_only" else backup.argv
    expected_result = int(
        outcome in {"upload_failed", "manifest_failed", "cleanup_failed"}
    )
    assert backup.runner.main(args) == expected_result
    expected_events = {
        "upload_failed": ["upload"],
        "manifest_failed": ["upload", "manifest-failed"],
        "local_only": [],
        "verified": ["upload", "manifest-replaced", "prune"],
        "cleanup_failed": ["upload", "manifest-replaced", "prune"],
    }
    assert seen == expected_events[outcome]
    if outcome == "verified":
        assert not previous_paths[0].exists()
        assert all(path.exists() for path in previous_paths[1:])
        assert len(list(backup.directory.glob("*.dump.enc"))) == 3
    elif outcome == "cleanup_failed":
        attempt = read_attempt(backup)
        assert (attempt["state"], attempt["stage"], attempt["exit_code"]) == (
            "failed",
            "local_retention",
            1,
        )
        assert manifest.read_bytes() != previous_manifest
        assert all(path.exists() for path in previous_paths)
        assert len(list(backup.directory.glob("*.dump.enc"))) == 4
    else:
        assert manifest.read_bytes() == previous_manifest
        for index, path in enumerate(previous_paths):
            assert path.read_bytes() == f"SYNTHETIC-PREVIOUS-{index}".encode()
        assert len(list(backup.directory.glob("*.dump.enc"))) == 4


def test_partial_retention_failure_preserves_the_verified_new_archive(
    backup, monkeypatch, capsys
):
    monkeypatch.setattr(backup.runner, "KEEP", 3)
    manifest = backup.directory / "last_backup_report.json"
    previous_paths = []
    for index in range(4):
        path = backup.directory / f"local_prod_schema_public_old{index}.dump.enc"
        path.write_bytes(f"SYNTHETIC-OLD-{index}".encode())
        backup.runner.os.utime(path, (100 + index, 100 + index))
        previous_paths.append(path)
    manifest.write_text(json.dumps({"archive": previous_paths[-1].name}))
    real_unlink = Path.unlink
    deletions = []

    def fail_second_unlink(path, *args, **kwargs):
        if path in previous_paths:
            deletions.append(path)
            report = json.loads(manifest.read_text())
            assert report["r2_verified"] is True
            assert (backup.directory / report["archive"]).is_file()
            if path == previous_paths[1]:
                assert not previous_paths[0].exists()
                raise PermissionError("SYNTHETIC-SECOND-UNLINK-FAILED")
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", fail_second_unlink)

    assert backup.runner.main(backup.argv) == 1
    assert deletions == previous_paths[:2]
    assert not previous_paths[0].exists()
    for index, path in enumerate(previous_paths[1:], start=1):
        assert path.read_bytes() == f"SYNTHETIC-OLD-{index}".encode()

    report = json.loads(manifest.read_text())
    assert report["r2_verified"] is True
    current = backup.directory / report["archive"]
    assert current not in previous_paths
    assert report["size_bytes"] == current.stat().st_size
    assert report["sha256"] == hashlib.sha256(current.read_bytes()).hexdigest()
    backup.upload.assert_called_once_with(key=report["r2_key"], filepath=current)
    attempt = read_attempt(backup)
    assert (attempt["state"], attempt["stage"], attempt["exit_code"]) == (
        "failed",
        "local_retention",
        1,
    )
    output = capsys.readouterr().out
    assert "retention cleanup failed" in output
    assert "offsite verification failed" not in output
    assert "SYNTHETIC-SECOND-UNLINK-FAILED" not in output


def test_scheduled_command_preserves_every_archive_and_uses_the_tool_pair(
    backup, monkeypatch
):
    runner = backup.runner
    tools = [backup.directory / name for name in ("pg_dump.exe", "pg_restore.exe")]
    for tool in tools:
        tool.touch()
    old = [
        backup.directory / f"local_prod_schema_public_{i}.dump.enc" for i in range(16)
    ]
    for path in old:
        path.write_bytes(b"SYNTHETIC")
    fake = backup.process.side_effect

    def explicit(command, **kwargs):
        default = runner.PG_DUMP if "--format=custom" in command else runner.PG_RESTORE
        return fake([default, *command[1:]], **kwargs)

    monkeypatch.setattr(backup.process, "side_effect", explicit)
    args = [
        "--pg-dump",
        str(tools[0]),
        "--pg-restore",
        str(tools[1]),
        "--preserve-existing",
    ]
    assert runner.main(backup.argv + args) == 0
    assert [c.args[0][0] for c in backup.process.call_args_list] == [
        str(tools[0]),
        str(tools[1]),
        str(tools[1]),
    ]
    backup.upload.assert_called_once()
    assert all(path.read_bytes() == b"SYNTHETIC" for path in old)
    assert len(list(backup.directory.glob("*.dump.enc"))) == 17
    report = read_attempt(backup)
    independent = backup.directory / f"backup_attempt_{report['run_id']}.json"
    assert json.loads(independent.read_text()) == report


@pytest.mark.parametrize("bad", ["missing", "different", "wrong_name", "relative"])
def test_reject_invalid_scheduled_tool_pair_before_dump(backup, bad):
    dump = backup.directory / "pg_dump.exe"
    restore = backup.directory / "pg_restore.exe"
    if bad == "different":
        restore = backup.directory.parent / restore.name
    if bad == "wrong_name":
        restore = backup.directory / "unknown.exe"
    dump.touch()
    restore.touch()
    args = ["--pg-dump", dump.name if bad == "relative" else str(dump)]
    if bad != "missing":
        args.extend(["--pg-restore", str(restore)])
    assert backup.runner.main(backup.argv + args) == 1
    backup.process.assert_not_called()
    backup.upload.assert_not_called()


@pytest.mark.parametrize(
    "mode", ["dedicated", "mixed", "legacy", "missing", "wrong-role"]
)
def test_dedicated_backup_has_its_own_login(backup, monkeypatch, mode):
    runner = backup.runner
    values = dict(runner.dotenv_values(None))
    previous = values.pop("DATABASE_URL")
    values["BACKUP_DATABASE_URL"] = previous.replace(
        "clinic_local_app", "clinic_prod_backup"
    ).replace("postgresql://", "postgresql+psycopg://")
    if mode == "mixed":
        values["DATABASE_URL"] = previous
    elif mode == "missing":
        values.pop("BACKUP_DATABASE_URL")
    elif mode == "wrong-role":
        values["BACKUP_DATABASE_URL"] = previous
    monkeypatch.setattr(runner, "dotenv_values", lambda *_args, **_kwargs: values)
    monkeypatch.setattr(runner, "ROOT", Path(__file__).resolve().parents[3])
    argv = backup.argv + ([] if mode == "legacy" else ["--dedicated-reader"])
    result = runner.main(argv)
    if mode == "dedicated":
        assert result == 0
        command = backup.process.call_args_list[0].args[0]
        assert command[command.index("-U") + 1] == "clinic_prod_backup"
        backup.upload.assert_called_once()
    else:
        assert result == 1
        backup.process.assert_not_called()
        backup.upload.assert_not_called()

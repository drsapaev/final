"""No cloud, host, DB or actual delivery calls in these tests."""
from __future__ import annotations

import json
from argparse import Namespace
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from unittest.mock import Mock

import pytest

from scripts import verify_frontend_release as verifier
from scripts import windows_release as release

OLD, NEW = "a" * 40, "b" * 40
WINDOW = {"window_start": "21:00", "window_end": "06:00"}


def options(**flags):
    return Namespace(**({"arm": None, "finish": None, "bootstrap": None,
                         "check": False, "apply": False, "diagnose": False} | flags))


@pytest.fixture
def context(tmp_path, monkeypatch):
    monkeypatch.setattr(release, "STATE", tmp_path)
    (tmp_path / "site.json").write_text(json.dumps(WINDOW))
    (tmp_path / "current.txt").write_text(OLD)
    for name, result in {
        "pins": None, "checkout": OLD, "remote": NEW, "git": NEW.encode(),
        "site_check": None, "database": ("d" * 64, "previous", {"previous"}),
        "probe": None, "candidate": "next", "ci": 7, "child": 0,
    }.items():
        monkeypatch.setattr(release, name, Mock(return_value=result))
    moment = Mock()
    moment.now.return_value = datetime(2026, 1, 1, 21)
    monkeypatch.setattr(release, "datetime", moment)
    return tmp_path


def invoke(**flags):
    return release.run(options(**flags), Mock(), Mock())


def test_checkout_matches_publisher_pins():
    root = Path(__file__).resolve().parents[2]
    for name, digest in release.PINS.items():
        # Windows checkouts can convert line endings. The runtime checks Git blobs.
        assert sha256((root / name).read_bytes().replace(b"\r\n", b"\n")).hexdigest() == digest


@pytest.mark.parametrize("hour,minute,ok", [(20, 59, False), (21, 0, True),
                                            (0, 0, True), (5, 59, True), (6, 0, False)])
def test_window(hour, minute, ok):
    assert release.window(WINDOW, datetime(2026, 1, 1, hour, minute)) is ok


@pytest.mark.parametrize("value", ["21:00", "24:00", "2:01", "00:60", None])
def test_invalid_window(value):
    with pytest.raises(release.Hold):
        release.window(WINDOW | {"window_end": value}, datetime.now())


def test_bootstrap_requires_public_and_local_proof_and_refuses_reinit(context):
    (context / "current.txt").unlink()
    release.remote.return_value = OLD
    assert invoke(bootstrap=OLD) == "initialized"
    assert release.probe.call_args.kwargs == {"fresh": True}
    with pytest.raises(release.Hold):
        invoke(bootstrap=OLD)
    release.child.assert_not_called()


def test_check_has_no_mutations(context):
    assert invoke(check=True) == "eligible"
    release.candidate.assert_called_once_with(OLD, NEW, "previous", {"previous"})
    assert not (context / "pending.json").exists()
    release.child.assert_not_called()


def test_same_sha_never_refreshes_or_redeploys(context, monkeypatch):
    release.remote.return_value = OLD
    monkeypatch.setattr(release, "observe", Mock(return_value="current"))
    assert invoke(apply=True) == "current"
    assert release.observe.call_args.kwargs == {"local_only": True}
    release.ci.assert_not_called()
    release.child.assert_not_called()
    release.probe.assert_not_called()


def test_outside_window(context):
    release.datetime.now.return_value = datetime(2026, 1, 1, 15)
    assert invoke(apply=True) == "outside_window"
    release.child.assert_not_called()


@pytest.mark.parametrize("issue", ["ci", "changed", "checkout", "prior", "site", "database"])
def test_no_interlock_or_deploy_on_failed_admission(context, issue):
    if issue == "changed":
        release.remote.side_effect = [NEW, "c" * 40]
    elif issue == "checkout":
        release.checkout.return_value = NEW
    elif issue == "prior":
        (context / "current.txt").write_text("c" * 40)
    else:
        getattr(release, "site_check" if issue == "site" else issue).side_effect = release.Hold("bad")
    with pytest.raises(release.Hold):
        invoke(arm=[OLD, NEW])
    assert not (context / "pending.json").exists()
    release.child.assert_not_called()


def test_only_pinned_deploy_success_consumes_one_attempt(context, monkeypatch):
    def deploy(path, args):
        assert path == "scripts/deploy_restart.ps1"
        assert args == ["-Deploy", "-ExpectedRevision", NEW, "-AutomaticFrom", OLD]
        assert invoke(arm=[OLD, NEW]) == "armed"
        assert json.loads((context / "pending.json").read_text()) == {"previous": OLD, "revision": NEW}
        release.checkout.return_value = NEW
        assert invoke(finish=[OLD, NEW]) == "verified"
        return 0
    release.child.side_effect = deploy
    assert invoke(apply=True) == "verified"
    assert release.ci.call_count == 2
    assert release.probe.call_args.kwargs["fresh"] is True
    assert not (context / "pending.json").exists()
    monkeypatch.setattr(release, "observe", Mock(return_value="current"))
    assert invoke(apply=True) == "current"
    release.child.assert_called_once()


@pytest.mark.parametrize("failure", ["interruption", "receipt", "wrong_pair", "bad_checkout"])
def test_uncertainty_retains_lock_even_if_main_moves(context, failure):
    invoke(arm=[OLD, NEW])
    if failure != "interruption":
        if failure != "bad_checkout":
            release.checkout.return_value = NEW
        if failure == "receipt":
            release.probe.side_effect = release.Hold("bad")
        with pytest.raises(release.Hold):
            invoke(finish=["d" * 40 if failure == "wrong_pair" else OLD, NEW])
    release.remote.return_value = "c" * 40
    with pytest.raises(release.Hold, match="recovery_required"):
        invoke(apply=True)
    release.child.assert_not_called()
    assert (context / "current.txt").read_text() == OLD
    assert (context / "pending.json").exists()


def test_finish_unlink_failure_keeps_interlock_after_current_is_written(context, monkeypatch):
    """A receipt plus current.txt does not clear a failed durable interlock."""
    assert invoke(arm=[OLD, NEW]) == "armed"
    pending = context / "pending.json"
    current = context / "current.txt"
    pending_bytes = pending.read_bytes()
    assert json.loads(pending_bytes) == {"previous": OLD, "revision": NEW}
    release.checkout.return_value = NEW
    monkeypatch.setattr(release, "write", Mock(wraps=release.write))
    release.probe.reset_mock()
    release.database.reset_mock()

    # Inject the interruption at the exact second filesystem operation, after
    # the real temporary current.txt has been atomically replaced.
    original_unlink = Path.unlink
    failed_unlink = Mock()

    def fail_pending_unlink(path, *args, **kwargs):
        if path == pending:
            failed_unlink(path)
            assert current.read_text() == NEW
            raise OSError("synthetic pending unlink failure")
        return original_unlink(path, *args, **kwargs)

    with monkeypatch.context() as failure:
        failure.setattr(Path, "unlink", fail_pending_unlink)
        with pytest.raises(OSError, match="synthetic pending unlink failure"):
            invoke(finish=[OLD, NEW])

    failed_unlink.assert_called_once_with(pending)
    release.write.assert_called_once_with(current, NEW)
    release.probe.assert_called_once()
    assert release.probe.call_args.args[1:] == (NEW, "d" * 64)
    assert release.probe.call_args.kwargs == {"fresh": True}
    release.database.assert_called_once()
    assert current.read_text() == NEW
    assert pending.read_bytes() == pending_bytes
    assert not current.with_suffix(".next").exists()

    # Even if main moves, no new deployment, verification, second write or
    # implicit removal may proceed. The documented operator recovery owns
    # this inconsistent state; rerunning the internal finish is not recovery.
    release.remote.return_value = "c" * 40
    release.remote.reset_mock()
    release.ci.reset_mock()
    release.site_check.reset_mock()
    release.candidate.reset_mock()
    with pytest.raises(release.Hold, match="recovery_required"):
        invoke(apply=True)
    with pytest.raises(release.Hold, match="pending_mismatch"):
        invoke(finish=[OLD, NEW])

    release.child.assert_not_called()
    release.remote.assert_not_called()
    release.ci.assert_not_called()
    release.site_check.assert_not_called()
    release.candidate.assert_not_called()
    release.write.assert_called_once_with(current, NEW)
    release.database.assert_called_once()
    assert release.probe.call_count == 1
    assert current.read_text() == NEW
    assert pending.read_bytes() == pending_bytes
    assert not current.with_suffix(".next").exists()


def test_zero_exit_without_commit_is_not_success(context):
    with pytest.raises(release.Hold, match="deploy_held"):
        invoke(apply=True)


@pytest.mark.parametrize("case", ["ok", "wrong_sha", "wrong_run", "step", "duplicate", "incomplete"])
def test_ci_needs_matching_step_evidence(case):
    gate = Mock()
    gate.check_ci.return_value = 7
    jobs = [{"name": name, "status": "completed", "conclusion": "success",
             "run_id": 7, "head_sha": NEW,
             "steps": [{"name": step, "status": "completed", "conclusion": "success"} for step in steps]}
            for name, steps in release.STEPS.items()]
    if case == "wrong_sha":
        jobs[-1]["head_sha"] = OLD
    if case == "wrong_run":
        jobs[-1]["run_id"] = 99
    if case == "step":
        jobs[-1]["steps"][0]["conclusion"] = "skipped"
    if case == "duplicate":
        jobs.append(jobs[0])
    gate.github.return_value = {"jobs": jobs, "total_count": len(jobs) + int(case == "incomplete")}
    if case == "ok":
        assert release.ci(gate, NEW) == 7
        gate.check_ci.assert_called_once_with(NEW)
    else:
        with pytest.raises(release.Hold):
            release.ci(gate, NEW)


@pytest.mark.parametrize("case", ["ok", "history", "branch", "gap", "unreviewed", "host", "dynamic", "reuse"])
def test_only_explicit_linear_migration_chain(monkeypatch, case):
    def git(*args):
        if args[0] == "diff":
            prefix = "backend/alembic/versions/"
            if case == "host":
                return b"M\0scripts/deploy_restart.ps1\0"
            status = "M" if case == "history" else "A"
            return f"{status}\0{prefix}two.py\0A\0{prefix}one.py\0".encode()
        if args[0] == "show":
            mark = "" if case == "unreviewed" else "# windows-release: automatic"
            parent, child = ("one", "two") if "two.py" in args[1] else ("previous", "one")
            if case == "branch":
                parent = "previous"
            if case == "gap":
                parent = "other"
            if case == "reuse" and child == "two":
                child = "ancient"
            if case == "dynamic":
                return b"# windows-release: automatic\nrevision=unknown()"
            return f"{mark}\nrevision='{child}'\ndown_revision='{parent}'".encode()
        assert args == ("merge-base", "--is-ancestor", OLD, NEW)
    monkeypatch.setattr(release, "git", git)
    monkeypatch.setattr(release, "pins", Mock())
    if case == "ok":
        assert release.candidate(OLD, NEW, "previous", {"previous", "ancient"}) == "two"
    else:
        with pytest.raises((release.Hold, ValueError)):
            release.candidate(OLD, NEW, "previous", {"previous", "ancient"})


@pytest.mark.parametrize("case,reason", [
    ("ok", None), ("no_revision", "no_revision"), ("wrong", "revision_mismatch"),
    ("watchdog", "no_proof"), ("expired", "no_receipt"), ("echo", "invalid_proof"),
    ("future", "invalid_receipt"), ("stopped", "unavailable"), ("db", "unhealthy"),
    ("public", "fresh no_revision fresh"), ("instance", "origin_mismatch"),
    ("last", "origin_mismatch"),
])
def test_read_only_diagnosis_before_install_and_current_poll(context, monkeypatch, case, reason):
    (context / "site.json").unlink()
    (context / "current.txt").unlink()
    release.git.return_value = b'{"paths":{}}'
    monkeypatch.setattr(release.time, "time", lambda: 150000)
    calls = []

    def health(*, public, challenge):
        calls.append((public, challenge))
        if case == "stopped":
            raise OSError("do not print this")
        result = {"ok": True, "db": "bad" if case == "db" else "ok"}
        if case == "no_revision" or (case == "public" and public):
            return result
        result["revision"] = NEW if case == "wrong" else OLD
        if case != "watchdog":
            other = (case == "instance" and public) or (case == "last" and len(calls) == 3)
            result["frontend_release"] = {
                "schema_sha256": verifier.schema_digest({"paths": {}}),
                "instance": ("e" if other else "b") * 32, "launch_sha256": "c" * 64,
                "database_sha256": "d" * 64, "ready": case != "expired",
                "challenge": "invalid" if case == "echo" else challenge,
            }
            if case != "expired":
                result["frontend_release"]["verified_at"] = 150001 if case == "future" else 149999
        return result

    monkeypatch.setattr(verifier, "read_health", health)
    if reason:
        with pytest.raises(release.Hold, match=reason) as exc:
            release.run(options(diagnose=True), None, verifier)
        assert "do not print" not in str(exc.value)
    else:
        assert release.run(options(diagnose=True), None, verifier) == "matching_api_receipt"
    assert [x[0] for x in calls] == [False, True, False]
    assert len({x[1] for x in calls}) == 3
    assert not list(context.iterdir())
    release.remote.assert_not_called()
    calls.clear()
    (context / "site.json").write_text(json.dumps(WINDOW))
    (context / "current.txt").write_text(OLD)
    release.remote.return_value = OLD
    if case in ("ok", "instance", "last", "public", "watchdog", "expired"):
        expected = "current_without_receipt" if case in ("watchdog", "expired") else "current"
        assert release.run(options(apply=True), None, verifier) == expected
    else:
        with pytest.raises(release.Hold, match="local_" + reason):
            release.run(options(apply=True), None, verifier)
    assert [x[0] for x in calls] == [False]
    for fn in (release.child, release.probe, release.database, release.site_check, release.ci):
        fn.assert_not_called()
    assert not (context / "pending.json").exists()
    assert (context / "current.txt").read_text() == OLD


@pytest.mark.parametrize("case", ["ok", "restart", "changed", "expired", "no_echo", "wrong_db"])
def test_local_public_local(monkeypatch, case):
    monkeypatch.setattr(release, "git", Mock(return_value=b'{"paths":{}}'))
    monkeypatch.setattr(release.time, "time", lambda: 150000)
    calls = []

    def health(*, public, challenge):
        calls.append((public, challenge))
        data = {"ok": True, "db": "ok", "revision": NEW}
        if case != "restart":
            data["frontend_release"] = {
                "schema_sha256": verifier.schema_digest({"paths": {}}),
                "launch_sha256": "a" * 64,
                "database_sha256": ("c" if case == "wrong_db" else "b") * 64,
                "challenge": "" if case == "no_echo" else challenge,
                "instance": ("a" if case == "changed" and public else "f") * 32,
                "verified_at": 150000 - (86400 if case == "expired" else 1),
                "ready": True,
            }
        return data
    monkeypatch.setattr(verifier, "read_health", health)
    if case == "ok":
        release.probe(verifier, NEW, "b" * 64, fresh=True)
        assert [x[0] for x in calls] == [False, True, False]
        assert len({x[1] for x in calls}) == 3
    else:
        if case == "restart":
            release.probe(verifier, NEW, "b" * 64, fresh=False)
        with pytest.raises((release.Hold, ValueError)):
            release.probe(verifier, NEW, "b" * 64, fresh=True)

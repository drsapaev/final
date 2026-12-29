"""Offline producer and emergency recovery compatibility tests for Lab staging."""

import hashlib
import importlib.util
import io
import json
import secrets
import zipfile
from pathlib import Path

import pytest
import yaml

SUITE = Path(__file__).resolve().parents[2]
ROOT = SUITE.parent.parent if SUITE.name == "mutants" else SUITE.parent


def jobs(name):
    path = ROOT / ".github/workflows" / name
    return yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"]


CALLER = jobs("staging-miniapp-native-live.yml")
JOBS = jobs("staging-miniapp-pr.yml")
DRILL = JOBS["lab-menu-interruption"]
RECOVERY = jobs("staging-miniapp-menu-recovery.yml")["restore-owned-menu"]


def python_block(step, path):
    code = step["run"].split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
    path.write_text(code, encoding="utf-8")
    spec = importlib.util.spec_from_file_location(path.stem, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def assert_drill_permissions(caller, jobs):
    # GitHub validates even the nested jobs skipped by their conditions.
    assert caller["uses"] == "./.github/workflows/staging-miniapp-pr.yml"
    assert caller["permissions"] == {"pull-requests": "read"}
    assert jobs["lab-menu-interruption"].get("permissions") == {}
    for name, job in jobs.items():
        expected = (
            {"pull-requests": "read"} if name == "native-protected-rehearsal" else {}
        )
        assert job.get("permissions", {}) == expected


def test_drill_permission_boundary():
    assert_drill_permissions(CALLER["lab-menu-recovery-drill"], JOBS)


@pytest.mark.parametrize(
    "permissions",
    [{}, {"pull-requests": "write"}, {"pull-requests": "read", "contents": "read"}],
)
def test_reject_incompatible_drill_caller(permissions):
    caller = {**CALLER["lab-menu-recovery-drill"], "permissions": permissions}
    with pytest.raises(AssertionError):
        assert_drill_permissions(caller, JOBS)


@pytest.mark.parametrize("permissions", [None, {"pull-requests": "read"}])
def test_reject_inherited_or_granted_drill_token(permissions):
    job = dict(DRILL)
    if permissions is None:
        del job["permissions"]
    else:
        job["permissions"] = permissions
    with pytest.raises(AssertionError):
        assert_drill_permissions(
            CALLER["lab-menu-recovery-drill"], {**JOBS, "lab-menu-interruption": job}
        )


def test_separate_owner_only_drill():
    caller = CALLER["lab-menu-recovery-drill"]
    assert (
        "inputs.acceptance != 'lab-menu-recovery-drill'"
        in CALLER["native-acceptance"]["if"]
    )
    assert "inputs.acceptance == 'lab-menu-recovery-drill'" in caller["if"]
    assert "!inputs.clear-staging-menu-queue" in caller["if"]
    assert caller["with"]["native-lab-menu-drill"] is True
    assert caller["with"]["native-live"] is False
    assert set(caller["secrets"]) == {
        "STAGING_TELEGRAM_BOT_TOKEN",
        "STAGING_TELEGRAM_CHAT_ID",
    }
    for job in (caller, DRILL):
        for required in (
            "github.repository == 'drsapaev/final'",
            "github.ref == 'refs/heads/main'",
            "github.actor == github.repository_owner",
            "github.triggering_actor == github.repository_owner",
            "github.run_attempt == '1'",
            "github.workflow_sha == github.sha",
            "inputs.source-sha == github.sha",
        ):
            assert required in job["if"]
    assert DRILL["environment"] == "staging-integrations"
    assert "!inputs.native-arq" in DRILL["if"]
    assert "!inputs.native-queue-clear" in DRILL["if"]
    for name in ("compose-preflight", "native-protected-rehearsal"):
        assert "!inputs.native-lab-menu-drill" in JOBS[name]["if"]
    snapshot, upload, install, stop = DRILL["steps"]
    assert "snapshot" in snapshot["run"]
    assert upload["uses"].startswith("actions/upload-artifact@")
    assert upload["with"]["overwrite"] is False
    assert upload["with"]["if-no-files-found"] == "error"
    assert (
        upload["with"]["name"]
        == "lab-menu-receipt-${{ github.run_id }}-${{ github.run_attempt }}"
    )
    assert "steps.drill-receipt.outputs.artifact-id" in install["env"]["ARTIFACT_ID"]
    assert "install" in install["run"]
    assert stop["run"].strip().endswith("exit 1")
    for forbidden in (
        "sendMessage",
        "getUpdates",
        "setWebhook",
        "deleteWebhook",
        "docker",
        "run_worker",
    ):
        assert forbidden not in str(DRILL["steps"])


@pytest.fixture
def simulation(tmp_path, monkeypatch):
    setup = python_block(DRILL["steps"][0], tmp_path / "drill.py")
    verify = python_block(RECOVERY["steps"][0], tmp_path / "verify.py")
    restore = python_block(RECOVERY["steps"][1], tmp_path / "restore.py")
    token = "999:" + secrets.token_hex(20)
    for key, value in {
        "STAGING_TELEGRAM_BOT_TOKEN": token,
        "STAGING_TELEGRAM_CHAT_ID": "82",
        "RUNNER_TEMP": str(tmp_path),
        "GITHUB_RUN_ID": "71",
        "GITHUB_RUN_ATTEMPT": "1",
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_SHA": "a" * 40,
        "DRILL_SHA": "a" * 40,
        "LIVE_MAIN": "a" * 40,
        "ARTIFACT_ID": "17",
    }.items():
        monkeypatch.setenv(key, value)
    state = {
        "default": {"type": "commands"},
        "private": {"type": "default"},
        "bot": "kosmed_staging_bot",
        "kind": "private",
        "pending": 0,
        "webhook": "",
        "writes": 0,
        "apply": True,
    }

    def api(method, args):
        if method == "getMe":
            return {"id": 83, "is_bot": True, "username": state["bot"]}
        if method == "getWebhookInfo":
            return {"url": state["webhook"], "pending_update_count": state["pending"]}
        if method == "getChatMenuButton" and not args:
            return state["default"]
        assert args["chat_id"] == 82
        if method == "getChat":
            return {"id": 82, "type": state["kind"]}
        if method == "getChatMenuButton":
            return state["private"]
        assert method == "setChatMenuButton"
        state["writes"] += 1
        if state["apply"]:
            state["private"] = json.loads(args["menu_button"])
        return True

    setup.call = api
    path = tmp_path / "menu-button-restore.json"

    def recover(*, attempt="1", digest=None):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(path.name, path.read_bytes())
        data = buffer.getvalue()
        receipt = verify.unpack_receipt(
            data, digest or "sha256:" + hashlib.sha256(data).hexdigest(), "71", attempt
        )
        return restore.recover(api, 82, receipt, token)

    return setup.drill, state, path, recover


@pytest.mark.parametrize(
    "default,prior",
    [("commands", "default"), ("default", "default"), ("commands", "commands")],
)
def test_interrupt_then_recover_once(simulation, default, prior):
    drill, state, path, recover = simulation
    state.update(default={"type": default}, private={"type": prior})
    drill("snapshot")
    assert state["writes"] == 0 and path.exists()
    drill("install")
    assert state["private"]["text"] == "Mini App [71.1]"
    assert state["writes"] == 1
    assert "restored and readback verified" in recover()
    assert state["private"] == {"type": prior}
    assert state["default"] == {"type": default}
    assert "no mutation" in recover()
    assert state["writes"] == 2


@pytest.mark.parametrize(
    "change",
    [
        {"private": {"type": "web_app"}},
        {"private": {"type": "commands"}},
        {"default": {"type": "default"}},
        {"bot": "other"},
        {"kind": "group"},
        {"pending": 1},
        {"webhook": "https://synthetic.invalid/"},
    ],
)
def test_recheck_before_install(simulation, change):
    drill, state, _, _ = simulation
    drill("snapshot")
    state.update(change)
    with pytest.raises(ValueError):
        drill("install")
    assert state["writes"] == 0


@pytest.mark.parametrize(
    "key,value",
    [
        ("ARTIFACT_ID", ""),
        ("LIVE_MAIN", "b" * 40),
        ("GITHUB_RUN_ID", "72"),
        ("GITHUB_RUN_ATTEMPT", "2"),
        ("GITHUB_REF", "refs/heads/other"),
        ("STAGING_TELEGRAM_BOT_TOKEN", "999:" + secrets.token_hex(20)),
    ],
)
def test_require_published_receipt_and_unchanged_identity(
    simulation, monkeypatch, key, value
):
    drill, state, _, _ = simulation
    drill("snapshot")
    monkeypatch.setenv(key, value)
    with pytest.raises(ValueError):
        drill("install")
    assert state["writes"] == 0


def test_receipt_required_and_never_overwritten(simulation):
    drill, state, path, _ = simulation
    with pytest.raises(FileNotFoundError):
        drill("install")
    drill("snapshot")
    with pytest.raises(FileExistsError):
        drill("snapshot")
    path.write_text("{}")
    with pytest.raises(ValueError):
        drill("install")
    assert state["writes"] == 0


def test_unconfirmed_install_is_not_success(simulation):
    drill, state, _, _ = simulation
    drill("snapshot")
    state["apply"] = False
    with pytest.raises(ValueError):
        drill("install")
    assert state["writes"] == 1


@pytest.mark.parametrize(
    "invalid", [{"attempt": "2"}, {"digest": "sha256:" + "0" * 64}]
)
def test_reject_wrong_archive_or_attempt(simulation, invalid):
    drill, state, _, recover = simulation
    drill("snapshot")
    drill("install")
    with pytest.raises(ValueError):
        recover(**invalid)
    assert state["writes"] == 1
    assert state["private"]["text"] == "Mini App [71.1]"


def test_do_not_restore_over_another_button(simulation):
    drill, state, _, recover = simulation
    drill("snapshot")
    drill("install")
    state["private"]["text"] = "Mini App [72.1]"
    with pytest.raises(ValueError):
        recover()
    assert state["writes"] == 1

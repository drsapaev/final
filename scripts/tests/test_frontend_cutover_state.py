"""Exercise real local release state with a synthetic alias and no network."""

import json
import subprocess
import sys
import time
from copy import deepcopy

import pytest

from scripts import frontend_cutover_state as state

OLD, NEW, MANUAL = ("dpl_" + letter * 27 for letter in "ABC")
PREVIOUS, REVISION = "a" * 40, "b" * 40


class Interrupted(Exception):
    """The alias changed, but the caller never received the reply."""


class Bridge:
    def __init__(self, updated):
        self.alias = {
            "alias": "finalclinic.fyi", "projectId": state.PROJECT, "deploymentId": OLD,
            "updatedAt": updated, "redirect": None,
        }
        self.writes = []
        self.smokes = []
        self.outcomes = {PREVIOUS: "pass", REVISION: "pass"}
        self.interrupt_on = None

    def change(self, target):
        self.alias = {
            **self.alias,
            "deploymentId": target,
            "updatedAt": max(self.alias["updatedAt"] + 1, time.time_ns() // 1_000_000),
        }

    def __call__(self, request):
        if request["action"] == "get_alias":
            return self.alias.copy()
        if request["action"] == "smoke":
            revision = request["revision"]
            self.smokes.append(revision)
            assert self.alias["deploymentId"] == {PREVIOUS: OLD, REVISION: NEW}[revision]
            return self.outcomes[revision]
        assert request["action"] == "assign_if_current"
        assert request["expected"] == self.alias
        target = request["target"]
        assert target == {OLD: NEW, NEW: OLD}[self.alias["deploymentId"]]
        self.writes.append(target)
        self.change(target)
        if self.interrupt_on == target:
            self.interrupt_on = None
            raise Interrupted
        return self.alias.copy()


@pytest.fixture
def rollout(tmp_path):
    path = tmp_path / "publisher.sqlite3"
    store = state.initialize(path)
    now = int(time.time())
    updated = (now - 600) * 1000
    proof = {
        "revision": REVISION, "previous": PREVIOUS, "alias_updated_ms": updated,
        "verified_at": now - 5, "instance": "f" * 32, "ci_run": 12345678901,
        "schema_sha256": "d" * 64, "database_sha256": "e" * 64, "launch_sha256": "c" * 64,
    }
    proposal = {"old": OLD, "new": NEW, "first": proof.copy(), "second": proof.copy()}
    return path, store, Bridge(updated), proposal


def test_publish_once_and_refuse_replayed_proof_even_with_stale_alias_snapshot(rollout):
    path, store, bridge, proposal = rollout
    original = bridge.alias.copy()
    assert state.run(path, store, bridge) == "idle"
    assert state.run(path, store, bridge, deepcopy(proposal)) == "published"
    assert bridge.smokes == [REVISION]
    assert state.run(path, store, bridge) == "idle"
    bridge.alias = original
    with pytest.raises(ValueError):
        state.run(path, store, bridge, proposal)
    assert bridge.writes == [NEW]


@pytest.mark.parametrize("interrupt", [None, OLD])
def test_rollback_checks_previous_revision_and_recovers_lost_assignment_reply(rollout, interrupt):
    path, store, bridge, proposal = rollout
    bridge.outcomes[REVISION] = "fail"
    if interrupt:
        bridge.interrupt_on = interrupt
        with pytest.raises(Interrupted):
            state.run(path, store, bridge, proposal)
        assert bridge.alias["deploymentId"] == interrupt
        result = state.run(path, store, bridge)
    else:
        result = state.run(path, store, bridge, proposal)
    assert result == "rolled_back"
    assert bridge.alias["deploymentId"] == OLD
    assert bridge.writes == [NEW, OLD]
    assert bridge.smokes == [REVISION, PREVIOUS]
    assert state.run(path, store, bridge) == "idle"


def test_recover_after_switch_without_assigning_twice(rollout):
    path, store, bridge, proposal = rollout
    bridge.interrupt_on = NEW
    with pytest.raises(Interrupted):
        state.run(path, store, bridge, proposal)
    assert bridge.alias["deploymentId"] == NEW
    assert not bridge.smokes
    assert state.run(path, store, bridge) == "published"
    assert bridge.smokes == [REVISION]
    assert bridge.writes == [NEW]


def test_recovery_cannot_roll_back_a_manual_switch_to_the_same_candidate(rollout):
    path, store, bridge, proposal = rollout

    def operator_won(request):
        if request["action"] == "assign_if_current":
            bridge.change(NEW)
            raise Interrupted
        return bridge(request)

    with pytest.raises(Interrupted):
        state.run(path, store, operator_won, proposal)
    bridge.outcomes[REVISION] = "fail"
    for _ in range(2):
        with pytest.raises(ValueError, match="ownership"):
            state.run(path, store, bridge)
        assert bridge.alias["deploymentId"] == NEW
        assert not bridge.writes
    bridge.outcomes[REVISION] = "pass"
    assert state.run(path, store, bridge) == "published"


def test_interruption_after_persisting_confirmed_write_allows_guarded_rollback(rollout):
    path, store, bridge, proposal = rollout

    def crash_before_smoke(request):
        if request["action"] == "smoke":
            raise Interrupted
        return bridge(request)

    with pytest.raises(Interrupted):
        state.run(path, store, crash_before_smoke, proposal)
    bridge.outcomes[REVISION] = "fail"
    assert state.run(path, store, bridge) == "rolled_back"
    assert bridge.writes == [NEW, OLD]


@pytest.mark.parametrize(("inconclusive", "outcome"), [
    (REVISION, "unknown"), (PREVIOUS, "unknown"), (PREVIOUS, "fail"),
])
def test_inconclusive_or_failed_restore_holds_without_another_assignment(rollout, inconclusive, outcome):
    path, store, bridge, proposal = rollout
    bridge.outcomes[REVISION] = "fail"
    bridge.outcomes[inconclusive] = outcome
    with pytest.raises(ValueError):
        state.run(path, store, bridge, proposal)
    expected = [NEW] if inconclusive == REVISION else [NEW, OLD]
    assert bridge.writes == expected
    assert bridge.smokes[-1] == inconclusive
    with pytest.raises(ValueError):
        state.run(path, store, bridge, proposal)
    bridge.outcomes[inconclusive] = "pass"
    assert state.run(path, store, bridge) == ("published" if inconclusive == REVISION else "rolled_back")
    assert bridge.smokes[-2:] == [inconclusive, inconclusive]
    assert bridge.writes == expected


def test_manual_change_after_interruption_is_never_overwritten(rollout):
    path, store, bridge, proposal = rollout
    bridge.interrupt_on = NEW
    with pytest.raises(Interrupted):
        state.run(path, store, bridge, proposal)
    bridge.change(MANUAL)
    with pytest.raises(ValueError):
        state.run(path, store, bridge)
    assert bridge.alias["deploymentId"] == MANUAL
    assert bridge.writes == [NEW]
    assert not bridge.smokes


@pytest.mark.parametrize("manual", [MANUAL, NEW])
def test_alias_change_during_failed_smoke_prevents_rollback_even_to_same_target(rollout, manual):
    path, store, bridge, proposal = rollout

    def intervene(request):
        if request["action"] == "smoke":
            bridge.change(manual)
            return "fail"
        return bridge(request)

    with pytest.raises(ValueError):
        state.run(path, store, intervene, proposal)
    with pytest.raises(ValueError):
        state.run(path, store, bridge)
    assert bridge.alias["deploymentId"] == manual
    assert bridge.writes == [NEW]


def test_competing_run_in_same_process_is_busy_even_during_smoke(rollout):
    path, store, bridge, proposal = rollout

    def compete(request):
        if request["action"] == "smoke":
            with pytest.raises(RuntimeError):
                state.run(path, store, bridge)
        return bridge(request)

    assert state.run(path, store, compete, proposal) == "published"
    assert bridge.smokes == [REVISION]
    assert bridge.writes == [NEW]


@pytest.mark.parametrize("field", ["revision", "instance", "database_sha256", "launch_sha256", "schema_sha256"])
def test_changed_proof_holds_before_assignment(rollout, field):
    path, store, bridge, proposal = rollout
    proposal["second"][field] = "0" * len(proposal["first"][field])
    with pytest.raises(ValueError):
        state.run(path, store, bridge, proposal)
    assert not bridge.writes


@pytest.mark.parametrize("invalid", [
    "wrong-project", "wrong-domain", "redirect", "changed-alias", "bad-target", "same-deployment",
    "bad-revision", "expired", "future", "alias-seconds",
])
def test_refuse_invalid_proposal_or_unexpected_alias_before_assignment(rollout, invalid):
    path, store, bridge, proposal = rollout
    if invalid == "wrong-project":
        bridge.alias["projectId"] = "prj_" + "X" * 27
    elif invalid == "wrong-domain":
        bridge.alias["alias"] = "synthetic.invalid"
    elif invalid == "redirect":
        bridge.alias["redirect"] = "https://synthetic.invalid"
    elif invalid == "changed-alias":
        bridge.change(OLD)
    elif invalid == "bad-target":
        proposal["new"] = "malformed"
    elif invalid == "same-deployment":
        proposal["new"] = OLD
    else:
        now = int(time.time())
        change = {
            "bad-revision": {"revision": "abc"},
            "expired": {"verified_at": now - 86401, "alias_updated_ms": (now - 87000) * 1000},
            "future": {"verified_at": now + 300},
            "alias-seconds": {"alias_updated_ms": now - 600},
        }[invalid]
        for key in ("first", "second"):
            proposal[key].update(change)
        bridge.alias["updatedAt"] = proposal["first"]["alias_updated_ms"]
    with pytest.raises(ValueError):
        state.run(path, store, bridge, proposal)
    assert not bridge.writes


def test_store_cannot_be_reset_substituted_or_implicitly_created(rollout, tmp_path):
    path, store, bridge, proposal = rollout
    with pytest.raises((FileExistsError, ValueError)):
        state.initialize(path)
    replacement = tmp_path / "replacement.sqlite3"
    with pytest.raises(ValueError):
        state.run(replacement, store, bridge, proposal)
    assert not replacement.exists()
    assert state.initialize(replacement) != store
    with pytest.raises(ValueError):
        state.run(replacement, store, bridge, proposal)
    assert not bridge.writes


def test_cli_eof_after_assignment_request_reopens_journal_in_new_process(rollout):
    path, store, bridge, proposal = rollout

    def invoke(mode, *responses):
        result = subprocess.run(
            [sys.executable, "-I", "-B", state.__file__, mode, "--journal", str(path), "--store-id", store],
            cwd=path.parent, input="".join(json.dumps(row) + "\n" for row in responses),
            capture_output=True, text=True, timeout=10, check=False,
        )
        return result.returncode, [json.loads(line) for line in result.stdout.splitlines()]

    # The CLI emitted an assignment request, then its bridge disappeared.
    code, events = invoke("publish", proposal, bridge.alias)
    assert code != 0
    assert events == [
        {"action": "proposal"},
        {"action": "get_alias"},
        {"action": "assign_if_current", "expected": bridge.alias, "target": NEW},
    ]
    # The assignment succeeded remotely. The next process must smoke it once
    # and record the result without repeating the write.
    bridge.change(NEW)
    assert invoke("recover", bridge.alias, "pass", bridge.alias) == (0, [
        {"action": "get_alias"}, {"action": "smoke", "revision": REVISION},
        {"action": "get_alias"}, {"status": "published"},
    ])
    assert invoke("recover") == (0, [{"status": "idle"}])

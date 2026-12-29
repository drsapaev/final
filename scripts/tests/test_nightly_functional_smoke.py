"""Nightly probes against scripted responses only. Never load clinic settings."""

import importlib.util
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPTS = Path(__file__).resolve().parents[1]
ROSTER = "/api/v1/registrar/doctors"
PROFILE = "/api/v1/doctor-info/doctors/by-user/12"
OTHER = {"id": 31, "user_id": 11}
OWN = {"id": 32, "user_id": 12}


@pytest.fixture
def probe(tmp_path, monkeypatch):
    script = tmp_path / "scripts" / "nightly_functional_smoke.py"
    script.parent.mkdir()
    shutil.copyfile(SCRIPTS / script.name, script)
    for key in ("SENTRY_DSN", "SMOKE_CASHIER_USERNAME", "SMOKE_CASHIER_TOTP_SECRET"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("SMOKE_MODE", "safe")
    monkeypatch.setenv("SMOKE_USER_PASSWORD", "SYNTHETIC-only")
    monkeypatch.setenv("SMOKE_BASE_URL", "http://synthetic.invalid")
    spec = importlib.util.spec_from_file_location("nightly", script)
    smoke = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(smoke)
    data = SimpleNamespace(
        smoke=smoke,
        uid=12,
        profile={"id": 32, "is_active": False, "full_name": "SYNTHETIC-SMOKE Doctor"},
        roster={"doctors": [OTHER], "total_doctors": 1},
        statuses={},
        writes=[],
        alerts=[],
    )

    def request(method, path, token=None, body=None):
        if path == "/api/v1/authentication/login":
            uid = data.uid if body["username"] == "smoke_doctor" else 13
            return 200, {"access_token": "SYNTHETIC", "user": {"id": uid}}
        if method != "GET":
            data.writes.append((path, body))
            return 201, {"id": 50, "instance_id": 51}
        if path in (PROFILE, ROSTER):
            return data.statuses.get(path, 200), data.profile if path == PROFILE else data.roster
        if path == "/api/v1/lab/templates":
            return 200, [{"id": 44}]
        return 200, {}

    smoke.http = request
    smoke.sentry_report_failures = lambda: data.alerts.append(True)
    return data


def test_scheduled_wrapper_pins_safe_before_running():
    wrapper = (SCRIPTS / "run_nightly_smoke.cmd").read_text().lower()
    assert wrapper.index('set "smoke_mode=safe"') < wrapper.index("nightly_functional_smoke.py")


def test_safe_proves_inactive_and_absent_without_writes(probe):
    assert probe.smoke.main() == 0
    results = {r["step"]: r["status"] for r in probe.smoke.RESULTS}
    assert results["doctor profile invariant"] == results["doctors list"] == "PASS"
    assert list(results.values()).count("SKIP") == 4
    assert not probe.writes and not probe.alerts


@pytest.mark.parametrize("bad", [
    None, {}, {"is_active": True}, {"is_active": 0}, {"is_active": None},
    {"id": True}, {"id": 0}, {"full_name": "Врач #32"},
])
def test_safe_rejects_invalid_profile_or_active_doctor(probe, bad):
    if bad:
        probe.profile.update(bad)
    else:
        probe.profile = bad
    assert probe.smoke.main() == 2
    assert probe.alerts and not probe.writes


@pytest.mark.parametrize("roster", [
    [], None, {}, {"doctors": []}, {"doctors": "bad"},
    {"doctors": [OTHER], "total_doctors": 2},
    [OTHER, None], [OTHER, {"id": 31}], [OTHER, {"id": 33, "user_id": "12"}],
    [OTHER, OWN], [OTHER, {"id": 45, "user_id": 12}],
    [OTHER, {"id": 32, "user_id": 18}],
    [{**OTHER, "doctor_id": 32}],
    [{**OTHER, "user": {"username": "smoke_doctor"}}],
])
def test_safe_rejects_empty_malformed_or_exposed_roster(probe, roster):
    probe.roster = roster
    assert probe.smoke.main() == 2
    assert probe.alerts and not probe.writes


@pytest.mark.parametrize("path", [PROFILE, ROSTER])
@pytest.mark.parametrize("status", [0, 403, 404, 500])
def test_lookup_failure_does_not_leak_response(probe, path, status, capsys):
    probe.statuses[path] = status
    probe.profile["full_name"] = "SYNTHETIC-HIDDEN"
    probe.roster["doctors"][0] = {**OTHER, "full_name": "SYNTHETIC-HIDDEN"}
    assert probe.smoke.main() == 2
    assert "SYNTHETIC-HIDDEN" not in capsys.readouterr().out
    assert "SYNTHETIC-HIDDEN" not in str(probe.smoke.RESULTS)
    assert not probe.writes


@pytest.mark.parametrize("uid", [None, 0, True, "12"])
def test_missing_doctor_identity_cannot_pass(probe, uid):
    probe.uid = uid
    assert probe.smoke.main() == 2
    assert not probe.writes


def test_deep_uses_only_own_linked_profile(probe):
    probe.smoke.DEEP_WRITES = True
    probe.profile["is_active"] = True
    probe.roster = {"doctors": [OTHER, OWN]}
    assert probe.smoke.main() == 0
    writes = dict(probe.writes)
    assert writes["/api/v1/visits/visits"]["doctor_id"] == OWN["id"]
    assert "/api/v1/lab/orders" in writes


@pytest.mark.parametrize(("active", "rows"), [
    (False, [OWN]), (True, [OTHER]), (True, [OWN, OWN]),
    (True, [{"id": 45, "user_id": 12}]), (True, [{"id": 32, "user_id": 18}]),
])
def test_deep_requires_active_unambiguous_match_before_writes(probe, active, rows):
    probe.smoke.DEEP_WRITES = True
    probe.profile["is_active"] = active
    probe.roster = rows
    assert probe.smoke.main() == 2
    assert not probe.writes

"""Nightly report must distinguish missing evidence from confirmed negative results."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "nightly-health.sh"
FAKE_CURL = """#!/usr/bin/env python3
import json, os, sys
scenario = os.environ["NIGHTLY_HEALTH_TEST_SCENARIO"]
url = sys.argv[-1]
if not url.startswith("https://api.github.com/repos/synthetic/test/"):
    raise SystemExit(99)
if "Authorization: Bearer SYNTHETIC-test-token" not in sys.argv:
    raise SystemExit(98)
if "mutation.yml/runs" in url:
    if scenario == "http":
        if any(arg in ("-f", "--fail", "--fail-with-body", "-fsS") for arg in sys.argv):
            raise SystemExit(22)
        print(json.dumps({"message": "SYNTHETIC_PRIVATE_ERROR"}))
        raise SystemExit(0)
    if scenario == "transport":
        raise SystemExit(7)
    if scenario == "malformed":
        print(json.dumps({"workflow_runs": {}}))
        raise SystemExit(0)
    if scenario == "missing_identity":
        print(json.dumps({"workflow_runs": [{}]}))
        raise SystemExit(0)
    if scenario == "invalid_run":
        print(json.dumps({"workflow_runs": [{"head_branch": "main", "id": "secret", "conclusion": "success"}]}))
        raise SystemExit(0)
    if scenario != "empty":
        start = "bad timestamp" if scenario == "bad_time" else "2026-12-23T01:00:00Z"
        print(json.dumps({"workflow_runs": [{"head_branch": "main", "event": "schedule",
            "id": 123, "run_number": 7, "conclusion": "success", "created_at": start,
            "updated_at": "2026-12-23T01:02:00Z"}]}))
        raise SystemExit(0)
if "/actions/runs/123/artifacts" in url:
    if scenario == "artifacts_error":
        raise SystemExit(22)
    if scenario == "artifacts_truncated":
        print(json.dumps({"total_count": 101, "artifacts": [{"name": "mutmut-report"}]}))
        raise SystemExit(0)
    if scenario == "artifacts_malformed":
        print(json.dumps({"total_count": 1, "artifacts": [{"name": None}]}))
        raise SystemExit(0)
    if scenario == "artifacts_present":
        print(json.dumps({"total_count": 2, "artifacts": [{"name": "mutmut-report"}, {"name": "stryker-report"}]}))
    else:
        print(json.dumps({"total_count": 0, "artifacts": []}))
else:
    print(json.dumps({"workflow_runs": []}))
"""

# The workflow uploads /tmp/nightly-health.md. Intercept only tee in tests
# so simultaneous tests cannot overwrite that fixed production-run artifact.
FAKE_TEE = """#!/usr/bin/env bash
exec /bin/cat
"""


@unittest.skipUnless(shutil.which("bash") and shutil.which("jq"), "bash and jq required")
class NightlyHealthTests(unittest.TestCase):
    def run_report(self, scenario: str, token: bool = True) -> tuple[str, str]:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            curl = root / "curl"
            curl.write_text(FAKE_CURL, encoding="utf-8")
            curl.chmod(0o700)
            tee = root / "tee"
            tee.write_text(FAKE_TEE, encoding="utf-8")
            tee.chmod(0o700)
            env = os.environ.copy()
            env.pop("GITHUB_STEP_SUMMARY", None)
            env.pop("GITHUB_TOKEN", None)
            env.update(
                PATH=f"{root}{os.pathsep}{os.environ['PATH']}",
                GITHUB_REPOSITORY="synthetic/test",
                NIGHTLY_HEALTH_TEST_SCENARIO=scenario,
            )
            if token:
                env["GITHUB_TOKEN"] = "SYNTHETIC-test-token"
            result = subprocess.run(
                ["bash", str(SCRIPT)],
                env=env,
                capture_output=True,
                text=True,
                check=True,
                timeout=20,
            )
        self.assertNotIn("SYNTHETIC-test-token", result.stdout + result.stderr)
        self.assertNotIn("SYNTHETIC_PRIVATE_ERROR", result.stdout + result.stderr)
        row = next(
            line
            for line in result.stdout.splitlines()
            if line.startswith("| mutation (backend+frontend) |")
        )
        return row, result.stderr

    def test_valid_empty_is_not_api_failure(self):
        row, err = self.run_report("empty")
        self.assertIn("NO COMPLETED RUN", row)
        self.assertNotIn("API UNAVAILABLE", row)
        self.assertEqual(err, "")

    def test_http_transport_and_shape_failures_are_not_empty_runs(self):
        for scenario in (
            "http", "transport", "malformed", "missing_identity", "invalid_run"
        ):
            with self.subTest(scenario=scenario):
                row, err = self.run_report(scenario)
                self.assertIn("API UNAVAILABLE", row)
                self.assertNotIn("NO COMPLETED RUN", row)
                self.assertEqual(err, "")

    def test_artifact_missing_is_different_from_unavailable_evidence(self):
        row, err = self.run_report("artifacts_error")
        self.assertIn("PASS", row)
        self.assertIn("ARTIFACT EVIDENCE UNAVAILABLE", row)
        self.assertNotIn("MISSING", row)
        self.assertEqual(err, "")
        row, err = self.run_report("artifacts_malformed")
        self.assertIn("ARTIFACT EVIDENCE UNAVAILABLE", row)
        self.assertNotIn("MISSING", row)
        self.assertEqual(err, "")
        row, err = self.run_report("artifacts_truncated")
        self.assertIn("ARTIFACT EVIDENCE UNAVAILABLE", row)
        self.assertNotIn("MISSING", row)
        self.assertEqual(err, "")
        row, _ = self.run_report("artifacts_absent")
        self.assertIn("mutmut-report MISSING", row)
        self.assertIn("stryker-report MISSING", row)

    def test_successful_artifacts_and_duration_preserved(self):
        row, err = self.run_report("artifacts_present")
        self.assertIn("#7 (2026-12-23, schedule)", row)
        self.assertIn("✅ PASS", row)
        self.assertIn("2m 0s", row)
        self.assertIn("✅ mutmut-report", row)
        self.assertIn("✅ stryker-report", row)
        self.assertIn("https://github.com/synthetic/test/actions/runs/123", row)
        self.assertEqual(err, "")

    def test_malformed_timestamp_reports_unavailable_duration(self):
        row, err = self.run_report("bad_time")
        self.assertIn("| n/a |", row)
        self.assertEqual(err, "")

    def test_no_token_is_unavailable_and_does_not_expose_env(self):
        row, err = self.run_report("empty", token=False)
        self.assertIn("API UNAVAILABLE", row)
        self.assertNotIn("NO COMPLETED RUN", row)
        self.assertEqual(err, "")


if __name__ == "__main__":
    unittest.main()

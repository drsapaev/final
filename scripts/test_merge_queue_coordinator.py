"""Pure request-sequence tests plus wiring assertions for the GitHub merge slot."""

import json
import os
import runpy
import subprocess
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import yaml
from merge_queue_coordinator import APP_LOGIN, REPOSITORY, Blocked, Coordinator

BASE, HEAD, SYNC, OTHER = (digit * 40 for digit in "abcd")
REPO = f"repos/{REPOSITORY}"
PR = f"{REPO}/pulls/10"
ROOT = Path(__file__).resolve().parents[1]


class GitHub:
    def __init__(self):
        self.calls = []
        self.t = 0
        self.on_sleep = lambda: None
        self.base, self.head = BASE, HEAD
        self.auto = None
        self.reviews = []
        self.comparison = "ahead"
        self.status = "clean"
        self.open = True
        self.fork = False
        self.parents = [HEAD, BASE]
        self.mergeable = True
        self.sync_head = SYNC
        self.update_error = None

    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds
        self.on_sleep()

    def request(self, endpoint, **kwargs):
        self.calls.append((endpoint, kwargs))
        if endpoint == f"{REPO}/git/ref/heads/main":
            return {"object": {"sha": self.base}}
        if endpoint.startswith(f"{REPO}/pulls?"):
            return [[{"number": 20, "auto_merge": self.auto}]]
        if endpoint == PR:
            return {
                "state": "open" if self.open else "closed", "draft": False,
                "base": {"ref": "main"}, "auto_merge": None,
                "head": {"ref": "topic", "sha": self.head,
                         "repo": {"full_name": "other/fork" if self.fork else REPOSITORY}},
                "user": {"login": "contributor"}, "mergeable": self.mergeable,
                "mergeable_state": self.status,
            }
        if endpoint.startswith(f"{REPO}/compare/"):
            return {"status": self.comparison}
        if endpoint == f"{PR}/update-branch":
            if self.update_error:
                raise Blocked(self.update_error)
            self.head = self.sync_head
            return {"message": "Updating"}
        if endpoint.startswith(f"{REPO}/commits/"):
            return {"parents": [{"sha": value} for value in self.parents]}
        if endpoint.startswith(f"{PR}/reviews?"):
            return [deepcopy(self.reviews)]
        raise AssertionError(endpoint)

    def review(self, commit_id, state="APPROVED", login=APP_LOGIN):
        self.reviews.append({"user": {"login": login}, "commit_id": commit_id, "state": state})


class CoordinatorTests(unittest.TestCase):
    def setUp(self):
        self.gh = GitHub()
        self.queue = Coordinator(self.gh.request, "10", sleep=self.gh.sleep, clock=self.gh.now)

    def validate(self, timeout=30, reviewed_head=HEAD, summary="Reviewed diff and required evidence"):
        return self.queue.validate(BASE, HEAD, reviewed_head, summary, timeout=timeout)

    def test_current_head_needs_no_update(self):
        self.assertEqual(self.queue.prepare(HEAD), (BASE, HEAD))
        self.assertFalse(any(args.get("method") == "PUT" for _, args in self.gh.calls))

    def test_stale_base_synchronizes_only_exact_request(self):
        self.gh.comparison = "diverged"
        self.assertEqual(self.queue.prepare(HEAD), (BASE, SYNC))
        self.assertIn((f"{PR}/update-branch", {"method": "PUT", "body": {"expected_head_sha": HEAD}}), self.gh.calls)

    def test_changed_request_is_not_updated(self):
        with self.assertRaisesRegex(Blocked, "request is stale"):
            self.queue.prepare(OTHER)
        self.assertFalse(any(args.get("method") == "PUT" for _, args in self.gh.calls))

    def test_conflict_and_fork_do_not_get_write_attempts(self):
        self.gh.comparison, self.gh.mergeable = "diverged", False
        with self.assertRaisesRegex(Blocked, "resolve conflicts"):
            self.queue.prepare(HEAD)
        self.gh.fork = True
        with self.assertRaisesRegex(Blocked, "same-repo"):
            self.queue.prepare(HEAD)
        self.assertFalse(any(args.get("method") == "PUT" for _, args in self.gh.calls))

    def test_unexpected_sync_commit_is_rejected(self):
        self.gh.comparison = "diverged"
        self.gh.parents = [HEAD, OTHER]
        with self.assertRaisesRegex(Blocked, "Unexpected PR head"):
            self.queue.prepare(HEAD)

    def test_uncertain_update_has_no_retry(self):
        self.gh.comparison = "diverged"
        self.gh.update_error = "GitHub API failed: HTTP 503."
        with self.assertRaisesRegex(Blocked, "503"):
            self.queue.prepare(HEAD)
        self.assertEqual(sum(args.get("method") == "PUT" for _, args in self.gh.calls), 1)

    def test_native_auto_merge_is_not_ignored(self):
        self.gh.auto = {}
        with self.assertRaisesRegex(Blocked, "Competing native"):
            self.queue.prepare(HEAD)
        self.gh.review(HEAD)
        with self.assertRaisesRegex(Blocked, "Competing native"):
            self.validate(timeout=30)

    def test_clean_reviewed_head_passes_without_formal_approval(self):
        self.validate()
        self.gh.review(OTHER, "CHANGES_REQUESTED")
        self.validate()

    def test_missing_or_stale_technical_review_is_rejected(self):
        with self.assertRaisesRegex(Blocked, "Technical review evidence"):
            self.validate(summary="  ")
        with self.assertRaisesRegex(Blocked, "exact current head"):
            self.validate(reviewed_head=OTHER)

    def test_technical_review_does_not_override_blocked_checks(self):
        self.gh.review(HEAD)
        self.gh.status = "blocked"
        with self.assertRaisesRegex(Blocked, "Timed out"):
            self.validate()

    def test_later_dismissal_and_requested_changes_do_not_merge(self):
        self.gh.review(HEAD)
        self.gh.review(HEAD, "DISMISSED")
        with self.assertRaisesRegex(Blocked, "withdrawn"):
            self.validate()
        self.gh.review(HEAD, "CHANGES_REQUESTED")
        with self.assertRaisesRegex(Blocked, "requested changes"):
            self.validate()

    def test_main_advance_from_uncoordinated_writer_invalidates_wait(self):
        self.gh.status = "blocked"
        self.gh.on_sleep = lambda: setattr(self.gh, "base", OTHER)
        with self.assertRaisesRegex(Blocked, "main moved"):
            self.validate(timeout=30)

    def test_pending_slot_detects_head_drift(self):
        self.gh.status = "blocked"
        self.gh.on_sleep = lambda: setattr(self.gh, "head", OTHER)
        with self.assertRaisesRegex(Blocked, "PR changed"):
            self.validate(timeout=30)

    def test_sequential_slots_each_pin_current_main(self):
        self.gh.status = "blocked"

        def finish_checks():
            self.gh.status = "clean"

        self.gh.on_sleep = finish_checks
        self.validate(timeout=60)
        self.gh.base, self.gh.head, self.gh.comparison = OTHER, SYNC, "ahead"
        self.assertEqual(self.queue.prepare(SYNC), (OTHER, SYNC))


class WorkflowTests(unittest.TestCase):
    def dispatch(self, *, summary="Reviewed the exact diff and CI", reviewed=HEAD,
                 state="clean", review=None):
        workflow = yaml.safe_load((ROOT / ".github/workflows/codex-pr-app.yml").read_text(encoding="utf-8"))
        job = next(iter(workflow["jobs"].values()))
        step = next(step for step in job["steps"] if step["name"] == "Apply the Codex review decision")
        python_script = step["run"].splitlines()[1:-1]
        env = {
            "APP_SLUG": "drsapaev-final-codex-pr",
            "GH_TOKEN": "synthetic-never-sent",
            "OPERATION": "merge", "PR_NUMBER": "10", "HEAD_SHA": HEAD,
            "GITHUB_REPOSITORY": REPOSITORY, "REVIEW_SUMMARY": summary,
            "REVIEWED_HEAD": reviewed, "QUEUE_ENABLED": "false",
        }
        calls = []

        def fake_gh(command, **kwargs):
            method, endpoint = command[3:5]
            body = json.loads(kwargs["input"]) if kwargs["input"] else None
            calls.append((method, endpoint, body))
            if endpoint == PR:
                response = {
                    "state": "open", "draft": False, "base": {"ref": "main"},
                    "head": {"sha": HEAD}, "user": {"login": "contributor"},
                    "mergeable": True, "mergeable_state": state,
                }
            elif endpoint == f"{PR}/reviews":
                response = [[review]] if review else [[]]
            elif endpoint == f"{PR}/merge":
                response = {"merged": True}
            else:
                raise AssertionError(endpoint)
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps(response))

        with TemporaryDirectory() as tmp:
            payload = Path(tmp) / "workflow_inline.py"
            payload.write_text("\n".join(python_script), encoding="utf-8")
            with patch.dict(os.environ, env, clear=True), patch("subprocess.run", side_effect=fake_gh):
                try:
                    runpy.run_path(str(payload), run_name="__main__")
                except SystemExit as exc:
                    return str(exc), calls
        return None, calls

    def test_dispatch_merges_exact_clean_head_without_separate_approval(self):
        failure, calls = self.dispatch()
        self.assertIsNone(failure)
        self.assertIn(("PUT", f"{PR}/merge", {"sha": HEAD, "merge_method": "squash"}), calls)
        self.assertFalse(any(method == "POST" for method, _, _ in calls))

    def test_dispatch_rejects_missing_or_stale_review_and_unsatisfied_checks(self):
        for inputs in ({"summary": " "}, {"reviewed": OTHER}, {"state": "blocked"}):
            with self.subTest(inputs=inputs):
                failure, calls = self.dispatch(**inputs)
                self.assertIsNotNone(failure)
                self.assertFalse(any(method == "PUT" for method, _, _ in calls))

    def test_dispatch_preserves_owner_only_private_environment_and_requires_input(self):
        workflow = yaml.load((ROOT / ".github/workflows/codex-pr-app.yml").read_text(encoding="utf-8"),
                             Loader=yaml.BaseLoader)
        self.assertEqual(workflow["on"]["workflow_dispatch"]["inputs"]["review_summary"]["required"], "true")
        job = next(iter(workflow["jobs"].values()))
        self.assertIn("github.actor == github.repository_owner", job["if"])
        self.assertIn("github.triggering_actor == github.repository_owner", job["if"])
        self.assertIn("refs/heads/main", job["if"])
        self.assertEqual(job["environment"], "codex-pr-app")

    def test_dispatch_does_not_merge_over_blocking_app_review(self):
        failure, calls = self.dispatch(review={
            "user": {"login": APP_LOGIN}, "commit_id": HEAD, "state": "CHANGES_REQUESTED",
        })
        self.assertIn("blocking", failure)
        self.assertFalse(any(method == "PUT" for method, _, _ in calls))

    def test_shared_group_is_opt_in_and_does_not_lock_approval(self):
        workflow = yaml.safe_load((ROOT / ".github/workflows/codex-pr-app.yml").read_text())
        group = workflow["concurrency"]
        self.assertEqual(group["queue"], "max")
        self.assertFalse(group["cancel-in-progress"])
        self.assertIn("inputs.operation == 'merge'", group["group"])
        self.assertIn("vars.FINAL_MERGE_QUEUE_ENABLED == 'true'", group["group"])
        self.assertIn("'final-main-merge-slot'", group["group"])
        job = next(iter(workflow["jobs"].values()))
        self.assertNotIn("concurrency", job)
        self.assertIn("github.triggering_actor == github.repository_owner", job["if"])
        self.assertEqual(job["environment"], "codex-pr-app")
        self.assertEqual(job["permissions"], {"contents": "read", "pull-requests": "read"})
        steps = job["steps"]
        rendered = "\n".join(step.get("run", "") for step in steps)
        self.assertNotIn("actions/checkout", str(steps))
        self.assertIn("github.workflow_sha", str(steps))
        self.assertIn("&& vars.FINAL_MERGE_QUEUE_ENABLED", steps[0]["if"])
        self.assertLess(rendered.index('prepare'), rendered.index(' wait'))
        self.assertLess(rendered.index(' wait'), rendered.index('actual_base'))
        self.assertLess(rendered.index('actual_base'), rendered.index('f"{endpoint}/merge"'))
        self.assertNotIn("--admin", rendered)
        self.assertIn('"sha": head_sha, "merge_method": "squash"', rendered)


if __name__ == "__main__":
    unittest.main()

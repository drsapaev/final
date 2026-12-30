"""No network, user checkout or clinic data required."""

import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "check_change_overlap.py"
SPEC = importlib.util.spec_from_file_location("check_change_overlap", SCRIPT)
scan = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(scan)

BASE, HEAD = "1" * 40, "2" * 40
PATCH = "@@ -2,3 +2,3 @@ def start_patient_visit():\n keep\n-private\n+revision\n keep"


def pr(number, path="views.py", delta=PATCH, base=BASE):
    return {
        "number": number, "base": base, "head": f"{number:040x}",
        "files": [{"filename": path, "status": "modified", "patch": delta}],
    }


class OverlapTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def cli(self, records, *options, code=0, cwd=None):
        src = self.root / "snapshot.json"
        src.write_text(json.dumps(records), encoding="utf-8")
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--json", "--snapshot", str(src), *options],
            cwd=cwd or self.root, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        self.assertNotIn("private", result.stdout + result.stderr)
        self.assertNotIn(str(self.root), result.stdout)
        return json.loads(result.stdout)

    def test_compare_actual_edits_not_context_or_different_bases(self):
        same = pr(2)
        adjacent = pr(3, delta=PATCH.replace("-2,3", "-3,3"))
        older = pr(4, base=HEAD)
        report = self.cli([pr(1), same, adjacent, older], "--no-worktrees")
        rows = {(r["left"], r["right"]): r for r in report["overlaps"]}
        self.assertEqual(rows["PR#1", "PR#2"]["lines"], [[3, 3]])
        self.assertEqual(rows["PR#1", "PR#3"]["lines"], [])
        self.assertIsNone(rows["PR#1", "PR#4"]["lines"])
        self.assertEqual(rows["PR#1", "PR#4"]["symbols"], ["start_patient_visit"])

    def test_postimage_states_keep_all_pairs_even_across_bases(self):
        left, same, different, absent = [pr(i, base=BASE if i == 1 else HEAD)
                                         for i in range(1, 5)]
        left["files"][0]["sha"] = same["files"][0]["sha"] = "a" * 40
        different["files"][0]["sha"] = "b" * 40
        report = self.cli([left, same, different, absent], "--no-worktrees")
        rows = {(r["left"], r["right"]): r for r in report["overlaps"]}
        self.assertEqual(rows["PR#1", "PR#2"]["postimage"], "identical")
        self.assertIsNone(rows["PR#1", "PR#2"]["lines"])
        self.assertTrue(rows["PR#1", "PR#2"]["symbols"])
        self.assertEqual(rows["PR#1", "PR#3"]["postimage"], "divergent")
        self.assertEqual(rows["PR#1", "PR#4"]["postimage"], "unknown")
        self.assertEqual(report["postimage_counts"],
                         {"identical": 1, "divergent": 2, "unknown": 3})

    def test_postimage_missing_invalid_deleted_and_rename_are_unknown(self):
        for status, sha in (("modified", None), ("modified", "invalid"),
                            ("modified", "0" * 40), ("removed", "a" * 40),
                            ("renamed", "a" * 40)):
            left, right = pr(1), pr(2)
            left["files"][0]["sha"] = "a" * 40
            right["files"][0].update(status=status, sha=sha)
            if status == "renamed":
                right["files"][0]["previous_filename"] = "old.py"
            rows = self.cli([left, right], "--no-worktrees")["overlaps"]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["postimage"], "unknown")

    def test_synthetic_55_shared_paths_distinguish_40_identical_15_divergent(self):
        left, right = pr(1), pr(2)
        left["files"] = []
        right["files"] = []
        for i in range(55):
            entry = {"filename": f"synthetic_{i}.txt", "status": "modified",
                     "patch": None, "sha": f"{i + 1:040x}"}
            left["files"].append(entry)
            right["files"].append({**entry, "sha": entry["sha"] if i < 40
                                   else f"{i + 100:040x}"})
        result = self.cli([left, right], "--no-worktrees")
        self.assertEqual(len(result["overlaps"]), 55)
        self.assertEqual(result["postimage_counts"],
                         {"identical": 40, "divergent": 15, "unknown": 0})

    def test_rename_delete_and_unavailable_diff_remain_visible(self):
        move = pr(1, "new.py", None)
        move["files"][0].update(status="renamed", previous_filename="old.py")
        delete = pr(2, "old.py", None)
        delete["files"][0]["status"] = "removed"
        before = self.cli([move, delete, pr(3, "new.py")], "--no-worktrees")
        self.assertEqual({r["path"] for r in before["overlaps"]}, {"old.py", "new.py"})
        self.assertTrue(all(r["lines"] is None for r in before["overlaps"]))

    def test_different_bases_without_symbols_are_path_only(self):
        delta = "@@ -1 +1 @@\n-before\n+after"
        row = self.cli([pr(1, delta=delta), pr(2, delta=delta, base=HEAD)],
                       "--no-worktrees")["overlaps"][0]
        self.assertTrue(row["file_only"])
        self.assertIsNone(row["lines"])

    def test_failed_compare_preserves_verified_files_but_not_coordinates(self):
        item = {"number": 9, "head": {"sha": HEAD}, "base": {"sha": BASE}}
        details = {**item, "changed_files": 1, "state": "open"}
        warnings = []
        with patch.object(scan, "request", side_effect=[[item], pr(9)["files"], details, OSError()]):
            records = list(scan.github("org/repo", warnings))
        report = scan.scan(scan.pulls([pr(1), *records]), warnings)
        self.assertFalse(report["complete"])
        self.assertEqual(len(report["overlaps"]), 1)
        self.assertIsNone(report["overlaps"][0]["lines"])
        self.assertIsNone(report["sources"][1]["base"])

    def test_insertions_and_typescript_function_hints(self):
        change = "@@ -3,0 +4 @@ export default function DisplayBoardUnified({\n+ extra"
        report = self.cli([pr(i, "a.tsx", change) for i in (1, 2)], "--no-worktrees")
        self.assertEqual(report["overlaps"][0]["symbols"], ["DisplayBoardUnified"])
        self.assertTrue(report["overlaps"][0]["lines"])

    def test_incomplete_result_never_clean(self):
        broken = pr(2)
        broken["files"][0]["filename"] = "../private"
        result = self.cli([pr(1), broken], "--no-worktrees", code=2)
        self.assertFalse(result["complete"])
        self.assertTrue(result["warnings"])
        self.assertFalse(self.cli([], code=2)["complete"])
        self.assertFalse(self.cli([pr(1, delta={})], "--no-worktrees", code=2)["complete"])

    def test_failed_api_does_not_leak_error_or_succeed(self):
        with (patch.object(sys, "argv", ["scan", "--github", "a/b", "--no-worktrees", "--json"]),
              patch.object(scan, "request", side_effect=OSError("private token")),
              patch("sys.stdout", new_callable=io.StringIO) as output):
            self.assertEqual(scan.main(), 2)
            self.assertNotIn("private", output.getvalue())
            self.assertFalse(json.loads(output.getvalue())["complete"])

    def test_local_watch_repeats_and_respects_minimum_and_ci(self):
        with (patch.dict(os.environ, {"CI": "", "GITHUB_ACTIONS": ""}),
              patch.object(sys, "argv", ["scan", "--watch", "5"]),
              patch.object(scan, "run", side_effect=[0, 2]) as run,
              patch.object(scan.time, "sleep", side_effect=[None, KeyboardInterrupt]),
              patch("sys.stderr", new_callable=io.StringIO)):
            self.assertEqual(scan.main(), 2)
            self.assertEqual(run.call_count, 2)
            for extra in (["--github", "a/b"], ["--no-worktrees"]):
                with patch.object(sys, "argv", sys.argv + extra), self.assertRaises(SystemExit):
                    scan.main()
            with patch.dict(os.environ, {"CI": "true"}), self.assertRaises(SystemExit):
                scan.main()

    def test_github_pages_and_changed_head(self):
        obj = {"number": 9, "head": {"sha": HEAD}, "base": {"sha": BASE}}
        details = {**obj, "changed_files": 1, "state": "open"}
        pages = [list(range(100)), [100]]
        with patch.object(scan, "request", side_effect=pages):
            self.assertEqual(list(scan.pages("org/repo", "pulls")), list(range(101)))
        for changed in ({"head": {"sha": "3" * 40}}, {"changed_files": 3001}, {}):
            responses = [[obj], pr(9)["files"], {**details, **changed},
                         {"merge_base_commit": {"sha": BASE}}]
            warnings = []
            with patch.object(scan, "request", side_effect=responses):
                pulls = list(scan.github("org/repo", warnings))
            self.assertEqual(bool(warnings), bool(changed))
            if not changed:
                self.assertEqual(pulls[0]["base"], BASE)

    def test_worktrees_dirty_committed_and_ast(self):
        repo = self.root / "main"
        repo.mkdir()

        def git(path, *args):
            env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
            return subprocess.check_output(
                ["git", "-C", path, "-c", "user.name=Test", "-c",
                 "user.email=test@example.invalid", *args], env=env, text=True,
            ).strip()

        git(repo, "init", "-q", "-b", "main")
        body = "def process():\n    x = 1\n    return x\n"
        (repo / ".gitignore").write_text("ignored.py\n")
        for path in ("views.py", "staged.py", "committed.py", "old.py"):
            (repo / path).write_text(body)
        git(repo, "add", ".")
        git(repo, "commit", "-qm", "base")
        base = git(repo, "rev-parse", "HEAD")
        for i, name in enumerate(("alpha", "beta"), 2):
            wt = self.root / name
            git(repo, "worktree", "add", "-q", "-b", name, wt)
            changed = body.replace("x = 1", "x = 2") if i == 2 else body.replace("return x", "return 3")
            (wt / "committed.py").write_text(changed)
            git(wt, "commit", "-qam", "change")
            (wt / "staged.py").write_text(changed)
            git(wt, "add", "staged.py")
            (wt / "views.py").write_text(changed)
            (wt / "new file.py").write_text("private")
            (wt / "ignored.py").write_text("private")
        original = git(self.root / "alpha", "status", "--porcelain")
        report = self.cli([pr(1, base=base, delta="@@ -2 +2 @@\n-a\n+b")],
                          "--base", "main", cwd=repo)
        self.assertEqual(original, git(self.root / "alpha", "status", "--porcelain"))
        rows = report["overlaps"]
        self.assertEqual({r["path"] for r in rows},
                         {"views.py", "staged.py", "committed.py", "new file.py"})
        self.assertEqual(len(rows), 6)
        by_path = {row["path"]: row for row in rows if row["left"].startswith("WT:")}
        self.assertEqual(by_path["committed.py"]["postimage"], "divergent")
        self.assertTrue(all(by_path[path]["postimage"] == "unknown" for path in
                            ("views.py", "staged.py", "new file.py")))
        self.assertTrue(all(r["symbols"] == ["process"] for r in rows if r["path"] != "new file.py"))
        self.assertFalse(self.cli([], "--base", "absent", cwd=repo, code=2)["complete"])

        alpha = self.root / "alpha"
        own = pr(1, base=base)
        own["head"] = git(alpha, "rev-parse", "HEAD")
        own["files"].append(pr(1, "committed.py")["files"][0])
        git(alpha, "mv", "old.py", "new.py")
        detached = self.root / "detached"
        git(repo, "worktree", "add", "-q", "--detach", detached, base)
        git(detached, "mv", "old.py", "new.py")
        rows = self.cli([own], "--base", "main", cwd=repo)["overlaps"]
        pair = [r for r in rows if r["left"] == "PR#1" and r["right"] == "WT:alpha"]
        self.assertEqual([r["path"] for r in pair], ["views.py"])
        self.assertTrue(pair[0]["file_only"])
        self.assertEqual({r["path"] for r in rows if r["right"].startswith("WT:detached-")},
                         {"old.py", "new.py"})


if __name__ == "__main__":
    unittest.main()

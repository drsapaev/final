"""Exercise real isolated Git + DevBrain and guard both launcher recipes."""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "scripts/agent_handoff.py"
MEMORY = ROOT / "scripts/devbrain_memory.py"


class Transfer(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cmd("git", "init", "-q")
        self.commit()
        self.task = json.loads(self.cmd(sys.executable, str(MEMORY), "begin", "--query", "Synthetic docs check"))["task_id"]
        self.capture(1)

    def cmd(self, *args, data="", rc=0):
        result = subprocess.run(args, cwd=self.root, input=data, capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, rc, result.stderr)
        return result.stdout

    def commit(self):
        self.cmd("git", "-c", "user.name=Fixture", "-c", "user.email=ci@example.invalid",
                 "commit", "--allow-empty", "-qm", "test fixture")

    def capture(self, revision):
        cp = {"allowed_paths": ["AGENTS.md"], "denied_paths": ["backend"],
              "next_step": "review only", "status": "handed_off", "blockers": ["local only"]}
        data = json.dumps({"task_id": self.task, "expected_revision": revision, "checkpoint": cp})
        out = self.cmd(sys.executable, str(MEMORY), "capture", data=data)
        self.assertEqual(json.loads(out)["result"], "OK")

    def packet(self, action="export", **options):
        return self.cmd(sys.executable, str(CLI), action, "--task", self.task, "--revision", "2", **options)

    def test_binding_and_minimization(self):
        value = self.packet()
        self.assertNotIn("review only", value)
        self.assertNotIn("AGENTS.md", value)
        self.assertEqual(json.loads(value)["blocker_count"], 1)
        self.packet("verify", data=value)
        self.packet("verify", data=value.replace('"revision":2', '"revision":3'), rc=1)
        self.packet("verify", data="x" * 1025, rc=1)
        self.capture(2)
        self.packet("verify", data=value, rc=1)

    def test_file_transport(self):
        value = self.packet()
        source = self.root / ".git" / "fixture.json"
        command = [sys.executable, str(CLI), "verify", "--task", self.task,
                   "--revision", "2", "--packet-file", str(source)]
        self.cmd(*command, rc=1)
        source.write_text(value, encoding="ascii")
        self.cmd(*command)
        for bad in (value.replace('"revision":2', '"revision":1'), value + " " * 1025):
            source.write_text(bad, encoding="ascii")
            self.cmd(*command, rc=1)

    def test_powershell_transport(self):
        if not shutil.which("pwsh") and os.environ.get("GITHUB_ACTIONS") != "true":
            self.skipTest("PowerShell Core required for the hosted wrapper test")
        # Keep generated data inside the disposable Git fixture. Use the same
        # wrapper and argument binding as the operator, never shell interpolation.
        fixture = self.root / ".scratch"
        fixture.mkdir()
        (self.root / ".git/info/exclude").write_text("/.scratch/\n", encoding="ascii")
        (self.root / "scripts").mkdir()
        for path in (CLI, MEMORY, ROOT / "scripts/run_python.ps1"):
            shutil.copy2(path, self.root / "scripts")
        self.cmd("git", "add", "scripts")
        self.commit()
        self.capture(2)
        env = dict(os.environ, TEST_TASK=self.task, PYTHONDONTWRITEBYTECODE="1")
        result = subprocess.run(
            ["pwsh", "-NoProfile", "-NonInteractive", "-Command", r"""
$ErrorActionPreference = 'Stop'
$id = $env:TEST_TASK
$revision = 3
$file = Join-Path $PWD '.scratch/proof.json'
$packet = & ./scripts/run_python.ps1 -PythonArgs @('scripts/agent_handoff.py','export','--task',$id,'--revision',"$revision")
if ($LASTEXITCODE -ne 0 -or !$packet) { throw 'Export failed' }
[IO.File]::WriteAllText($file, $packet, [Text.Encoding]::ASCII)
& ./scripts/run_python.ps1 -PythonArgs @('scripts/agent_handoff.py','verify','--task',$id,'--revision',"$revision",'--packet-file',$file)
exit $LASTEXITCODE
"""], cwd=self.root, capture_output=True, text=True, env=env, timeout=60, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Checkpoint matched", result.stdout)

    def test_dirty_and_different_head(self):
        value = self.packet()
        stray = self.root / "untracked"
        stray.touch()
        self.packet(rc=1)
        stray.unlink()
        self.commit()
        self.packet("verify", data=value, rc=1)


class Policy(unittest.TestCase):
    def test_guard_uses_shared_risk_rules(self):
        guard = (ROOT / "docs/runbooks/CODEX_SUPERPOWERS_GUARD.md").read_text("utf-8")
        root = (ROOT / "AGENTS.md").read_text("utf-8")
        self.assertIn("docs/runbooks/CODEX_SUPERPOWERS_GUARD.md", root)
        self.assertIn("../../AGENTS.md#task-execution", guard)
        self.assertIn("AGENT_POLICIES.md#gate-recipes", guard)
        self.assertIn("AGENT_POLICIES.md#skill-routing", guard)
        self.assertNotRegex(guard, r"(?i)\bGPT-\d|--known-root-cause")

    def test_references_and_commands(self):
        rules = (ROOT / "AGENTS.md").read_text("utf-8")
        procedures = (ROOT / "docs/runbooks/AGENT_POLICIES.md").read_text("utf-8")
        cycle = (ROOT / "docs/runbooks/AGENT_CYCLIC_WORKFLOW.md").read_text("utf-8")
        for phrase in ("gate not run; do not merge or deploy", "AI-authored by ChatGPT: yes",
                       "ai_safety_meta.requires_doctor_confirmation: true", "mandatory admin 2FA"):
            self.assertIn(phrase, rules)
        for text in (rules, cycle):
            self.assertNotIn("GPT-6 may", text)
            self.assertIn("AGENT_POLICIES.md#gate-recipes", text)
        for anchor in re.findall(r"AGENT_POLICIES\.md#([a-z-]+)", rules):
            self.assertIn(anchor, [re.sub("[^a-z -]", "", h.lower()).replace(" ", "-")
                                   for h in re.findall(r"^## (.+)$", procedures, re.M)])
        examples = re.findall(r"^\./scripts/run_agent_gate\.ps1 .*", procedures, re.M)
        self.assertEqual(len(examples), 2)
        self.assertEqual(examples[0].count("--scope "), 2)
        self.assertNotIn("--scope", examples[1])
        self.assertIn("Alembic migration", examples[1])
        for command in examples:
            self.assertIn("--handoff", command)


if __name__ == "__main__":
    unittest.main()

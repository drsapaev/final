"""Verify shell smoke verdicts without touching real services or credentials."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "smoke_test_staging.sh"


def staging(tmp_path):
    for path in ("scripts", "bin", "backend/tests/unit", "frontend/node_modules"):
        (tmp_path / path).mkdir(parents=True)
    shutil.copy2(SCRIPT, tmp_path / "scripts")
    # A parent worktree's GIT_DIR would redirect init outside the fixture.
    subprocess.run(
        ["git", "init", "-q", str(tmp_path)], check=True, env={"PATH": os.environ["PATH"]}
    )
    (tmp_path / ".git/hooks/pre-commit").touch()
    (tmp_path / ".pre-commit-config.yaml").touch()

    archive = tmp_path / "synthetic.dump"
    archive.write_bytes(b"PGDMP-fixture")
    python = tmp_path / "bin/python"
    python.write_text(
        "#!/usr/bin/env bash\n"
        "case \"$*\" in\n"
        '  *app.scripts.dr_drill*) test -s "$BACKUP_FILE" || exit 1; touch "$DRILL_MARKER"; exit "${STUB_DR_RC:-0}" ;;\n'
        '  *"pytest tests/unit/ -x"*) test -z "${BACKUP_FILE+x}" || exit 1; exit 0 ;;\n'
        '  *capture_exception*) exit "${STUB_SENTRY_RC:-0}" ;;\n'
        '  *RequireAiFeature*) exit "${STUB_AI_RC:-0}" ;;\n'
        '  *test_pii_masker.py*) exit "${STUB_PII_TEST_RC:-0}" ;;\n'
        "esac\n"
    )
    python.chmod(0o755)
    for command in ("bandit", "npm", "pre-commit"):
        (tmp_path / "bin" / command).symlink_to("/bin/true")

    def run(*args, **overrides):
        env = {
            "PATH": f"{tmp_path / 'bin'}:{os.defpath}",
            "SENTRY_DSN": "stub",
            "DATABASE_URL": "postgresql://fixture@127.0.0.1:15432/fixture",
            "STAGING_POSTGRES_HOST_PORT": "15432",
            "POSTGRES_DB": "fixture",
            "POSTGRES_USER": "fixture",
            "BACKUP_FILE": str(archive),
            "DRILL_MARKER": str(tmp_path / "drill-invoked"),
            "ARQ_TEST_REDIS_URL": "stub",
            **overrides,
        }
        return subprocess.run(
            ["bash", "scripts/smoke_test_staging.sh", *args],
            cwd=tmp_path,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )

    return run


class SmokeVerdictTests(unittest.TestCase):
    def test_restore_requires_an_explicit_local_target_and_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run = staging(root)
            marker = root / "drill-invoked"
            empty = root / "empty.dump"
            empty.touch()
            link = root / "symlink"
            link.symlink_to(root / "synthetic.dump")
            cases = [
                ({"BACKUP_FILE": ""}, 2, "SKIP"),
                ({"BACKUP_FILE": " "}, 1, "FAIL"),
                ({"BACKUP_FILE": "synthetic.dump"}, 1, "FAIL"),
                ({"BACKUP_FILE": str(empty)}, 1, "FAIL"),
                ({"BACKUP_FILE": str(link)}, 1, "FAIL"),
                ({"BACKUP_FILE": str(root / "absent.dump")}, 1, "FAIL"),
                ({"BACKUP_FILE": str(root / "synthetic.dump") + " "}, 1, "FAIL"),
                ({"STAGING_POSTGRES_HOST_PORT": "5432"}, 1, "FAIL"),
                ({"POSTGRES_DB": "other"}, 1, "FAIL"),
                ({"POSTGRES_USER": "other"}, 1, "FAIL"),
                ({"DATABASE_URL": "postgresql://fixture@example.invalid:15432/fixture"}, 1, "FAIL"),
                ({"DATABASE_URL": "postgresql://fixture@127.0.0.1:15432/fixture?host=other"}, 1, "FAIL"),
            ]
            for env, status, verdict in cases:
                with self.subTest(env=env):
                    result = run("--strict", **env)
                    self.assertEqual(result.returncode, status)
                    self.assertIn('"id":"DR_RESTORE","scope":"smoke","result":"' + verdict + '"', result.stdout)
                    self.assertFalse(marker.exists())
            result = run("--strict", STUB_DR_RC="3")
            self.assertTrue(marker.exists())
            self.assertEqual(result.returncode, 1)
            self.assertIn('"id":"DR_RESTORE","scope":"smoke","result":"FAIL"', result.stdout)

    def test_smoke_verdict(self):
        cases = [
            ((), {"SENTRY_DSN": ""}, 0),
            (("--strict",), {"SENTRY_DSN": ""}, 2),
            (("--strict",), {"ARQ_TEST_REDIS_URL": ""}, 2),
            ((), {"ARQ_TEST_REDIS_URL": ""}, 0),
            (("--strict",), {}, 0),
            (("--strict",), {"STUB_SENTRY_RC": "2"}, 1),
            (("--strict",), {"STUB_AI_RC": "1"}, 1),
            (("--strict",), {"SENTRY_DSN": "", "STUB_PII_TEST_RC": "2"}, 1),
            (("--unknown",), {}, 64),
        ]
        for args, env, expected in cases:
            with self.subTest(args=args, env=env), tempfile.TemporaryDirectory() as tmp:
                result = staging(Path(tmp))(*args, **env)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                self.assertNotIn("System is ready for production deploy", result.stdout)
                if expected != 64:
                    records = [
                        json.loads(line.removeprefix("SMOKE_JSON "))
                        for line in result.stdout.splitlines()
                        if line.startswith("SMOKE_JSON ")
                    ]
                    verdicts = {row["id"]: row["result"] for row in records}
                    self.assertEqual(len(records), 10)
                    self.assertEqual(len(verdicts), 10)
                    self.assertTrue(all(row["scope"] == "smoke" for row in records))
                    if "STUB_AI_RC" in env:
                        self.assertEqual(verdicts["AI_WIRING"], "FAIL")
                    if "STUB_PII_TEST_RC" in env:
                        self.assertEqual(verdicts["PII_UNIT"], "FAIL")
                    if env.get("ARQ_TEST_REDIS_URL") == "":
                        self.assertEqual(verdicts["ARQ_PIPELINE"], "SKIP")
                    if env.get("SENTRY_DSN") == "":
                        self.assertEqual(verdicts["SENTRY_CAPTURE"], "SKIP")
                if args == ("--strict",) and expected == 0:
                    self.assertIn("not full staging validation", result.stdout)

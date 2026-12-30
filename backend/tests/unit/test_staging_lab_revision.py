"""Exercise the protected Lab revision step offline with the real verifier."""

import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = (ROOT / ".github/workflows/staging-miniapp-pr.yml").read_text(
    encoding="utf-8"
)
STEP = (
    "- name: Verify Lab candidate against its running backend and disposable database"
)
CANDIDATE = "42e75788d8e42c37a22102a432a52cf5d9c0aba2"
HEAD = "0181_cart_rls_visibility"
CHECKER = Path("scripts/check_acceptance_revision.py")


def checker_path(test_file):
    # mutmut mirrors the workflows under backend/, but the verifier remains
    # in the checkout. Never select a different verifier by file existence.
    suite = test_file.parents[2]
    if suite.name == "mutants" and suite.parent.name == "backend":
        suite = suite.parent
    return suite.parent / CHECKER


@pytest.mark.parametrize("suite", ["backend", "backend/mutants"])
def test_checker_comes_from_repository_in_both_layouts(suite):
    root = Path("checkout")
    test_file = root / suite / "tests/unit/test_staging_lab_revision.py"
    assert checker_path(test_file) == root / CHECKER


def test_lab_revision_precedes_ingress_and_delivery():
    before, step = WORKFLOW.split(STEP)
    assert "Start protected synthetic stack" in before
    assert "Expose only the verified Mini App gateway" in step
    assert "Process one versioned visit reminder" in step
    assert step.startswith(
        "\n        if: inputs.native-lab-candidate\n        shell: bash\n"
    )
    assert f'test "$sha" = {CANDIDATE}' in before
    assert f"--candidate-sha {CANDIDATE} " in step
    assert f"--declared-head {HEAD} " in step


@pytest.fixture
def lab(tmp_path, request):
    env = {
        key: os.environ[key]
        for key in ("PATH", "SystemRoot", "TMP", "TEMP")
        if key in os.environ
    }
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_ALLOW_PROTOCOL="file",
        RUNNER_TEMP=".",
        GITHUB_RUN_ID="7001",
        GITHUB_RUN_ATTEMPT="1",
        GITHUB_STEP_SUMMARY="summary",
        TEST_PYTHON=Path(sys.executable).as_posix(),
    )
    project = tmp_path / "miniapp-native-7001-1"
    source = project / "source"
    versions = source / "backend/alembic/versions"
    versions.mkdir(parents=True)
    (source / "backend/alembic.ini").write_text(
        "[alembic]\nscript_location = alembic\n"
    )
    (versions / "revision.py").write_text(
        f"revision = '{HEAD}'\ndown_revision = None\n"
    )

    def git(*args):
        return subprocess.check_output(
            [
                "git",
                "-c",
                "user.name=SYNTHETIC",
                "-c",
                "user.email=test@example.invalid",
                *args,
            ],
            env=env,
            cwd=source,
            text=True,
        ).strip()

    git("init", "-q")
    git("add", "backend")
    git("commit", "-qm", "candidate")
    candidate = git("rev-parse", "HEAD")
    (source / "scripts").mkdir()
    checker = (
        checker_path(Path(__file__).resolve()).read_bytes().replace(b"\r\n", b"\n")
    )
    (source / CHECKER).write_bytes(getattr(request, "param", checker))
    git("add", CHECKER.as_posix())
    git("commit", "-qm", "workflow")
    env.update(WORKFLOW_SHA=git("rev-parse", "HEAD"), REVIEWED_SHA=candidate)
    git("checkout", "-q", "--detach", candidate)

    compose = project / "compose"
    compose.write_text(
        """#!/usr/bin/env bash
set -eu
if [[ "$*" == 'exec -T backend python -c '* ]]; then
    [[ "$6" == *'http://127.0.0.1:18000/'* && "$6" == *'["version"]'* ]]
    echo "$SERVED"
    exit "$BACKEND_STATUS"
fi
test "$*" = 'exec -T postgres psql -XqAt -0 --set ON_ERROR_STOP=on -U miniapp_synthetic -d miniapp_synthetic -c BEGIN READ ONLY; SELECT version_num FROM public.alembic_version; COMMIT;'
if [[ -n "$ROWS" ]]; then printf '%b' "$ROWS"; fi
echo private-diagnostic >&2
exit "$DB_STATUS"
""",
        newline="\n",
    )
    compose.chmod(0o700)
    step = WORKFLOW.split(STEP)[1].split("\n      - name:", 1)[0]
    script = textwrap.dedent(step.split("run: |\n")[1]).replace(CANDIDATE, candidate)
    bash = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"

    def run(rows=(HEAD,), served=candidate, db_status=0, backend_status=0):
        proc = subprocess.run(
            [bash, "--noprofile", "--norc", "-s"],
            input=('python3() { "$TEST_PYTHON" "$@"; }\n' + script).encode(),
            env=dict(
                env,
                SERVED=served,
                ROWS="".join(row + r"\0000" for row in rows),
                DB_STATUS=str(db_status),
                BACKEND_STATUS=str(backend_status),
            ),
            cwd=tmp_path,
            capture_output=True,
            timeout=30,
        )
        summary = tmp_path / "summary"
        evidence = summary.read_text() if summary.exists() else ""
        assert (
            b"private-diagnostic" not in proc.stdout + proc.stderr + evidence.encode()
        )
        return proc, json.loads(evidence) if evidence else None

    return run, source


@pytest.mark.parametrize(
    "rows,blocker",
    [
        ((HEAD,), None),
        ((), "DATABASE_HEAD_NOT_SINGLE"),
        ((HEAD, HEAD), "DATABASE_HEAD_NOT_SINGLE"),
        ((HEAD, "older"), "DATABASE_HEAD_NOT_SINGLE"),
        (("older",), "DATABASE_HEAD_MISMATCH"),
        (("0177_morning_qr_closed_at",), "DATABASE_HEAD_MISMATCH"),
        (("0179_registrar_cart_total",), "DATABASE_HEAD_MISMATCH"),
        (("0180_free_visit_guard",), "DATABASE_HEAD_MISMATCH"),
        (("invalid\nrow",), "UNVERIFIED_SOURCE_OR_INVALID_EVIDENCE"),
    ],
)
def test_lab_requires_one_observed_source_head(lab, rows, blocker):
    run, _ = lab
    proc, evidence = run(rows=rows)
    assert proc.returncode == int(bool(blocker)), proc.stderr
    assert evidence["result"] == ("BLOCKED" if blocker else "PASS")
    assert evidence["blockers"] == ([blocker] if blocker else [])
    if "observed_heads" in evidence:
        assert evidence["observed_heads"] == list(rows)


def test_lab_rejects_stale_served_version(lab):
    run, _ = lab
    proc, evidence = run(served="a" * 40)
    assert proc.returncode == 1
    assert evidence["blockers"] == ["EXECUTION_REVISION_MISMATCH"]


@pytest.mark.parametrize(
    "failure", [{"db_status": 1}, {"backend_status": 1}, {"served": "invalid"}]
)
def test_lab_never_uses_partial_or_invalid_probe_output(lab, failure):
    run, _ = lab
    proc, evidence = run(**failure)
    assert proc.returncode != 0
    assert evidence is None


def test_lab_rejects_dirty_candidate(lab):
    run, source = lab
    (source / "unexpected").touch()
    proc, evidence = run()
    assert proc.returncode == 1
    assert evidence["blockers"] == ["UNVERIFIED_SOURCE_OR_INVALID_EVIDENCE"]


@pytest.mark.parametrize("lab", [b"raise SystemExit(0)\n"], indirect=True)
def test_lab_rejects_unreviewed_verifier(lab):
    run, _ = lab
    proc, evidence = run()
    assert proc.returncode != 0
    assert evidence is None

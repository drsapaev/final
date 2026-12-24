"""Exercise the isolated registrar checkout guards without a remote or credentials."""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

WORKFLOWS = Path(__file__).resolve().parents[3] / ".github" / "workflows"
DISPATCH = (WORKFLOWS / "staging-miniapp-native-live.yml").read_text(encoding="utf-8")
PROTECTED = (WORKFLOWS / "staging-miniapp-pr.yml").read_text(encoding="utf-8")
SHA = "6032573b5324ea9229d9ebf6c145b04570976dd3"
TREE = "78e15c6fedf7e54dc959e4aef2916ea9c71434c7"
HELPER = "706ecb114ed1994c33ec552dd1514d9d6b787eaa"
MAIN = "b" * 40


def test_dispatch_is_manual_and_isolated():
    mode = "registrar-6032573-arq"
    assert f"native-registrar-arq: ${{{{ inputs.acceptance == '{mode}' ||" in DISPATCH
    assert f"native-arq: ${{{{ inputs.acceptance == '{mode}' ||" in DISPATCH
    for workflow in (DISPATCH, PROTECTED):
        assert f"inputs.source-sha == '{SHA}'" in workflow
        assert "github.run_attempt == '1'" in workflow
        assert "github.actor == github.repository_owner" in workflow
        assert "github.triggering_actor == github.repository_owner" in workflow
    gate = PROTECTED.split("(!inputs.native-registrar-arq ||", 1)[1].split(")) &&", 1)[
        0
    ]
    assert (
        "inputs.native-arq && !inputs.native-lab-arq && !inputs.native-queue-clear"
        in gate
    )
    assert "github.ref == 'refs/heads/main'" in gate
    assert "environment: staging-integrations" in PROTECTED


@pytest.mark.parametrize(
    "bad_field",
    [None, "sha", "GITHUB_RUN_ATTEMPT", "candidate", "main", "tree", "helper_blob"],
)
def test_exact_checkout_fails_closed(tmp_path, bad_field):
    shell = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
    executable = shutil.which(shell)
    if not executable:
        pytest.skip("Bash is required for the Actions checkout fragment")
    start = 'elif [[ "$RUN_REGISTRAR_ARQ" == true ]]; then\n'
    fragment = PROTECTED.split(start, 1)[1].split("          elif ", 1)[0]
    env = {
        "sha": SHA,
        "candidate": SHA,
        "GITHUB_RUN_ATTEMPT": "1",
        "WORKFLOW_SHA": MAIN,
        "main": MAIN,
        "tree": TREE,
        "helper_blob": HELPER,
    }
    if bad_field:
        env[bad_field] = "2" if bad_field == "GITHUB_RUN_ATTEMPT" else "0" * 40
    stub = r"""
        set -euo pipefail
        source=source origin=offline d=. GITHUB_STEP_SUMMARY=summary
        git() {
            case "$3" in
                fetch) [[ "$*" == *refs/heads/codex/registrar-candidate-6032573:refs/remotes/origin/registrar* ]] ;;
                rev-parse)
                    case "$4" in
                        refs/remotes/origin/main) echo "$main" ;;
                        refs/remotes/origin/registrar) echo "$candidate" ;;
                        "$sha^{tree}") echo "$tree" ;;
                        "$WORKFLOW_SHA:ops/scripts/staging_miniapp_arq_check.py") echo "$helper_blob" ;;
                        *) return 1 ;;
                    esac ;;
                show) test "$4" = "$WORKFLOW_SHA:ops/scripts/staging_miniapp_arq_check.py" && echo trusted ;;
                *) return 1 ;;
            esac
        }
    """
    result = subprocess.run(
        [executable, "--noprofile", "--norc", "-s"],
        cwd=tmp_path,
        input=textwrap.dedent(stub) + textwrap.dedent(fragment),
        env={
            **env,
            **{k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ},
        },
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert (result.returncode == 0) == (bad_field is None), result.stderr
    assert (tmp_path / "arq-check.py").exists() == (bad_field is None)


def test_private_menu_and_final_identity_check_precede_dispatch():
    assert (
        "USE_PRIVATE_ARQ_MENU: ${{ inputs.native-lab-arq || inputs.native-registrar-arq }}"
        in PROTECTED
    )
    assert "for check in link ready; do" in PROTECTED
    step = PROTECTED.split("- name: Process one versioned visit reminder", 1)[1]
    assert step.index('test ! -e "$d/menu-install-armed"') < step.index(
        'cat "$d/recheck-bot.py"'
    )
    assert step.index("user.chat_id != int(sys.stdin.readline())") < step.index(
        'enqueue "$REVIEWED_SHA"'
    )
    assert step.index('enqueue "$REVIEWED_SHA"') < step.index('worker "$REVIEWED_SHA"')
    assert step.index('worker "$REVIEWED_SHA"') < step.index('verify "$REVIEWED_SHA"')


def test_registrar_uses_the_reviewed_limited_worker_before_any_send():
    path = "ops/scripts/staging_lab_arq_worker.py"
    source = (WORKFLOWS.parents[1] / path).read_bytes().replace(b"\r\n", b"\n")
    blob = hashlib.sha1(
        b"blob %d\0" % len(source) + source, usedforsecurity=False
    ).hexdigest()
    assert f"worker_path={path}" in PROTECTED
    assert f'rev-parse "$WORKFLOW_SHA:$worker_path")" = {blob}' in PROTECTED
    assert 'show "$WORKFLOW_SHA:$worker_path" > "$d/limited-worker.py"' in PROTECTED
    assert f'REGISTRAR_SHA = "{SHA}"' in source.decode()
    assert f'LAB_RELEASE_SHA = "{LAB_RELEASE}"' in source.decode()
    bootstrap = PROTECTED.split(
        "- name: Provision isolated reminder database roles", 1
    )[1].split("- name:", 1)[0]
    assert (
        "(inputs.native-lab-arq || inputs.native-registrar-arq) && !inputs.native-queue-clear"
        in bootstrap
    )
    assert "enable_registrar_decisions=False" in bootstrap
    assert "exec -T -e TELEGRAM_BOT_TOKEN= backend" in bootstrap
    assert f'registrar = sys.argv[1] == "{SHA}"' in bootstrap
    step = PROTECTED.split("- name: Process one versioned visit reminder", 1)[1]
    guard = 'if [[ "$RUN_LAB_ARQ_ACCEPTANCE" == true || "$RUN_REGISTRAR_ARQ" == true ]]; then'
    assert step.count(guard) == 2
    assert "runtime=registrar_reminder_runtime" in step
    assert "TRUSTED_DB_RUNTIME_ROLE: $runtime" in step
    assert (
        "DATABASE_URL: postgresql+psycopg://$runtime@postgres:5432/miniapp_synthetic"
        in step
    )
    assert "PGTZ: UTC" in step
    limited = step.rsplit(guard, 1)[1].split("elif !", 1)[0]
    assert limited.index('provision "$REVIEWED_SHA"') < limited.index(
        'preflight "$REVIEWED_SHA"'
    )
    assert limited.index('preflight "$REVIEWED_SHA"') < limited.index(
        'ARQ_STAGING_BOT_TOKEN="$token"'
    )
    assert limited.count('worker "$REVIEWED_SHA"') == 1
    assert (
        "exit 1" in limited.split('preflight "$REVIEWED_SHA"', 1)[1].split("fi\n", 1)[0]
    )


LAB_RELEASE = "354175777cccda4563ee3e46965e720911e2290f"
LAB_TREE = "07486aaa92bdf5e731677dd5da590471dda1b762"
REGISTRY_BLOB = "093968f1364b9eb8004d6c5bf6bfa753e6f85045"


def test_lab_release_is_owner_only_and_bound_to_the_restricted_worker():
    mode = "lab-35417577-arq"
    assert "lab-a86c0178-arq" not in DISPATCH
    assert "lab-d0e4001b-arq" not in DISPATCH
    assert "d0e4001bf49b79046b7a5c5d7c0ce2ab7a801d02" not in PROTECTED
    assert f"native-lab-release: ${{{{ inputs.acceptance == '{mode}' }}}}" in DISPATCH
    for key in ("native-registrar-arq", "native-arq"):
        binding = DISPATCH.split(f"      {key}: ", 1)[1].splitlines()[0]
        assert f"inputs.acceptance == '{mode}'" in binding
    owner = DISPATCH.split(f"(inputs.acceptance != '{mode}' ||", 1)[1].split(
        ")) &&", 1
    )[0]
    guard = PROTECTED.split("(!inputs.native-registrar-arq ||", 1)[1].split(
        ")))) &&", 1
    )[0]
    for rule in (owner, guard):
        for required in (
            "github.actor == github.repository_owner",
            "github.triggering_actor == github.repository_owner",
            "github.run_attempt == '1'",
            "!inputs.clear-staging-menu-queue",
            "github.ref == 'refs/heads/main'",
            f"inputs.source-sha == '{LAB_RELEASE}'",
        ):
            assert required in rule
    assert "(!inputs.native-lab-release || inputs.native-registrar-arq)" in PROTECTED
    assert "!inputs.native-lab-release &&" in guard
    assert "(inputs.native-lab-release &&" in guard
    assert (
        "!inputs.native-queue-clear" in guard and "!inputs.confirm-queue-clear" in guard
    )
    assert f' or sys.argv[1] == "{LAB_RELEASE}"' in PROTECTED
    step = PROTECTED.split("- name: Process one versioned visit reminder", 1)[1]
    before_send = step.split('if [[ "$RUN_LAB_RELEASE" == true ]]; then', 1)[1].split(
        "else", 1
    )[0]
    assert f'test "$REVIEWED_SHA" = {LAB_RELEASE}' in before_send
    assert 'rev-parse HEAD)" = "$REVIEWED_SHA"' in before_send
    assert 'rev-parse refs/remotes/origin/main)" = "$WORKFLOW_SHA"' in before_send
    assert "--depth=2" in before_send
    assert (
        'rev-list --parents -n1 "$WORKFLOW_SHA")" = "$WORKFLOW_SHA $REVIEWED_SHA"'
        in before_send
    )
    assert f'rev-parse "HEAD^{{tree}}")" = {LAB_TREE}' in before_send
    assert step.index(before_send) < step.index('cat "$d/recheck-bot.py"')


@pytest.mark.parametrize(
    "bad_field",
    [
        None,
        "sha",
        "main",
        "parent",
        "extra_parent",
        "registry_blob",
        "previous_release",
        "tree",
        "helper_blob",
        "delta",
        "GITHUB_RUN_ATTEMPT",
    ],
)
def test_lab_release_checkout_rejects_drift(tmp_path, bad_field):
    shell = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
    executable = shutil.which(shell)
    if not executable:
        pytest.skip("Bash is required for Actions checkout")
    start = 'elif [[ "$RUN_LAB_RELEASE" == true ]]; then\n'
    fragment = PROTECTED.split(start, 1)[1].split("          elif ", 1)[0]
    assert "--depth=2" in fragment
    _, workflow = fragment.split('git -C "$source" diff --quiet')
    assert '"$sha" "$WORKFLOW_SHA" -- .' in workflow
    assert {
        line.strip().split("'", 2)[1]
        for line in workflow.splitlines()
        if ":(exclude,literal)" in line
    } == {
        ":(exclude,literal)" + path
        for path in (
            ".github/workflows/staging-miniapp-native-live.yml",
            ".github/workflows/staging-miniapp-pr.yml",
            "backend/tests/unit/test_staging_registrar_arq_workflow.py",
            "ops/scripts/staging_lab_arq_worker.py",
        )
    }
    env = {
        "sha": LAB_RELEASE,
        "main": MAIN,
        "WORKFLOW_SHA": MAIN,
        "parent": LAB_RELEASE,
        "registry_blob": REGISTRY_BLOB,
        "tree": LAB_TREE,
        "delta": "clean",
        "helper_blob": HELPER,
        "GITHUB_RUN_ATTEMPT": "1",
    }
    if bad_field == "extra_parent":
        env["parent"] += " " + "c" * 40
    elif bad_field in ("previous_release", "sha"):
        previous = "a86c017840dc4a323d079e10ee401a39f05341e8"
        env["sha"] = previous if bad_field == "previous_release" else "0" * 40
        env["parent"] = env["sha"]
    elif bad_field:
        env[bad_field] = "2" if bad_field == "GITHUB_RUN_ATTEMPT" else "0" * 40
    stub = r"""
        set -euo pipefail
        source=source origin=offline d=. GITHUB_STEP_SUMMARY=summary
        git() {
            case "$3" in
                fetch) [[ "$*" == *refs/heads/main:refs/remotes/origin/main* ]] ;;
                rev-list)
                    case "$6" in
                        "$WORKFLOW_SHA") echo "$main $parent" ;;
                        *) return 1 ;;
                    esac ;;
                rev-parse)
                    case "$4" in
                        refs/remotes/origin/main) echo "$main" ;;
                        "$sha:docs/audit-registry/registry.json") echo "$registry_blob" ;;
                        "$sha^{tree}") echo "$tree" ;;
                        "$WORKFLOW_SHA:ops/scripts/staging_miniapp_arq_check.py") echo "$helper_blob" ;;
                        *) return 1 ;;
                    esac ;;
                diff)
                    case "$8" in
                        "$sha") test "$delta" = clean ;;
                        *) return 1 ;;
                    esac ;;
                show) test "$4" = "$WORKFLOW_SHA:ops/scripts/staging_miniapp_arq_check.py" && echo trusted ;;
                *) return 1 ;;
            esac
        }
    """
    result = subprocess.run(
        [executable, "--noprofile", "--norc", "-s"],
        cwd=tmp_path,
        input=textwrap.dedent(stub) + textwrap.dedent(fragment),
        env={
            **env,
            **{k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ},
        },
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert (result.returncode == 0) == (bad_field is None), result.stderr
    assert (tmp_path / "arq-check.py").exists() == (bad_field is None)


@pytest.mark.parametrize(
    "drift",
    [None, "main", "head", "tree", "parent", "limited-worker.py", "arq-check.py"],
)
def test_lab_release_rechecks_files_and_source_before_private_send(tmp_path, drift):
    """Exercise the last guard with the real scripts, without a remote or a token."""
    shell = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
    executable = shutil.which(shell)
    if not executable or not shutil.which("git"):
        pytest.skip("Bash and Git are required for the pre-send guard")
    step = PROTECTED.split("- name: Process one versioned visit reminder", 1)[1]
    fragment = step.split('if [[ "$RUN_LAB_RELEASE" == true ]]; then\n', 1)[1].split(
        "            else\n", 1
    )[0]
    scripts = WORKFLOWS.parents[1] / "ops" / "scripts"
    for name, path in (
        ("limited-worker.py", "staging_lab_arq_worker.py"),
        ("arq-check.py", "staging_miniapp_arq_check.py"),
    ):
        data = (scripts / path).read_bytes().replace(b"\r\n", b"\n")
        (tmp_path / name).write_bytes(data + (b"\n" if drift == name else b""))
    refs = {"main": MAIN, "head": LAB_RELEASE, "tree": LAB_TREE, "parent": LAB_RELEASE}
    if drift in refs:
        refs[drift] = "0" * 40
    stub = r"""
        set -euo pipefail
        d=.
        git() {
            if [[ "$1" == hash-object ]]; then
                command git hash-object --no-filters "$3"
                return
            fi
            case "$3:$4" in
                fetch:-q) [[ "$*" == *refs/heads/main:refs/remotes/origin/main* ]] ;;
                rev-parse:refs/remotes/origin/main) echo "$main" ;;
                rev-parse:HEAD) echo "$head" ;;
                "rev-parse:HEAD^{tree}") echo "$tree" ;;
                rev-list:--parents) echo "$WORKFLOW_SHA $parent" ;;
                *) return 1 ;;
            esac
        }
    """
    result = subprocess.run(
        [executable, "--noprofile", "--norc", "-s"],
        cwd=tmp_path,
        input=textwrap.dedent(stub) + textwrap.dedent(fragment),
        env={
            **refs,
            "WORKFLOW_SHA": MAIN,
            "REVIEWED_SHA": LAB_RELEASE,
            **{k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ},
        },
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert (result.returncode == 0) == (drift is None), result.stderr


@pytest.mark.parametrize(
    ("release", "registrar", "other_flags", "allowed"),
    [
        ("true", "true", (), True),
        ("false", "true", (), False),
        ("false", "false", (), False),
        ("true", "false", (), False),
        ("TRUE", "true", (), False),
        ("false", "false", ("lab_pr",), False),
        *[("true", "true", (flag,), False) for flag in ("menu", "lab_pr", "clear", "booking")],
    ],
)
def test_lab_release_gateway_adds_only_session_list(
    tmp_path, release, registrar, other_flags, allowed
):
    marker = 'python3 - "$d" "$RUN_ARQ_ACCEPTANCE" "$RUN_MENU_ACCEPTANCE" '
    assert PROTECTED.count(marker) == 1
    block = PROTECTED.split(marker)[1].split("<<'PY'\n", 1)[1].split("\n          PY\n", 1)[0]
    (tmp_path / "asset-list").write_text(
        "/usr/share/nginx/html/assets/synthetic.js\n", encoding="utf-8"
    )
    flags = [str(key in other_flags).lower() for key in ("menu", "lab_pr", "clear", "booking")]
    env = {"RUN_LAB_RELEASE": release, "RUN_REGISTRAR_ARQ": registrar}
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    subprocess.run(
        [sys.executable, "-I", "-c", textwrap.dedent(block), str(tmp_path), "true", *flags],
        env=env,
        cwd=tmp_path,
        check=True,
        timeout=10,
    )
    config = (tmp_path / "ingress.conf").read_text(encoding="utf-8")
    routes = config.split(" $destination {", 1)[1].split("\n}", 1)[0]
    assert "default denied;" in routes and "if ($destination = denied) { return 404; }" in config
    prefix = "/api/v1/telegram/mini-app/"
    expected = {
        f'"POST:{prefix}{path}" api;'
        for path in ("auth/exchange", "patient/manifest", "cabinet/summary", "onboarding/requests")
    }
    if allowed:
        expected.add(f"~^POST:{prefix}sessions/list$ api;")
    assert {line.strip() for line in routes.splitlines() if prefix in line} == expected

    if allowed:
        rule = next(
            line.split()[0] for line in routes.splitlines() if "sessions/list" in line
        )
        pattern = re.compile(rule.removeprefix("~"))
        assert pattern.search(f"POST:{prefix}sessions/list")
        for method, path in (
            ("GET", "sessions/list"),
            ("POST", "sessions/list/"),
            ("POST", "sessions/list?extra=1"),
            ("POST", "sessions/List"),
            ("POST", "sessions/revoke-all"),
            ("POST", "sessions/abc/revoke"),
        ):
            assert not pattern.search(f"{method}:{prefix}{path}")

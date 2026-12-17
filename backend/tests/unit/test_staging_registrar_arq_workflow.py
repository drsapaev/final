"""Exercise the isolated registrar checkout guards without a remote or credentials."""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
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


LAB_RELEASE = "a86c017840dc4a323d079e10ee401a39f05341e8"
LAB_TREE = "1a48b7526f22207158b62ad9eb2ed07867d0ba87"
LAB_SUPPORT = "e9ebe0cd8eb4a60ec53ab60f0451401f7bab8dae"
LAB_AUDIT = "9acc0113dca199bada82097007f2f5b2c4812f52"
REGISTRY_BLOB = "093968f1364b9eb8004d6c5bf6bfa753e6f85045"


def test_lab_release_is_owner_only_and_bound_to_the_restricted_worker():
    mode = "lab-a86c0178-arq"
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
    assert f"lab_support={LAB_SUPPORT}" in before_send
    assert f"lab_audit={LAB_AUDIT}" in before_send
    assert "--depth=4" in before_send
    for child, parent in (
        ("WORKFLOW_SHA", "lab_audit"),
        ("lab_audit", "lab_support"),
        ("lab_support", "REVIEWED_SHA"),
    ):
        assert (
            f'rev-list --parents -n1 "${child}")" = "${child} ${parent}"' in before_send
        )
    assert step.index(before_send) < step.index('cat "$d/recheck-bot.py"')


@pytest.mark.parametrize(
    "bad_field",
    [
        None,
        "sha",
        "main",
        "parent",
        "audit_parent",
        "support_parent",
        "registry_blob",
        "audit_delta",
        "workflow_delta",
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
    support, audit, workflow = fragment.split('git -C "$source" diff --quiet')[1:]
    assert '"$sha" "$lab_support" -- .' in support
    assert '"$lab_support" "$lab_audit" -- .' in audit
    assert '"$lab_audit" "$WORKFLOW_SHA" -- .' in workflow
    assert {
        line.strip().split("'", 2)[1]
        for line in support.splitlines()
        if ":(exclude,literal)" in line
    } == {
        ":(exclude,literal)" + path
        for path in (
            ".github/workflows/staging-miniapp-native-live.yml",
            ".github/workflows/staging-miniapp-pr.yml",
            "backend/tests/unit/test_staging_lab_arq_worker.py",
            "backend/tests/unit/test_staging_registrar_arq_workflow.py",
            "ops/scripts/staging_lab_arq_worker.py",
            "docs/runbooks/STAGING_VALIDATION.md",
        )
    }
    assert [s.strip().split("'")[1] for s in audit.splitlines() if "exclude" in s] == [
        ":(exclude,literal)docs/audit-registry/registry.json"
    ]
    assert {
        s.strip().split("'")[1] for s in workflow.splitlines() if "exclude" in s
    } == {
        ":(exclude,literal).github/workflows/staging-miniapp-pr.yml",
        ":(exclude,literal)backend/tests/unit/test_staging_registrar_arq_workflow.py",
        ":(exclude,literal)docs/runbooks/STAGING_VALIDATION.md",
    }
    env = {
        "sha": LAB_RELEASE,
        "main": MAIN,
        "WORKFLOW_SHA": MAIN,
        "parent": LAB_AUDIT,
        "audit_parent": LAB_SUPPORT,
        "support_parent": LAB_RELEASE,
        "registry_blob": REGISTRY_BLOB,
        "audit_delta": "clean",
        "workflow_delta": "clean",
        "tree": LAB_TREE,
        "delta": "clean",
        "helper_blob": HELPER,
        "GITHUB_RUN_ATTEMPT": "1",
    }
    if bad_field:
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
                        "$lab_audit") echo "$lab_audit $audit_parent" ;;
                        "$lab_support") echo "$lab_support $support_parent" ;;
                        *) return 1 ;;
                    esac ;;
                rev-parse)
                    case "$4" in
                        refs/remotes/origin/main) echo "$main" ;;
                        "$lab_audit:docs/audit-registry/registry.json") echo "$registry_blob" ;;
                        "$sha^{tree}") echo "$tree" ;;
                        "$WORKFLOW_SHA:ops/scripts/staging_miniapp_arq_check.py") echo "$helper_blob" ;;
                        *) return 1 ;;
                    esac ;;
                diff)
                    case "$8" in
                        "$sha") test "$delta" = clean ;;
                        "$lab_support") test "$audit_delta" = clean ;;
                        "$lab_audit") test "$workflow_delta" = clean ;;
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

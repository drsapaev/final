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
    role_list = bootstrap.split("registrar = sys.argv[1] in (", 1)[1].split(")", 1)[0]
    assert re.findall(r'"([a-f0-9]{40})"', role_list) == [
        SHA,
        REGISTRAR_11,
        LAB_RELEASE,
    ]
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


REGISTRAR_11 = "60cfad8a4e1241c8d86beea56291940983593130"
REGISTRAR_11_TREE = "fee27f463a79d1123ba72738a987236043e50a69"
LAB_RELEASE = "354175777cccda4563ee3e46965e720911e2290f"
LAB_TREE = "07486aaa92bdf5e731677dd5da590471dda1b762"
REGISTRY_BLOB = "093968f1364b9eb8004d6c5bf6bfa753e6f85045"
SUPERSEDED_LAB_CANDIDATE = "82a2808ad6a08226c1c65aafae2c95a15072e215"
PREVIOUS_LAB_CANDIDATE = "892d40090aab5f0632204bb8537eebd07a28d8a9"
OLDER_LAB_CANDIDATE = "de42cd5325b8e33a022355c78ca5e55566984e91"
LAB_CANDIDATE = "42e75788d8e42c37a22102a432a52cf5d9c0aba2"
LAB_CANDIDATE_TREE = "fc8f6ad63354d92fd3664934f4cf6e48db9165da"


def test_stage11_owner_and_exact_candidate_required_through_delivery():
    mode = "registrar-60cfad8a-arq"
    assert f"- {mode}" in DISPATCH
    for key in ("native-arq", "native-registrar-arq", "native-registrar-candidate"):
        assert (
            f"inputs.acceptance == '{mode}'"
            in DISPATCH.split(f"      {key}: ", 1)[1].splitlines()[0]
        )
    selector = DISPATCH.split(f"(inputs.acceptance != '{mode}' ||", 1)[1].split(
        ")) &&", 1
    )[0]
    guard = PROTECTED.split("(!inputs.native-registrar-candidate ||", 1)[1].split(
        ")) &&", 1
    )[0]
    for rule in (selector, guard):
        for required in (
            "github.actor == github.repository_owner",
            "github.triggering_actor == github.repository_owner",
            "github.run_attempt == '1'",
            "github.ref == 'refs/heads/main'",
            "github.workflow_sha == github.sha",
            "!inputs.clear-staging-menu-queue",
            f"inputs.source-sha == '{REGISTRAR_11}'",
        ):
            assert required in rule
    for forbidden in (
        "native-lab-arq",
        "native-lab-release",
        "native-lab-candidate",
        "native-live",
        "native-live-merged",
        "native-menu",
        "native-booking",
        "native-protected",
        "native-queue-clear",
        "confirm-queue-clear",
    ):
        assert f"!inputs.{forbidden}" in guard
    assert "inputs.native-registrar-arq && inputs.native-arq" in guard
    assert "github.event_name == 'workflow_dispatch'" in guard
    assert "staging-miniapp-native-live.yml@refs/heads/main" in guard
    recheck = 'bash "$d/verify-registrar-candidate.sh" "$d/source" "$REVIEWED_SHA" "$WORKFLOW_SHA" runtime'
    assert PROTECTED.count(recheck) == 3
    assert PROTECTED.index(recheck) < PROTECTED.index(
        "- name: Start protected synthetic stack"
    )
    expose = PROTECTED.split("- name: Expose only the verified Mini App gateway", 1)[1]
    assert expose.index(recheck) < expose.index('test -n "${TUNNEL_TOKEN:-}"')
    process = PROTECTED.split("- name: Process one versioned visit reminder", 1)[1]
    assert process.index(recheck) < process.index('test -n "$ARQ_STAGING_BOT_TOKEN"')
    assert process.index('cat "$d/recheck-bot.py"') < process.index(
        'enqueue "$REVIEWED_SHA"'
    )
    assert (
        "refs/heads/codex/registrar-candidate-60cfad8a:refs/remotes/origin/registrar"
        in PROTECTED
    )


def test_lab_history_window_with_real_git(tmp_path):
    """Exercise the workflow's fetch and ancestry checks on a shallow clone."""
    shell = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
    bash = shutil.which(shell)
    if not bash:
        pytest.skip("Bash is required for the Actions checkout")
    env = {
        **{k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ},
        "GIT_ALLOW_PROTOCOL": "file",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CONFIG_NOSYSTEM": "1",
    }

    def git(*args, data=None):
        result = subprocess.run(
            ["git", *args],
            cwd=tmp_path,
            env=env,
            input=data,
            stdout=subprocess.PIPE,
            check=True,
            timeout=15,
        )
        return result.stdout.decode().strip()

    def history(branch, count):
        # Batch commits and preserve LF-delimited fast-import records on Windows.
        return "".join(
            f"commit refs/heads/{branch}\n"
            f"committer SYNTHETIC-{branch} <lab@example.invalid> "
            f"{1700000000 + i} +0000\ndata 1\nx\n\n"
            for i in range(count)
        ).encode("ascii")

    git("init", "-q", "--bare", "origin.git")
    git("-C", "origin.git", "fast-import", "--quiet", data=history("main", 257))
    git("init", "-q", "source")
    git("-C", "source", "fast-import", "--quiet", data=history("other", 1))
    other = git("-C", "source", "rev-parse", "refs/heads/other")

    def ancestor(distance):
        return git("-C", "origin.git", "rev-parse", f"main~{distance}")

    marker = 'cat > "$d/verify-lab-candidate.sh" <<\'SH\'\n'
    script = textwrap.dedent(
        PROTECTED.split(marker, 1)[1].split("\n          SH\n", 1)[0]
    )
    start = script.index('git -C "$source" fetch')
    end = script.index('test "$(git -C "$source" rev-parse "$sha^{tree}")')
    checks = script[start:end].replace(
        "https://github.com/drsapaev/final.git", "../origin.git"
    )

    def verify(candidate, workflow):
        return subprocess.run(
            [bash, "--noprofile", "--norc", "-s", "--", "source", candidate, workflow],
            input="set -euo pipefail\nsource=$1 sha=$2 workflow=$3\n" + checks,
            cwd=tmp_path,
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )

    tip = ancestor(0)
    for distance in (63, 64, 65, 255):
        result = verify(ancestor(distance), tip)
        assert result.returncode == 0, (distance, result.stderr)
    assert git("-C", "source", "rev-list", "--count", tip) == "256"
    assert verify(ancestor(256), tip).returncode != 0
    assert verify(other, tip).returncode == 1
    assert verify(ancestor(65), ancestor(1)).returncode == 1


def test_merged_lab_candidate_is_an_owner_only_separate_mode():
    mode = "lab-42e75788-arq"
    assert "lab-82a2808a-arq" not in DISPATCH
    assert SUPERSEDED_LAB_CANDIDATE not in DISPATCH
    assert SUPERSEDED_LAB_CANDIDATE not in PROTECTED
    assert "lab-892d4009-arq" not in DISPATCH
    assert OLDER_LAB_CANDIDATE not in DISPATCH
    assert OLDER_LAB_CANDIDATE not in PROTECTED
    assert "lab-de42cd53-arq" not in DISPATCH
    assert PREVIOUS_LAB_CANDIDATE not in DISPATCH
    assert PREVIOUS_LAB_CANDIDATE not in PROTECTED
    assert f"- {mode}" in DISPATCH
    assert f"inputs.source-sha == '{LAB_CANDIDATE}'" in DISPATCH
    assert f"native-lab-candidate: ${{{{ inputs.acceptance == '{mode}' }}}}" in DISPATCH
    for key in ("native-arq", "native-lab-arq"):
        line = DISPATCH.split(f"      {key}: ", 1)[1].splitlines()[0]
        assert f"inputs.acceptance == '{mode}'" in line
    guard = PROTECTED.split("(!inputs.native-lab-candidate ||", 1)[1].split(")) &&", 1)[
        0
    ]
    for required in (
        "inputs.native-lab-arq && inputs.native-arq && !inputs.native-registrar-arq",
        "!inputs.native-lab-release && !inputs.native-live && !inputs.native-live-merged",
        "!inputs.native-menu && !inputs.native-booking && !inputs.native-protected",
        "!inputs.native-queue-clear && !inputs.clear-staging-menu-queue && !inputs.confirm-queue-clear",
        "github.actor == github.repository_owner && github.triggering_actor == github.repository_owner",
        "github.run_attempt == '1' && github.ref == 'refs/heads/main' && github.workflow_sha == github.sha",
        "github.workflow_ref == 'drsapaev/final/.github/workflows/staging-miniapp-native-live.yml@refs/heads/main'",
        f"inputs.source-sha == '{LAB_CANDIDATE}'",
    ):
        assert required in guard
    assert "environment: staging-integrations" in PROTECTED
    assert (
        "if: env.RUN_LAB_ARQ_ACCEPTANCE == 'true' && !inputs.native-lab-candidate"
        in PROTECTED
    )
    checkout = (
        'bash "$d/verify-lab-candidate.sh" "$source" "$sha" "$WORKFLOW_SHA" checkout'
    )
    assert PROTECTED.count(checkout) == 1
    rechecks = 'bash "$d/verify-lab-candidate.sh" "$d/source" "$REVIEWED_SHA" "$WORKFLOW_SHA" runtime'
    assert PROTECTED.count(rechecks) == 2
    expose = PROTECTED.split("- name: Expose only the verified Mini App gateway", 1)[1]
    assert expose.index(rechecks) < expose.index('test -n "${TUNNEL_TOKEN:-}"')
    process = PROTECTED.split("- name: Process one versioned visit reminder", 1)[1]
    assert process.index(rechecks) < process.index('test -n "$ARQ_STAGING_BOT_TOKEN"')


@pytest.mark.parametrize(
    "bad_field",
    [
        None,
        "sha",
        "workflow",
        "repository",
        "event",
        "ref",
        "attempt",
        "actor",
        "trigger",
        "event_sha",
        "workflow_ref",
        "fetch",
        "main",
        "ancestor",
        "tree",
        "registry",
        "candidate_worker",
        "previous_worker",
        "previous_tree",
        "superseded_tree",
        "ops/scripts/staging_miniapp_arq_check.py",
        "scripts/provision_encounter_benefit_role.py",
        "scripts/provision_all_free_backend_role.py",
        "scripts/provision_encounter_financial_role.py",
        "scripts/provision_capability_namespace.py",
        "backend/app/db/financial_capability_contract.py",
        "worker",
        "helper",
        "trusted_diff",
        "head",
        "dirty",
        "phase",
    ],
)
def test_merged_lab_candidate_checkout_fails_closed(tmp_path, bad_field):
    _check_candidate(tmp_path, "lab", LAB_CANDIDATE, LAB_CANDIDATE_TREE, bad_field)


@pytest.mark.parametrize(
    "bad_field",
    [
        None,
        "sha",
        "workflow",
        "repository",
        "event",
        "ref",
        "attempt",
        "actor",
        "trigger",
        "event_sha",
        "workflow_ref",
        "fetch",
        "main",
        "candidate",
        "tree",
        "worker",
        "helper",
        "trusted_diff",
        "head",
        "dirty",
        "phase",
        "runtime_worker",
        "runtime_helper",
    ],
)
def test_stage11_rejects_drift_before_delivery(tmp_path, bad_field):
    _check_candidate(tmp_path, "registrar", REGISTRAR_11, REGISTRAR_11_TREE, bad_field)


def _check_candidate(tmp_path, kind, candidate, tree, bad_field):
    shell = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
    executable = shutil.which(shell)
    if not executable:
        pytest.skip("Bash is required for the Actions checkout")
    marker = f"cat > \"$d/verify-{kind}-candidate.sh\" <<'SH'\n"
    fragment = PROTECTED.split(marker, 1)[1].split("\n          SH\n", 1)[0]
    stub = r"""
        git() {
            if [[ "$1" == hash-object ]]; then
                case "$3" in
                    */limited-worker.py) [[ "$BAD" == runtime_worker ]] && echo wrong || echo "$WORKER" ;;
                    */arq-check.py) [[ "$BAD" == runtime_helper ]] && echo wrong || echo "$HELPER" ;;
                    *) return 1 ;;
                esac
                return
            fi
            case "$3" in
                fetch) [[ "$BAD" != fetch ]] ;;
                merge-base) [[ "$BAD" != ancestor ]] ;;
                diff)
                    if [[ "$*" == *"HEAD --"* ]]; then [[ "$BAD" != dirty ]]
                    elif [[ "$BAD" == *.py ]]; then
                        # A changed file only trips git diff if the guard includes it.
                        for path in "$@"; do
                            if [[ "$path" == "$BAD" ]]; then return 1; fi
                        done
                        return 0
                    else [[ "$BAD" != trusted_diff ]]; fi ;;
                rev-parse)
                    case "$4" in
                        refs/remotes/origin/main) [[ "$BAD" == main ]] && echo wrong || echo "$WORKFLOW" ;;
                        "$CANDIDATE^{tree}") [[ "$BAD" == tree ]] && echo wrong || echo "$TREE" ;;
                        refs/remotes/origin/registrar) [[ "$BAD" == candidate ]] && echo wrong || echo "$CANDIDATE" ;;
                        "$CANDIDATE:docs/audit-registry/registry.json") [[ "$BAD" == registry ]] && echo wrong || echo "$REGISTRY" ;;
                        "$CANDIDATE:ops/scripts/staging_lab_arq_worker.py") [[ "$BAD" == candidate_worker ]] && echo wrong || echo "$CANDIDATE_WORKER" ;;
                        "$WORKFLOW:ops/scripts/staging_lab_arq_worker.py") [[ "$BAD" == worker ]] && echo wrong || echo "$WORKER" ;;
                        "$WORKFLOW:ops/scripts/staging_miniapp_arq_check.py") [[ "$BAD" == helper ]] && echo wrong || echo "$HELPER" ;;
                        HEAD) [[ "$BAD" == head ]] && echo wrong || echo "$CANDIDATE" ;;
                        *) return 1 ;;
                    esac ;;
                *) return 1 ;;
            esac
        }
    """
    workflow = "b" * 40
    env = {
        "BAD": bad_field or "",
        "CANDIDATE": candidate,
        "WORKFLOW": workflow,
        "TREE": tree,
        "REGISTRY": REGISTRY_BLOB,
        "CANDIDATE_WORKER": "18ea5817a158cc43f544b78b17097bf04813b274",
        "WORKER": "18ea5817a158cc43f544b78b17097bf04813b274",
        "HELPER": HELPER,
        "GITHUB_REPOSITORY": "drsapaev/final",
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_RUN_ATTEMPT": "1",
        "GITHUB_ACTOR": "owner",
        "GITHUB_TRIGGERING_ACTOR": "owner",
        "GITHUB_REPOSITORY_OWNER": "owner",
        "GITHUB_SHA": workflow,
        "WORKFLOW_REF": "drsapaev/final/.github/workflows/staging-miniapp-native-live.yml@refs/heads/main",
    }
    overrides = {
        "repository": "GITHUB_REPOSITORY",
        "event": "GITHUB_EVENT_NAME",
        "ref": "GITHUB_REF",
        "attempt": "GITHUB_RUN_ATTEMPT",
        "actor": "GITHUB_ACTOR",
        "trigger": "GITHUB_TRIGGERING_ACTOR",
        "event_sha": "GITHUB_SHA",
        "workflow_ref": "WORKFLOW_REF",
    }
    if bad_field == "previous_worker":
        env["CANDIDATE_WORKER"] = "56c7180509e4d4398ecd7cb69bd10ff4a88a941c"
    if bad_field == "superseded_tree":
        env["TREE"] = "691951ad8a6c0e4c57766ef11a354afced01c726"
    if bad_field == "previous_tree":
        env["TREE"] = "5ba60203dcaa46c61987417c37641e8ed2ad5a49"
    if bad_field in overrides:
        env[overrides[bad_field]] = "wrong"
    sha = "0" * 40 if bad_field == "sha" else candidate
    workflow_arg = "invalid" if bad_field == "workflow" else workflow
    phase = "invalid" if bad_field == "phase" else "runtime"
    result = subprocess.run(
        [
            executable,
            "--noprofile",
            "--norc",
            "-s",
            "--",
            "source",
            sha,
            workflow_arg,
            phase,
        ],
        cwd=tmp_path,
        input=textwrap.dedent(stub) + "\n" + textwrap.dedent(fragment),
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
    assert f'"{LAB_RELEASE}",' in PROTECTED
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
        '            elif [[ "$RUN_REGISTRAR_CANDIDATE" == true ]]; then\n', 1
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


def _arq_gateway(tmp_path, flags, sha):
    marker = (
        'python3 - "$d" "$RUN_ARQ_ACCEPTANCE" "$RUN_MENU_ACCEPTANCE" '
        '"$RUN_LAB_ARQ_ACCEPTANCE" "$RUN_QUEUE_CLEAR" "$RUN_BOOKING_ACCEPTANCE" '
    )
    assert PROTECTED.count(marker) == 1
    block = (
        PROTECTED.split(marker)[1]
        .split("<<'PY'\n", 1)[1]
        .split("\n          PY\n", 1)[0]
    )
    (tmp_path / "asset-list").write_text(
        "/usr/share/nginx/html/assets/synthetic.js\n", encoding="utf-8"
    )
    args = [flags.get(key, "false") for key in ("menu", "lab", "clear", "booking")]
    env = {
        "RUN_LAB_RELEASE": flags.get("release", "false"),
        "RUN_REGISTRAR_ARQ": flags.get("registrar", "false"),
        "RUN_LAB_CANDIDATE": flags.get("candidate", "false"),
        "REVIEWED_SHA": sha,
    }
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            textwrap.dedent(block),
            str(tmp_path),
            "true",
            *args,
        ],
        env=env,
        cwd=tmp_path,
        check=True,
        timeout=10,
    )
    return (tmp_path / "ingress.conf").read_text(encoding="utf-8")


RELEASE_FLAGS = {"release": "true", "registrar": "true"}
CANDIDATE_FLAGS = {"lab": "true", "candidate": "true"}


@pytest.mark.parametrize(
    ("flags", "sha", "allowed"),
    [
        (RELEASE_FLAGS, LAB_RELEASE, True),
        (RELEASE_FLAGS, LAB_CANDIDATE, False),
        ({"registrar": "true"}, SHA, False),
        ({}, MAIN, False),
        ({"release": "true"}, LAB_RELEASE, False),
        (RELEASE_FLAGS | {"release": "TRUE"}, LAB_RELEASE, False),
        ({"lab": "true"}, LAB_CANDIDATE, False),
        (CANDIDATE_FLAGS, LAB_CANDIDATE, True),
        (CANDIDATE_FLAGS, SUPERSEDED_LAB_CANDIDATE, False),
        (CANDIDATE_FLAGS, PREVIOUS_LAB_CANDIDATE, False),
        (CANDIDATE_FLAGS, OLDER_LAB_CANDIDATE, False),
        (CANDIDATE_FLAGS, LAB_RELEASE, False),
        (CANDIDATE_FLAGS, "", False),
        ({"candidate": "true"}, LAB_CANDIDATE, False),
        (CANDIDATE_FLAGS | {"candidate": "TRUE"}, LAB_CANDIDATE, False),
        *[
            (RELEASE_FLAGS | {flag: "true"}, LAB_RELEASE, False)
            for flag in ("menu", "lab", "clear", "booking", "candidate")
        ],
        *[
            (CANDIDATE_FLAGS | {flag: "true"}, LAB_CANDIDATE, False)
            for flag in ("menu", "clear", "booking", "release", "registrar")
        ],
    ],
)
def test_lab_release_gateway_adds_only_session_list(tmp_path, flags, sha, allowed):
    config = _arq_gateway(tmp_path, flags, sha)
    routes = config.split(" $destination {", 1)[1].split("\n}", 1)[0]
    assert (
        "default denied;" in routes
        and "if ($destination = denied) { return 404; }" in config
    )
    prefix = "/api/v1/telegram/mini-app/"
    expected = {
        f'"POST:{prefix}{path}" api;'
        for path in (
            "auth/exchange",
            "patient/manifest",
            "cabinet/summary",
            "onboarding/requests",
        )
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


@pytest.mark.parametrize(
    ("flags", "enabled"),
    [
        (CANDIDATE_FLAGS, True),
        ({"lab": "true"}, True),
        (RELEASE_FLAGS, False),
        ({}, False),
        *[
            (CANDIDATE_FLAGS | {flag: "true"}, False)
            for flag in ("menu", "clear", "booking")
        ],
    ],
)
def test_lab_gateway_logs_only_the_onboarding_outcome(tmp_path, flags, enabled):
    config = _arq_gateway(tmp_path, flags, LAB_CANDIDATE)
    if not enabled:
        assert "lab-submit" not in config
        assert "$lab_submit" not in config
        return

    assert re.findall(r"access_log .*;", config) == [
        "access_log /dev/shm/lab-submit lab_outcome if=$lab_submit;"
    ]
    assert 'test "$(cat /dev/shm/lab-submit)" = csrf' in PROTECTED
    assert re.findall(r"log_format lab_outcome (.*);", config) == ["'$lab_result'"]
    submit = config.split('map "$request_method:$request_uri" $lab_submit {')[1]
    assert submit.split("}", 1)[0].split() == [
        "default",
        "0;",
        '"POST:/api/v1/telegram/mini-app/onboarding/requests"',
        "1;",
    ]
    assert '"403:403:rejected" csrf;' in config

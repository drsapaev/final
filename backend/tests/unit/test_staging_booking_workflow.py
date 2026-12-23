"""Keep native booking acceptance on the reviewed PR or the exact main build."""

from __future__ import annotations

import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

WORKFLOWS = Path(__file__).resolve().parents[3] / ".github" / "workflows"
WORKFLOW = (WORKFLOWS / "staging-miniapp-pr.yml").read_text(encoding="utf-8")
DISPATCH = (WORKFLOWS / "staging-miniapp-native-live.yml").read_text(encoding="utf-8")
PROTECTED = WORKFLOW.split("\n  native-protected-rehearsal:\n", 1)[1]
STEP_MARKER = "- name: Verify Mini App revision and reject out-of-scope requests\n"


def _workflow_bash() -> str:
    shell = "C:/Program Files/Git/bin/bash.exe" if sys.platform == "win32" else "bash"
    bash = shutil.which(shell)
    if not bash:
        pytest.skip("The protected workflow runs on Bash")
    return bash


def test_booking_dispatch_requires_the_reviewed_branch_and_sha():
    condition = DISPATCH.split("    if: >-", 1)[1].split("    permissions:", 1)[0]
    main = condition.split("((github.ref == 'refs/heads/main'", 1)[1]
    assert "inputs.acceptance != 'pr-4408-booking-request'" in main.split(") ||", 1)[0]
    assert (
        "github.ref == 'refs/heads/codex/telegram-miniapp-booking-request-20261213' "
        "&& inputs.acceptance == 'pr-4408-booking-request' && inputs.source-sha == github.sha"
    ) in " ".join(condition.split())


def test_main_booking_dispatch_is_owner_only_and_cannot_clear_the_queue():
    assert "          - main-booking-request\n" in DISPATCH
    condition = DISPATCH.split("    if: >-", 1)[1].split("    permissions:", 1)[0]
    assert (
        "(inputs.acceptance != 'main-booking-request' || "
        "(github.ref == 'refs/heads/main' && inputs.source-sha == github.sha && "
        "github.actor == github.repository_owner && "
        "github.triggering_actor == github.repository_owner && "
        "github.run_attempt == '1' && !inputs.clear-staging-menu-queue)) &&"
    ) in " ".join(condition.split())
    inputs = DISPATCH.split("    with:\n", 1)[1].split("    secrets:", 1)[0]
    assert (
        "native-booking: ${{ inputs.acceptance == 'pr-4408-booking-request' || "
        "inputs.acceptance == 'main-booking-request' }}"
    ) in inputs
    assert inputs.count("main-booking-request") == 1
    assert (
        "clear-staging-menu-queue: ${{ inputs.acceptance == 'pr-4271-patient-menu' "
        "&& inputs.clear-staging-menu-queue }}"
    ) in inputs


def test_main_booking_uses_only_the_protected_booking_job():
    preflight = WORKFLOW.split("  compose-preflight:", 1)[1].split("    runs-on:", 1)[0]
    assert "!inputs.native-booking &&" in preflight
    guard = PROTECTED.split("    runs-on:", 1)[0].split(
        "(!inputs.native-booking ||", 1
    )[1]
    assert "inputs.source-sha == github.sha" in guard
    assert "!inputs.native-queue-clear && !inputs.clear-staging-menu-queue" in guard
    assert (
        "(github.ref == 'refs/heads/main' && "
        "github.workflow_ref == 'drsapaev/final/.github/workflows/staging-miniapp-native-live.yml@refs/heads/main' && "
        "github.workflow_sha == github.sha && github.run_attempt == '1' && "
        "github.actor == github.repository_owner && github.triggering_actor == github.repository_owner)"
    ) in " ".join(guard.split())
    before_start, start = PROTECTED.split("- name: Start protected synthetic stack", 1)
    assert "Recheck main after the booking build" in before_start
    assert "env.CURRENT_MAIN_SHA == github.sha" in start.split("shell: bash", 1)[0]
    token = start.split("BOOKING_BACKEND_TOKEN:", 1)[1].split(
        "STAGING_TELEGRAM_CHAT_ID:", 1
    )[0]
    assert "inputs.native-booking && inputs.source-sha == github.sha" in token
    assert (
        "env.RUN_MAIN_BOOKING == 'true' && env.CURRENT_MAIN_SHA == github.sha" in token
    )
    assert "secrets.STAGING_TELEGRAM_BOT_TOKEN || ''" in token


@pytest.mark.parametrize(
    "mismatch",
    [
        None,
        "source",
        "workflow",
        "ref",
        "dispatch",
        "checkout",
        "build",
        "launch",
        "teardown",
    ],
)
def test_main_booking_ref_checks_fail_closed(tmp_path, mismatch):
    bash = _workflow_bash()
    checkout = PROTECTED.split('elif [[ "$RUN_MAIN_BOOKING" == true ]]; then\n', 1)[1]
    checkout = checkout.split("          elif ", 1)[0]
    before_launch = PROTECTED.split(
        '\n            if [[ "$RUN_MAIN_BOOKING" == true ]]; then\n', 1
    )[1]
    before_launch = before_launch.split("            fi\n", 1)[0]
    assert PROTECTED.index(before_launch) < PROTECTED.index(
        'launch_message_id="$(printf'
    )

    def recheck(name):
        step = PROTECTED.split("- name: " + name, 1)[1].split("\n      - name:", 1)[0]
        assert "if: env.RUN_MAIN_BOOKING == 'true'" in step
        return textwrap.dedent(step.split("run: |\n", 1)[1])

    # Execute the runner's actual shell guards with a local Git stub and no secrets.
    stub = r"""
set -euo pipefail
source=source origin=offline GITHUB_ENV=envfile GITHUB_STEP_SUMMARY=summary
sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
WORKFLOW_SHA=$sha GITHUB_SHA=$sha REVIEWED_SHA=$sha
WORKFLOW_REF=drsapaev/final/.github/workflows/staging-miniapp-native-live.yml@refs/heads/main
mismatch=$1
case "$mismatch" in
    source) sha=HEAD ;;
    workflow) WORKFLOW_SHA=wrong ;;
    ref) WORKFLOW_REF=wrong ;;
    dispatch) GITHUB_SHA=wrong ;;
esac
git() {
    local tip=$REVIEWED_SHA
    if [[ "$mismatch" == "$phase" ]]; then tip=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; fi
    case "$*" in
        "-C source fetch "*refs/heads/main:refs/remotes/origin/main) return 0 ;;
        "-C source rev-parse refs/remotes/origin/main") echo "$tip" ;;
        "ls-remote --exit-code https://github.com/drsapaev/final.git refs/heads/main")
            printf '%s\trefs/heads/main\n' "$tip" ;;
        *) return 1 ;;
    esac
}
"""
    script = "\n".join(
        [
            stub,
            "phase=checkout",
            textwrap.dedent(checkout),
            'IFS="=" read -r key CURRENT_MAIN_SHA < "$GITHUB_ENV"',
            'test "$key" = CURRENT_MAIN_SHA',
            "phase=build",
            recheck("Recheck main after the booking build"),
            "phase=launch",
            textwrap.dedent(before_launch),
            "phase=teardown",
            recheck("Recheck main after booking teardown"),
        ]
    )
    result = subprocess.run(
        [bash, "--noprofile", "--norc", "-s", "--", str(mismatch)],
        cwd=tmp_path,
        input=script.encode(),
        capture_output=True,
        timeout=15,
    )
    assert (result.returncode == 0) == (mismatch is None), result.stderr
    assert (tmp_path / "summary").exists() == (mismatch is None)


def test_booking_rechecks_approval_and_refs_after_protected_teardown():
    recheck = "- name: Recheck PR 4408 head, approval and main after booking acceptance"
    assert WORKFLOW.count(recheck) == 1
    teardown = PROTECTED.index("- name: Remove exactly this isolated stack")
    assert PROTECTED.index(recheck) > teardown
    assert PROTECTED.index("- name: Recheck main after booking teardown") > teardown
    step = PROTECTED.split(recheck, 1)[1].split("\n      - name:", 1)[0]
    assert (
        "if: inputs.native-booking && github.ref != 'refs/heads/main' && success()"
        in step
    )
    assert 'test -n "${CURRENT_MAIN_SHA:-}"' in step
    assert 'head["sha"] == reviewed_sha' in step
    assert 'base["sha"] == main_sha' in step
    assert 'latest.get("state") != "APPROVED"' in step


def _booking_gateway_step() -> str:
    start = WORKFLOW.rfind(STEP_MARKER)
    assert start >= 0
    return WORKFLOW[start:].split("\n      - name:", 1)[0]


def _booking_check_script() -> str:
    marker = "booking_check=$(cat <<'PY'\n"
    start = WORKFLOW.index(marker) + len(marker)
    end = WORKFLOW.index("\n          PY\n", start)
    return textwrap.dedent(WORKFLOW[start:end])


def _route_generator() -> str:
    step = _booking_gateway_step()
    command = (
        'python3 - "$d" "$RUN_ARQ_ACCEPTANCE" "$RUN_MENU_ACCEPTANCE" '
        '"$RUN_LAB_ARQ_ACCEPTANCE" "$RUN_QUEUE_CLEAR" '
        "\"$RUN_BOOKING_ACCEPTANCE\" <<'PY'\n"
    )
    body = step.split(command, 1)[1].split("\n          PY\n", 1)[0]
    return textwrap.dedent(body)


def _build_gateway_config(tmp_path: Path, *, booking: bool) -> str:
    (tmp_path / "asset-list").write_text(
        "/usr/share/nginx/html/assets/index-test123.js\n", encoding="utf-8"
    )
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            _route_generator(),
            str(tmp_path),
            "false",
            "false",
            "false",
            "false",
            "true" if booking else "false",
        ],
        capture_output=True,
        check=False,
        text=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    return (tmp_path / "ingress.conf").read_text(encoding="utf-8")


def test_booking_acceptance_exposes_only_synthetic_booking_routes(tmp_path):
    config = _build_gateway_config(tmp_path, booking=True)

    assert '"GET:/telegram/mini-app/patient?section=appointments" static;' in config
    assert '"GET:/api/v1/public-site/booking-options?locale=ru" api;' in config
    assert '"GET:/api/v1/public-site/booking-options?locale=uz-Latn" api;' in config
    assert '"GET:/api/v1/public-site/booking-options?locale=uz-Cyrl" api;' in config
    assert '"GET:/api/v1/public-site/booking-options?locale=en" api;' in config
    assert '"GET:/api/v1/public-site/booking-options?locale=kk" api;' in config
    assert (
        r'"~^GET:/api/v1/public-site/availability\?service_slug='
        r"synthetic-booking-service-[a-f0-9]{10}&doctor_slug="
        r"synthetic-booking-doctor-[a-f0-9]{10}&date="
        r'[0-9]{4}-[0-9]{2}-[0-9]{2}$" api;'
    ) in config
    assert '"POST:/api/v1/telegram/mini-app/booking-requests" api;' in config
    assert '"POST:/api/v1/telegram/mini-app/booking-requests/list" api;' in config
    assert "POST:/api/v1/telegram/mini-app/cabinet/summary" not in config
    assert 'map "$request_method:$uri" $booking_attempt' in config
    assert '"POST:/api/v1/telegram/mini-app/booking-requests" post_exact;' in config
    assert (
        '"OPTIONS:/api/v1/telegram/mini-app/booking-requests" options_exact;' in config
    )
    assert '"GET:/api/v1/telegram/mini-app/booking-requests" get_exact;' in config
    assert (
        '"POST:/api/v1/telegram/mini-app/booking-requests/" post_trailing_slash;'
        in config
    )
    assert (
        '"OPTIONS:/api/v1/telegram/mini-app/booking-requests/" options_trailing_slash;'
        in config
    )
    assert (
        '"POST:/telegram/mini-app/booking-requests" post_missing_api_prefix;' in config
    )
    assert (
        '"POST:/api/v1/api/v1/telegram/mini-app/booking-requests" post_duplicate_api_prefix;'
        in config
    )
    assert "map $status $booking_result" in config
    assert "log_format booking_outcome '$booking_attempt:$booking_result';" in config
    assert (
        "access_log /dev/shm/booking-submit-status booking_outcome if=$booking_attempt;"
    ) in config
    assert "$remote_addr" not in config
    assert "$http_user_agent" not in config
    assert "$request_body" not in config
    assert "POST:/api/v1/telegram/webhook" not in config
    assert '"GET:/api/v1/auth/me"' not in config
    assert '"GET:/api/v1/public-site/booking-options?locale=fr"' not in config

    step = _booking_gateway_step()
    assert 'elif [[ "$RUN_BOOKING_ACCEPTANCE" == true ]]; then' in step
    assert (
        "expected_services=$'backend\\nfrontend\\ngateway\\npostgres\\nredis\\ntelegram-relay'"
        in step
    )


def test_non_booking_preflight_does_not_expose_booking_routes(tmp_path):
    config = _build_gateway_config(tmp_path, booking=False)

    assert "section=appointments" not in config
    assert "booking-options" not in config
    assert "public-site/availability" not in config
    assert "booking-requests" not in config
    assert "booking_attempt" not in config
    assert "booking_outcome" not in config


def test_booking_diagnostic_script_emits_only_allowlisted_reason_codes():
    script = _booking_check_script()
    compile(script, "<booking-check>", "exec")

    assert "PatientAccessAuditLog.extra_data" in script
    assert 'PatientAccessAuditLog.outcome == "denied"' in script
    assert "SAFE_BOOKING_DENIAL_CODES" in script
    assert "print(diagnostic)" in script
    assert 'diagnostic = "no_denial_audit"' in script
    assert "resource_id" not in script
    assert '("create", "self", None, link.id) not in audit' in script
    assert '("confirm", "staff", events[1].actor_user_id, None) not in audit' in script


def test_booking_switches_from_sealed_bootstrap_before_opening_tunnel():
    step = WORKFLOW.split("- name: Expose only the verified Mini App gateway", 1)[1]
    step = step.split("\n      - name:", 1)[0]
    before, after = step.split('"$d/cloudflared" tunnel', 1)
    bootstrap = before.split("# Staff TOTP enrollment belongs to bootstrap.", 1)[1]
    assert 'if [[ "$RUN_BOOKING_ACCEPTANCE" == true ]]' in bootstrap
    assert 'if [[ "$RUN_BOOKING_ACCEPTANCE" != true ]]' in after
    ordered = (
        "login_synthetic_staff",
        "stop gateway backend",
        'archive "$REVIEWED_SHA"',
        "run --rm -T --no-deps --pull never -e TELEGRAM_BOT_TOKEN=",
        "python -B /review/scripts/provision_staging_booking_role.py",
        'cat > "$d/booking.yml"',
        "unset booking_password",
        'TELEGRAM_BOT_TOKEN="$booking_backend_token"',
        "unset booking_backend_token",
        'python -c "$booking_preflight"',
        "gateway >/dev/null",
        "/auth/exchange",
    )
    cursor = 0
    for marker in ordered:
        cursor = bootstrap.index(marker, cursor) + len(marker)
    overlay = textwrap.dedent(
        bootstrap.split("<<YAML\n", 1)[1].split("\n          YAML", 1)[0]
    )
    assert (
        "miniapp_booking:$booking_password@postgres:5432/miniapp_synthetic" in overlay
    )
    assert 'ADMIN_PASSWORD: ""' in overlay
    assert 'RUN_ALEMBIC_ON_START: "0"' in overlay and 'ENSURE_ADMIN: "0"' in overlay
    assert "TRUSTED_DB_RUNTIME_ROLE: miniapp_booking" in overlay
    assert "TRUSTED_DB_SCHEMA_OWNER: pg_database_owner" in overlay
    assert "TRUSTED_AUTH_TABLE_OWNER: miniapp_synthetic" in overlay
    assert "TRUSTED_AUTH_USERS_OWNER: miniapp_synthetic" in overlay
    assert "POSTGRES_PASSWORD" not in overlay and "TELEGRAM_BOT_TOKEN" not in overlay
    probe = bootstrap.split("booking_preflight=$(cat <<'PY'\n", 1)[1].split(
        "\n          PY", 1
    )[0]
    compile(textwrap.dedent(probe), "<booking-preflight>", "exec")
    assert "lock_patient_subject(db, patient, for_booking=True)" in probe
    assert "db.rollback()" in probe
    assert (
        "exit 1"
        in bootstrap.split('python -c "$booking_preflight"', 1)[1].split("fi\n", 1)[0]
    )


@pytest.mark.parametrize(
    ("failure", "expected_exit", "expected_reads"),
    [("reset_once", 0, 2), ("reset_always", 1, 15), ("wrong_page", 1, 1)],
)
def test_booking_restart_retries_only_page_reads(
    tmp_path, failure, expected_exit, expected_reads
):
    bash = _workflow_bash()
    start = WORKFLOW.index("            booking_gateway_ready=false")
    end = WORKFLOW.index("            csrf_status=", start)
    probe = textwrap.dedent(WORKFLOW[start:end])
    assert "--data" not in probe and "auth/exchange" not in probe
    assert "section=appointments" in probe
    (tmp_path / "page").write_text("reviewed")
    script = """
set -euo pipefail
d=.
patient=/telegram/mini-app/patient
host=miniapp-staging.finalclinic.fyi
mode=$1
sleep() { :; }
curl() {
  echo read >&2
  if [[ $mode == reset_always || ($mode == reset_once && $attempt == 1) ]]; then
    printf 000
    return 56
  fi
  if [[ $mode == wrong_page ]]; then
    printf wrong > "$d/booking-page"
  else
    cp "$d/page" "$d/booking-page"
  fi
  printf 200
}
"""
    run = subprocess.run(
        [bash, "--noprofile", "--norc", "-s", "--", failure],
        cwd=tmp_path,
        input=(script + probe).encode(),
        capture_output=True,
        timeout=20,
    )
    assert run.returncode == expected_exit, run.stderr
    assert run.stderr.splitlines().count(b"read") == expected_reads


def test_protected_image_pull_uses_isolated_anonymous_docker_config():
    start = WORKFLOW.rfind(
        "- name: Prepare exact isolated backend, frontend and ingress\n"
    )
    assert start >= 0
    step = WORKFLOW[start:].split("\n      - name:", 1)[0]

    assert 'docker_config="$d/docker-config"' in step
    assert "printf '%s\\n' '{\"auths\":{}}' > \"$docker_config/config.json\"" in step
    assert 'export DOCKER_CONFIG="$docker_config"' in step
    assert '"$d/compose" pull postgres redis' in step
    assert '"$d/compose" build backend frontend' in step
    assert step.index('export DOCKER_CONFIG="$docker_config"') < step.index(
        '"$d/compose" pull postgres redis'
    )
    assert "docker login" not in step.lower()
    assert "STAGING_TELEGRAM_BOT_TOKEN" not in step

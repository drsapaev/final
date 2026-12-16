"""Keep the PR 4408 native booking ingress scoped to its synthetic flow."""

from __future__ import annotations

import subprocess
import sys
import textwrap
from pathlib import Path

WORKFLOW = (
    Path(__file__).resolve().parents[3]
    / ".github"
    / "workflows"
    / "staging-miniapp-pr.yml"
).read_text(encoding="utf-8")
STEP_MARKER = "- name: Verify Mini App revision and reject out-of-scope requests\n"


def _booking_gateway_step() -> str:
    start = WORKFLOW.rfind(STEP_MARKER)
    assert start >= 0
    return WORKFLOW[start:].split("\n      - name:", 1)[0]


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
        r"~^GET:/api/v1/public-site/availability\?service_slug="
        r"synthetic-booking-service-[a-f0-9]{10}&doctor_slug="
        r"synthetic-booking-doctor-[a-f0-9]{10}&date="
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}$ api;"
    ) in config
    assert '"POST:/api/v1/telegram/mini-app/booking-requests" api;' in config
    assert '"POST:/api/v1/telegram/mini-app/booking-requests/list" api;' in config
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

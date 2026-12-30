from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[3]
GATE_PATH = REPO_ROOT / "ai" / "langgraph" / "scripts" / "agent_gate.py"


def run_gate(task: str, *args: str) -> dict[str, object]:
    completed = subprocess.run(
        [
            sys.executable,
            str(GATE_PATH),
            task,
            "--repo-root",
            str(REPO_ROOT),
            *args,
        ],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return json.loads(completed.stdout)


def load_gate_module():
    spec = importlib.util.spec_from_file_location("agent_gate", GATE_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_self_gate_mentions_of_strict_domains_do_not_trigger_migration() -> None:
    payload = run_gate(
        "Update agent gate while preserving strict DB/Alembic and deployment behavior",
        "--known-root-cause",
        "ai/langgraph/scripts/agent_gate.py",
    )

    assert payload["mode"] == "execute"
    assert payload["handoff_required"] is False
    assert payload["first_touch_files"] == ["ai/langgraph/scripts/agent_gate.py"]
    assert "execution_prompt" not in payload


def test_real_missing_table_task_remains_strict_migration() -> None:
    payload = run_gate(
        "TelegramStaffLinkToken model exists but table missing; add an Alembic migration",
        "--known-root-cause",
        "backend/app/models/telegram_config.py",
    )

    assert payload["mode"] == "migration"
    assert payload["handoff_required"] is True
    assert payload["first_touch_files"][0].startswith("backend/alembic/versions/")
    assert "execution_prompt" in payload


def run_gate_expect_stop(task: str, *args: str) -> dict[str, object]:
    completed = subprocess.run(
        [sys.executable, str(GATE_PATH), task, "--repo-root", str(REPO_ROOT), *args],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert completed.returncode == 2
    payload = json.loads(completed.stdout)
    assert payload["result"] == "stop"
    return payload


def test_alembic_env_context_configuration_keeps_strict_exact_scope() -> None:
    env = "backend/alembic/env.py"
    unit_test = "backend/tests/unit/test_alembic_env_context.py"
    payload = run_gate(
        f"Fix Alembic context configuration wiring in {env}; add a focused unit test",
        "--known-root-cause", env,
        "--scope", env,
        "--scope", unit_test,
    )
    assert payload["result"] == "gate_ok"
    assert payload["mode"] == "execute"
    assert payload["first_touch_files"] == [env, unit_test]
    assert payload["handoff_required"] is True
    assert payload["gate_misroute"] is False
    assert payload["override_used"] is False
    assert "execution_prompt" in payload
    assert any("alembic heads" in target for target in payload["validation_targets"])
    assert any("alembic history" in target for target in payload["validation_targets"])
    assert any("disposable/test Postgres" in target for target in payload["validation_targets"])
    assert all("backend/alembic/versions/" not in path for path in payload["first_touch_files"])
    assert any("backend/alembic/versions/" in path for path in payload["read_only_reference_files"])
    assert "multi-head ambiguity in Alembic revision chain" in payload["stop_conditions"]


def test_alembic_env_scope_cannot_add_a_revision_or_unrelated_file() -> None:
    env = "backend/alembic/env.py"
    task = f"Fix Alembic context configuration wiring in {env}"
    for other in (
        "backend/alembic/versions/9999_new_revision.py",
        "backend/app/models/telegram_config.py",
    ):
        run_gate_expect_stop(task, "--known-root-cause", env, "--scope", env, "--scope", other)


def test_alembic_env_does_not_replace_real_or_ambiguous_migration_routing() -> None:
    env = "backend/alembic/env.py"
    for task in (
        f"Fix Alembic context configuration in {env} and add a migration",
        f"Fix Alembic revision in {env}",
        f"Fix Alembic context configuration in {env} and update backend/alembic/versions/9999_unknown.py",
        f"Fix Alembic context configuration in {env} and backend/app/unknown_owner.py",
        f"Fix Alembic context configuration in {env}; добавь миграцию",
    ):
        run_gate_expect_stop(task, "--known-root-cause", env, "--scope", env)
    run_gate_expect_stop(
        f"Inspect context config in {env}", "--known-root-cause", env,
    )


def test_unscoped_env_reference_cannot_become_an_ordinary_first_touch() -> None:
    env = "backend/alembic/env.py"
    owner = "ai/langgraph/scripts/agent_gate.py"
    run_gate_expect_stop(f"Inspect context config in {env}")
    run_gate_expect_stop(
        f"Update agent gate while reviewing {env}", "--known-root-cause", owner,
    )
    payload = run_gate(
        f"Update agent gate with {env} as a read-only reference",
        "--known-root-cause", owner, "--scope", owner,
    )
    assert payload["first_touch_files"] == [owner]
    assert env in payload["read_only_reference_files"]


def test_revision_path_still_routes_to_migration_even_without_intent_words() -> None:
    gate = load_gate_module()
    revision = gate.latest_numeric_migration(gate.git_files(REPO_ROOT))
    assert revision
    payload = run_gate(f"Review {revision}", "--known-root-cause", revision)
    assert payload["mode"] == "migration"
    assert payload["handoff_required"] is True
    assert payload["first_touch_files"][0].startswith("backend/alembic/versions/")
    run_gate_expect_stop(
        f"Update agent gate and {revision}",
        "--known-root-cause", "ai/langgraph/scripts/agent_gate.py",
        "--scope", "ai/langgraph/scripts/agent_gate.py", "--scope", revision,
    )


def test_backend_api_route_mention_does_not_select_frontend_route_registry() -> None:
    endpoint = "backend/app/api/v1/endpoints/payment_webhooks.py"
    regression_test = "backend/tests/integration/test_payment_webhook_body_limits.py"
    payload = run_gate(
        "Keep the unfinished Click receipt helper outside the live /click route "
        "until the phase reducer and settlement reconciliation are complete.",
        "--known-root-cause",
        endpoint,
        "--scope",
        endpoint,
        "--scope",
        regression_test,
    )

    assert payload["result"] == "gate_ok"
    assert payload["gate_misroute"] is False
    assert payload["override_used"] is False
    assert payload["first_touch_files"] == [endpoint, regression_test]


def test_frontend_route_registry_task_keeps_frontend_owner() -> None:
    registry = "frontend/src/routing/routeRegistry.ts"
    selectors = "frontend/src/routing/routeSelectors.ts"
    payload = run_gate(
        "Fix frontend route aliases and canonical route registry selection.",
        "--known-root-cause",
        registry,
        "--scope",
        registry,
        "--scope",
        selectors,
    )

    assert payload["result"] == "gate_ok"
    assert payload["gate_misroute"] is False
    assert payload["override_used"] is False
    assert payload["first_touch_files"] == [registry, selectors]


def test_narrow_known_root_cause_uses_compact_same_agent_contract() -> None:
    payload = run_gate(
        "Refine deterministic gate output",
        "--known-root-cause",
        "ai/langgraph/scripts/agent_gate.py",
    )

    assert payload["canonical_anchors"] == [
        "AGENTS.md",
        "docs/devbrain/PROJECT_MEMORY.md",
        "docs/devbrain/DEVBRAIN_STATUS.md",
    ]
    assert payload["handoff_required"] is False
    assert "execution_prompt" not in payload


def test_strict_queue_task_still_requires_handoff() -> None:
    payload = run_gate(
        "Fix queue fairness in queue_time ordering",
        "--known-root-cause",
        "backend/app/services/queue_service.py",
    )

    assert payload["mode"] == "execute"
    assert payload["handoff_required"] is True
    assert "execution_prompt" in payload


def test_text_renderer_omits_prompt_when_handoff_is_not_required() -> None:
    gate = load_gate_module()
    payload = gate.gate_payload(
        task="narrow task",
        model="gpt-5.5",
        mode="execute",
        first_touch=["ai/langgraph/scripts/agent_gate.py"],
        references=["AGENTS.md"],
        read_only_references=["backend/app/models/online_queue.py"],
        validations=["py_compile"],
        stops=["scope expands"],
        reasons=["known root"],
        known_root_cause="ai/langgraph/scripts/agent_gate.py",
        gate_misroute=False,
        override_used=False,
        handoff_required=False,
        include_execution_prompt=False,
    )

    rendered = gate.render_text(payload)
    assert "Handoff required: no" in rendered
    assert "Read-only reference files:" in rendered
    assert "backend/app/models/online_queue.py" in rendered
    assert "Ready-to-send execution prompt" not in rendered


def test_stop_result_is_machine_readable() -> None:
    completed = subprocess.run(
        [
            sys.executable,
            str(GATE_PATH),
            "narrow unknown task",
            "--repo-root",
            str(REPO_ROOT),
        ],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )

    assert completed.returncode == 2
    assert json.loads(completed.stdout) == {
        "result": "stop",
        "reason": (
            "no first-touch files could be resolved; add an explicit path or rerun "
            "with --known-root-cause"
        ),
    }


def test_explicit_json_path_keeps_its_full_extension() -> None:
    gate = load_gate_module()
    paths = gate.explicit_paths(
        "Inspect frontend/tsconfig.json.",
        REPO_ROOT,
        gate.git_files(REPO_ROOT),
    )

    assert paths == ["frontend/tsconfig.json"]


def test_explicit_dockerfile_staging_path_routes_known_root_without_override() -> None:
    dockerfile = "frontend/Dockerfile.staging"
    task = f"Fix {dockerfile} validation for the Docker image build."
    gate = load_gate_module()

    assert gate.explicit_paths(
        task,
        REPO_ROOT,
        gate.git_files(REPO_ROOT),
    ) == [dockerfile]

    payload = run_gate(
        task,
        "--known-root-cause",
        dockerfile,
        "--scope",
        dockerfile,
    )

    assert payload["result"] == "gate_ok"
    assert payload["gate_misroute"] is False
    assert payload["override_used"] is False
    assert payload["first_touch_files"] == [dockerfile]


def test_explicit_dockerfile_path_keeps_path_safety(tmp_path: Path) -> None:
    gate = load_gate_module()
    dockerfile = "frontend/Dockerfile.staging"
    (tmp_path / "frontend").mkdir()
    (tmp_path / dockerfile).touch()

    found = gate.explicit_paths(f"Inspect {dockerfile}.", tmp_path, set())
    assert found == [dockerfile]
    assert gate.explicit_paths(f"Inspect ../{dockerfile}.", tmp_path, set()) == []
    assert gate.explicit_paths(f"Inspect /{dockerfile}.", tmp_path, set()) == []


def test_explicit_css_root_preserves_exact_reviewed_scope() -> None:
    stylesheet = "frontend/src/pages/Setup.css"
    component = "frontend/src/pages/Setup.tsx"
    paths = [component, stylesheet]
    payload = run_gate(
        f"Update {stylesheet} with {component}. Reference frontend/tsconfig.json.",
        "--handoff",
        "--known-root-cause",
        stylesheet,
        "--scope",
        component,
        "--scope",
        stylesheet,
    )

    assert payload["known_root_cause"] == stylesheet
    assert payload["result"] == "gate_ok"
    assert payload["override_used"] is False
    assert payload["gate_misroute"] is False
    assert payload["first_touch_files"] == paths
    assert f"Edit only: {', '.join(paths)}\n" in payload["execution_prompt"]


def test_css_root_without_relative_path_still_requires_override() -> None:
    stylesheet = "frontend/src/pages/Setup.css"
    component = "frontend/src/pages/Setup.tsx"
    for task in (
        f"Update {component}",
        f"Update {component}. Reference /{stylesheet}.",
        f'Update {component}. Reference "C:/old {stylesheet}".',
        f"Update {component}. Reference '/tmp/old {stylesheet}'.",
    ):
        payload = run_gate(
            task,
            "--known-root-cause",
            stylesheet,
            "--scope",
            component,
            "--scope",
            stylesheet,
        )

        assert payload["result"] == "narrow_override", task
        assert payload["override_used"] is True
        assert payload["gate_misroute"] is True
        assert payload["first_touch_files"] == [component, stylesheet]


def test_explicit_css_path_keeps_extension_and_checks_path_safety(tmp_path: Path) -> None:
    gate = load_gate_module()
    stylesheet = "styles/theme.module.css"
    (tmp_path / "styles").mkdir()
    (tmp_path / stylesheet).touch()

    for path in (r"styles\theme.module.css", f"./{stylesheet}"):
        assert gate.explicit_paths(f"Inspect {path}.", tmp_path, set()) == [stylesheet]
    for path in (
        f"../{stylesheet}",
        f"{stylesheet}.map",
        "styles/missing.css",
        f"/{stylesheet}",
        r"\styles\theme.module.css",
        r"C:\styles\theme.module.css",
        f"C:{stylesheet}",
        r"\\server\share\styles\theme.module.css",
    ):
        assert gate.explicit_paths(f"Inspect {path}", tmp_path, set()) == [], path


def test_quoted_absolute_path_does_not_supply_a_relative_css_suffix(tmp_path: Path) -> None:
    gate = load_gate_module()
    stylesheet = "styles/theme.module.css"
    (tmp_path / "styles").mkdir()
    (tmp_path / stylesheet).touch()

    examples = (
        f'"C:/old {stylesheet}"',
        r"'\\server\old styles\theme.module.css'",
        f'`/tmp/архив old {stylesheet}`',
        f'"C:old {stylesheet}"',
    )
    for path in examples:
        assert gate.explicit_paths(f"Inspect {path}.", tmp_path, set()) == [], path
        assert gate.explicit_paths(
            f"Inspect {path} and '{stylesheet}'.", tmp_path, set()
        ) == [stylesheet], path


def test_missing_explicit_path_is_not_assumed_to_be_a_new_file() -> None:
    completed = subprocess.run(
        [
            sys.executable,
            str(GATE_PATH),
            "Inspect frontend/tsconfig.js",
            "--repo-root",
            str(REPO_ROOT),
        ],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )

    assert completed.returncode == 2
    assert json.loads(completed.stdout)["result"] == "stop"


def test_explicit_workflow_and_json_paths_keep_exact_files_and_validators() -> None:
    payload = run_gate(
        "Inspect frontend/tsconfig.json and "
        ".github/workflows/pr-review-quality-gate.yml"
    )

    assert payload["first_touch_files"] == [
        "frontend/tsconfig.json",
        ".github/workflows/pr-review-quality-gate.yml",
    ]
    targets = payload["validation_targets"]
    assert any("actionlint" in target for target in targets)
    assert not any("docker compose" in target for target in targets)


def test_new_explicit_path_requires_non_negated_creation_intent() -> None:
    gate = load_gate_module()
    tracked = gate.git_files(REPO_ROOT)

    assert gate.explicit_paths(
        "Create scripts/tests/new_helper_probe.py", REPO_ROOT, tracked
    ) == ["scripts/tests/new_helper_probe.py"]
    assert gate.explicit_paths(
        "Do not create scripts/tests/new_helper_probe.py", REPO_ROOT, tracked
    ) == []


def test_known_root_preserves_explicit_companion_paths() -> None:
    payload = run_gate(
        "Update agent gate with scripts/devbrain_acceptance.ps1",
        "--known-root-cause",
        "ai/langgraph/scripts/agent_gate.py",
    )

    assert payload["first_touch_files"] == [
        "ai/langgraph/scripts/agent_gate.py",
        "scripts/devbrain_acceptance.ps1",
    ]


def test_exact_reviewed_scope_is_preserved_and_requires_known_root() -> None:
    paths = [
        "ai/langgraph/scripts/agent_gate.py",
        "ai/langgraph/tests/test_agent_gate.py",
        "scripts/devbrain_acceptance.ps1",
        ".github/workflows/pr-review-quality-gate.yml",
        "frontend/tsconfig.json",
    ]
    args = ["--known-root-cause", paths[0]]
    for path in paths:
        args.extend(["--scope", path])

    payload = run_gate(
        "Update agent gate with frontend/tsconfig.json and "
        ".github/workflows/pr-review-quality-gate.yml",
        *args,
    )

    assert payload["first_touch_files"] == paths
    assert payload["handoff_required"] is False

    missing_root = subprocess.run(
        [
            sys.executable,
            str(GATE_PATH),
            "Update agent gate",
            "--repo-root",
            str(REPO_ROOT),
            "--scope",
            paths[0],
        ],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert missing_root.returncode == 2
    assert json.loads(missing_root.stdout)["result"] == "stop"

    rejected = subprocess.run(
        [
            sys.executable,
            str(GATE_PATH),
            "Update agent gate",
            "--repo-root",
            str(REPO_ROOT),
            "--known-root-cause",
            paths[0],
            "--scope",
            "ai/langgraph/scripts/agent_gate.py",
            "--scope",
            "../outside.css",
        ],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert rejected.returncode == 2
    assert json.loads(rejected.stdout)["result"] == "stop"


def test_workflow_yaml_and_compose_files_get_distinct_validation_targets() -> None:
    gate = load_gate_module()
    workflow_targets = gate.validation_targets(
        REPO_ROOT, [".github/workflows/pr-review-quality-gate.yml"]
    )
    compose_targets = gate.validation_targets(REPO_ROOT, ["ops/docker-compose.yml"])

    assert any("actionlint" in target for target in workflow_targets)
    assert not any("docker compose" in target for target in workflow_targets)
    assert any(
        "docker compose -f ops/docker-compose.yml config" in target
        for target in compose_targets
    )


def test_python_validation_target_uses_supported_launcher_argument_array() -> None:
    gate = load_gate_module()
    targets = gate.validation_targets(REPO_ROOT, ["ai/langgraph/scripts/agent_gate.py"])

    assert "-PythonArgs @('-m', 'py_compile', 'ai/langgraph/scripts/agent_gate.py')" in targets[0]

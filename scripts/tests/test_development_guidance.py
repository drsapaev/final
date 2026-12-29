"""Development guidance contracts. Only repository files and synthetic PRs."""
from dataclasses import replace
from pathlib import Path
import json
import re
import unittest

from scripts.recommend_pr_lifecycle import PullRequestContext, recommend

ROOT = Path(__file__).resolve().parents[2]
SAMPLES = ROOT / "docs/runbooks/pr-review-samples"


def example(name="docs-only-pr"):
    return PullRequestContext(
        number=1, title="Update guide", body=(SAMPLES / f"{name}.md").read_text(encoding="utf-8"),
        base_ref="main", head_ref="docs/example", html_url="", is_draft=False,
        mergeable="clean", author_login="fixture", files=("docs/guide.md",),
    )


class Recommendations(unittest.TestCase):
    def test_docs_sample_does_not_claim_template_domains(self):
        ctx = example()
        result = recommend(ctx)
        self.assertTrue(result.gate_passed)
        self.assertEqual(result.risk_labels, ("risk:docs-only",))
        self.assertEqual(result.domain_labels, ())
        self.assertEqual(recommend(replace(ctx, title="Update Windows news")).domain_labels, ())

    def test_runtime_sample_keeps_real_impact(self):
        ctx = replace(example("runtime-contract-pr"), files=("backend/app/api/v1/registrar.py",))
        result = recommend(ctx)
        self.assertTrue(result.gate_passed)
        self.assertEqual(set(result.domain_labels), {"domain:contract", "domain:rbac", "domain:registrar"})
        self.assertIn("needs-review", result.decisions)

    def test_files_and_positive_text_still_count(self):
        ctx = example()
        for path, label in [("docs/rbac.md", "rbac"), ("backend/app/ws/queue_ws.py", "realtime"),
                            ("frontend/src/NotificationPanel.tsx", "notifications")]:
            with self.subTest(path=path):
                self.assertIn("domain:" + label, recommend(replace(ctx, files=(path,))).domain_labels)
        self.assertIn("domain:queue", recommend(replace(ctx, title="Document queue ordering")).domain_labels)

    def test_websocket_and_auth_components_keep_impact(self):
        ctx = replace(example(), files=("frontend/src/WebSocketClient.ts", "frontend/src/auth/AuthPanel.tsx"))
        self.assertEqual(set(recommend(ctx).domain_labels), {"domain:contract", "domain:realtime", "domain:rbac"})

    def test_migration_is_runtime_even_with_a_docs_body(self):
        result = recommend(replace(example(), files=("backend/alembic/versions/0001_example.py",)))
        self.assertIn("risk:runtime", result.risk_labels)
        self.assertIn("needs-review", result.decisions)

    def test_explicit_authorship_is_independent_of_owner_and_domains(self):
        ctx = example()
        for prefix, expected in [("AI-authored by ChatGPT: yes", True),
                                 ("AI-authored by ChatGPT: no", False),
                                 ("<!-- AI-authored by ChatGPT: yes -->", False)]:
            with self.subTest(prefix=prefix):
                result = recommend(replace(ctx, body=prefix + "\n\n" + ctx.body))
                self.assertEqual("source:ai" in result.source_labels, expected)
                self.assertNotIn("possible-duplicate", result.decisions)
                self.assertEqual(result.domain_labels, ())


class DevelopmentGuidance(unittest.TestCase):
    def test_catalog_sources_trigger_the_coverage_check(self):
        data = json.loads((ROOT / "docs/devbrain/memory/curated.json").read_text(encoding="utf-8"))
        workflow = (ROOT / ".github/workflows/development-guidance.yml").read_text(encoding="utf-8")
        triggers = workflow.split("permissions:", 1)[0]
        for record in data["knowledge"]:
            for anchor in record["anchors"]:
                self.assertIn(f"- '{anchor['path']}'", triggers)

    def test_documented_frontend_targets_exist(self):
        for name in ("README.md", "docs/TESTING.md", ".ai-factory/RULES.md",
                     "docs/ARCHITECTURE.md", "docs/runbooks/LOCAL_DEV_ONBOARDING.md"):
            content = (ROOT / name).read_text(encoding="utf-8")
            targets = re.findall(r"(?<![\w/])(?:frontend/)?(?:src|e2e)/[\w./-]+\.[jt]sx?\b", content)
            with self.subTest(name=name):
                self.assertTrue(targets)
                for target in targets:
                    self.assertTrue((ROOT / "frontend" / target.removeprefix("frontend/")).is_file(), target)

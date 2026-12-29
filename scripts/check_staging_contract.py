"""Validate the release matrix against actual probes. No services or secrets."""

import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GUIDE = ROOT / "docs/runbooks/STAGING_VALIDATION.md"
SMOKE = ROOT / "scripts/smoke_test_staging.sh"
IDS = ("DOCTOR_LINK", "SENTRY", "RECOVERY", "AI_FLAG", "AI_SAFETY", "REMINDER",
       "TELEGRAM", "PRIVACY", "HOOKS", "BACKEND", "FRONTEND")
# Bind probe IDs to the implementation and the scope each can actually exercise.
PROBES = {
    "SENTRY_CAPTURE": ("sentry_backend_check", "SENTRY"),
    "DR_RESTORE": ("dr_drill_check", "RECOVERY"),
    "AI_WIRING": ("feature_flag_check", "AI_FLAG"),
    "PII_UNIT": ("ai_safety_check", "PRIVACY"),
    "ARQ_PIPELINE": ("arq_check", "REMINDER"),
    "PII_FIELDS": ("pii_check", "PRIVACY"),
    "HOOK_INSTALL": ("precommit_check", "HOOKS"),
    "BACKEND_UNIT": ("backend_tests_check", "BACKEND"),
    "BANDIT": ("bandit_check", None),
    "FRONTEND_BUILD_TEST": ("frontend_check", "FRONTEND"),
}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def matrix(guide, smoke):
    rows = []
    for line in guide.splitlines():
        if not re.match(r"^\| \d+ \|", line):
            continue
        cells = [part.strip() for part in line.strip("|").split("|")]
        require(len(cells) == 5, "invalid release row")
        index, name, rule, proof, values = cells
        require(index == str(len(rows)) and proof, "missing index or proof")
        require(rule == ("conditional" if name == "TELEGRAM" else "required"), "applicability changed")
        mapped = [] if values == "-" else values.split(", ")
        expected = [key for key, (_, target) in PROBES.items() if target == name]
        require(sorted(mapped) == sorted(expected), "incorrect smoke coverage for " + name)
        rows.append(dict(check=int(index), id=name, applies=rule, evidence=proof, smoke=mapped))
    require(tuple(r["id"] for r in rows) == IDS, "release IDs changed or incomplete")
    require(re.findall(r"^## Check (\d+) —", guide, re.M) == [str(i) for i in range(len(IDS))],
            "release headings out of sync")
    probes = re.findall(r'^run_check (\d+) "[^"]+" (\w+) ([A-Z_]+)$', smoke, re.M)
    require(len(probes) == len(PROBES) == len(re.findall("^run_check ", smoke, re.M)), "missing probe")
    require([int(p[0]) for p in probes] == list(range(1, len(PROBES) + 1)), "smoke numbering")
    require({name: fn for _, fn, name in probes} == {k: v[0] for k, v in PROBES.items()},
            "probe identity mismatch")
    require(all(f"{fn}() {{" in smoke for fn, _ in PROBES.values()), "missing handler")
    return {"schema": 1, "release": rows, "smoke_only": [k for k, (_, scope) in PROBES.items() if scope is None]}


def validate_sources():
    guide = GUIDE.read_text(encoding="utf-8")
    result = matrix(guide, SMOKE.read_text(encoding="utf-8"))
    guard = "scripts/check_acceptance_revision.py"
    require(guard in guide and guard in (ROOT / "AGENTS.md").read_text(encoding="utf-8"),
            "candidate revision guard missing from acceptance instructions")
    baseline = (ROOT / "scripts/cloud_staging_baseline.sh").read_text(encoding="utf-8")
    require(guard in baseline and "verify_schema_evidence(" in baseline,
            "candidate revision guard not wired into isolated baseline")
    pages = [GUIDE] + list((GUIDE.parent / "staging").glob("*.md"))
    for page in pages:
        doc = page.read_text(encoding="utf-8")
        if page.name.startswith("ARCHIVE-"):
            require("ARCHIVED" in doc and "DO NOT EXECUTE" in doc, "missing archive warning")
            continue
        require(not re.search(r"(?i)\b(?:source-sha=|pinned_app|acceptance=pr-\d)", doc),
                "move pinned candidate instructions to the archive")
        for link in re.findall(r"\]\(([^)]+)\)", doc):
            if link.startswith("https://"):
                continue
            path, _, anchor = link.partition("#")
            file = (page.parent / path).resolve() if path else page
            require(file.is_relative_to(ROOT) and file.is_file(), "broken file link in " + page.name)
            if anchor:
                headings = re.findall("^#+ (.+)$", file.read_text(encoding="utf-8"), re.M)
                slugs = [re.sub(r"[^\w -]", "", h.lower()).replace(" ", "-") for h in headings]
                require(anchor in slugs, "broken heading " + anchor)
    for entry in (ROOT / "README.md", GUIDE.parent / "DEPLOYMENT_NEW_CLINIC.md"):
        text = entry.read_text(encoding="utf-8")
        for anchor in ("release-checklist", "automated-smoke-test-script"):
            require("STAGING_VALIDATION.md#" + anchor in text, "missing staging link in " + entry.name)
            require("## " + anchor.replace("-", " ") in guide.lower(), "missing heading " + anchor)
        require("bash scripts/smoke_test_staging.sh --strict" in text, "non-strict smoke in " + entry.name)
    spec = (ROOT / "frontend/e2e/ai-safety-guardrails.spec.ts").read_text(encoding="utf-8")
    for item in ("QA_ADMIN_TOTP_SECRET", "ai_safety_meta", "requires_doctor_confirmation",
                 "ai_feature_unavailable", "feature_disabled", "decision_boundary"):
        require(item in guide and item in spec, "AI contract drift: " + item)
    require("test.skip(" not in spec, "silent AI acceptance skip")
    fixture = (ROOT / "backend/app/scripts/dev_seed.py").read_text(encoding="utf-8")
    for role in ("admin", "doctor", "registrar"):
        user = role + "@example.com"
        require(user in fixture and user in guide and user in spec, "fixture login drift")
    drill = (ROOT / "backend/app/scripts/dr_drill.py").read_text(encoding="utf-8")
    operations = (GUIDE.parent / "staging/OPERATIONS.md").read_text(encoding="utf-8")
    require("sys.exit(3)" in drill and "| 3 | Cleanup failed" in operations, "DR cleanup drift")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    info = validate_sources()
    print(json.dumps(info) if args.json else "Validated staging coverage and procedure links.")

"""Prove incorrect evidence mappings cannot survive documentation changes."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.check_acceptance_revision import (
    literal_source_heads,
    source_evidence,
    verify_evidence,
    verify_schema_evidence,
)

from scripts.check_staging_contract import GUIDE, SMOKE, matrix, validate_sources


class Contract(unittest.TestCase):
    def test_current_sources(self):
        result = validate_sources()
        self.assertEqual(result["smoke_only"], ["BANDIT"])
        self.assertEqual(len(result["release"]), 11)
        self.assertEqual(result["release"][6]["smoke"], [])
        self.assertEqual(result["release"][4]["smoke"], [])

    def test_reject_drift(self):
        guide = GUIDE.read_text(encoding="utf-8")
        smoke = SMOKE.read_text(encoding="utf-8")
        for old, changed in [
            ("PII_UNIT, PII_FIELDS", "PII_UNIT"),
            ("AI_WIRING", "ARQ_PIPELINE"),
            ("SENTRY | required", "SENTRY | conditional"),
            ("## Check 4 —", "## Check 5 —"),
        ]:
            with self.subTest(old=old), self.assertRaises(ValueError):
                matrix(guide.replace(old, changed), smoke)
        for old, changed in [("pii_check PII_FIELDS", "pii_check TELEGRAM"),
                             ("arq_check ARQ_PIPELINE", "pii_check ARQ_PIPELINE"),
                             ("run_check 8 ", "run_check 7 ")]:
            with self.subTest(old=old), self.assertRaises(ValueError):
                matrix(guide, smoke.replace(old, changed))


class AcceptanceRevision(unittest.TestCase):
    old = "0178_visit_start_patient"
    new = "0180_free_visit_guard"
    current = "1" * 40
    earlier = "2" * 40

    def check(self, **changes):
        data = {
            "target_sha": self.current,
            "candidate_sha": self.current,
            "executed_sha": self.current,
            "declared_head": self.new,
            "source_heads": [self.new],
            "observed_heads": [self.new],
        }
        return verify_evidence(**(data | changes))

    def test_current_and_explicit_historical_candidates(self):
        self.assertEqual(self.check()["result"], "PASS")
        report = self.check(
            target_sha=self.earlier,
            candidate_sha=self.earlier,
            executed_sha=self.earlier,
            declared_head=self.old,
            source_heads=[self.old],
            observed_heads=[self.old],
        )
        self.assertEqual(report["result"], "PASS")
        self.assertEqual(report["scope"], "revision_compatibility_only")

    def test_stale_r6_metadata_does_not_pass_new_candidate(self):
        report = self.check(
            candidate_sha=self.earlier,
            executed_sha=self.earlier,
            declared_head=self.old,
            observed_heads=[self.old],
        )
        self.assertEqual(report["result"], "BLOCKED")
        self.assertEqual(report["expected_heads"], [self.new])
        self.assertEqual(report["observed_heads"], [self.old])
        self.assertCountEqual(
            report["blockers"],
            [
                "STALE_CANDIDATE",
                "EXECUTION_REVISION_MISMATCH",
                "STALE_DECLARED_HEAD",
                "DATABASE_HEAD_MISMATCH",
            ],
        )

    def test_each_identity_is_independently_required(self):
        for changes, blocker in [
            ({"candidate_sha": self.earlier}, "STALE_CANDIDATE"),
            ({"executed_sha": self.earlier}, "EXECUTION_REVISION_MISMATCH"),
            ({"declared_head": self.old}, "STALE_DECLARED_HEAD"),
            ({"observed_heads": [self.old]}, "DATABASE_HEAD_MISMATCH"),
            ({"observed_heads": []}, "DATABASE_HEAD_NOT_SINGLE"),
            ({"observed_heads": [self.new, self.old]}, "DATABASE_HEAD_NOT_SINGLE"),
            ({"observed_heads": [self.new, self.new]}, "DATABASE_HEAD_NOT_SINGLE"),
            ({"source_heads": []}, "SOURCE_HEAD_NOT_SINGLE"),
            ({"source_heads": [self.new, self.old]}, "SOURCE_HEAD_NOT_SINGLE"),
        ]:
            with self.subTest(changes=changes):
                self.assertEqual(self.check(**changes)["result"], "BLOCKED")
                self.assertIn(blocker, self.check(**changes)["blockers"])

    def test_schema_only_guard_does_not_claim_execution_identity(self):
        report = verify_schema_evidence(
            declared_head=self.new, source_heads=[self.new], observed_heads=[self.new]
        )
        self.assertEqual(report["scope"], "schema_revision_compatibility_only")
        self.assertNotIn("executed_sha", report)
        self.assertEqual(
            verify_schema_evidence(
                declared_head=self.new,
                source_heads=[self.new],
                observed_heads=[self.old],
            )["result"],
            "BLOCKED",
        )

    def test_invalid_inputs_do_not_echo_values(self):
        for changes in ({"target_sha": "bad"}, {"observed_heads": ["bad value"]}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.check(**changes)

    def test_wrong_or_dirty_checkout_stops_before_reading_source_graph(self):
        root = GUIDE.parents[2].resolve()
        for output, message in [
            ([str(root), self.earlier], "not the selected target"),
            ([str(root), self.current, " M backend/file.py"], "not clean"),
        ]:
            with self.subTest(message=message), patch(
                "scripts.check_acceptance_revision.subprocess.check_output",
                side_effect=output,
            ), self.assertRaisesRegex(ValueError, message):
                source_evidence(root, self.current)

    def test_literal_graph_reads_merges_without_importing_source(self):
        with tempfile.TemporaryDirectory() as directory:
            versions = Path(directory)
            for revision, parents in [
                ("a", None),
                ("b", "a"),
                ("c", "a"),
                ("d", ("b", "c")),
            ]:
                (versions / f"{revision}.py").write_text(
                    f"revision = {revision!r}\ndown_revision = {parents!r}\n"
                    "depends_on = None\nraise RuntimeError('must not import')\n",
                    encoding="utf-8",
                )
            self.assertEqual(literal_source_heads(versions), ["d"])
            (versions / "e.py").write_text("revision='e'\ndown_revision='a'\n")
            self.assertEqual(literal_source_heads(versions), ["d", "e"])

    def test_unsupported_or_invalid_graph_fails_closed(self):
        cases = (
            ("revision='a'\ndown_revision='unknown'\n",),
            ("revision='a'\ndown_revision='a'\n",),
            ("revision='a'\ndown_revision=None\ndepends_on='x'\n",),
            ("revision=str('a')\ndown_revision=None\n",),
            (
                "revision='a'\ndown_revision=None\n",
                "revision='a'\ndown_revision=None\n",
            ),
        )
        for sources in cases:
            with self.subTest(
                sources=sources
            ), tempfile.TemporaryDirectory() as directory:
                versions = Path(directory)
                for index, source in enumerate(sources):
                    (versions / f"{index}.py").write_text(source, encoding="utf-8")
                with self.assertRaises(ValueError):
                    literal_source_heads(versions)

    def test_ignored_extra_source_is_not_treated_as_selected_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            versions = root / "backend/alembic/versions"
            versions.mkdir(parents=True)
            (root / "backend/alembic.ini").write_text(
                "[alembic]\nscript_location = alembic\n"
            )
            (versions / "a.py").write_text("revision='a'\ndown_revision=None\n")
            (versions / "ignored.py").write_text("revision='x'\ndown_revision='a'\n")
            with patch(
                "scripts.check_acceptance_revision.subprocess.check_output",
                side_effect=[
                    str(root),
                    self.current,
                    "",
                    "backend/alembic.ini\nbackend/alembic/versions/a.py",
                ],
            ), self.assertRaisesRegex(
                ValueError, "tracked and actual migration sources differ"
            ):
                source_evidence(root, self.current)

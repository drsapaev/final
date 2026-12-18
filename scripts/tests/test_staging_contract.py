"""Prove incorrect evidence mappings cannot survive documentation changes."""

import unittest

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

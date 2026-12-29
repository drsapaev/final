"""No real HTTP, database, authentication or provider use."""

import io
import unittest
from contextlib import redirect_stderr, redirect_stdout

from scripts import check_staging_ai_flag as probe

SHA = "a" * 40


class Fixture:
    def __init__(self, original=False):
        self.flag = original
        self.writes = []
        self.fault = ""

    def __call__(self, port, path, token=None, payload=None):
        if path.endswith("/health/detailed"):
            if token or payload:
                raise AssertionError
            env = "dev" if self.fault == "environment" else "staging"
            return 200, {"checks": {"app": {"env": env, "version": SHA}}}
        if path == probe.ADMIN:
            value = self.flag
            if self.fault == "readback" and len(self.writes) == 3:
                value = not value
            return 200, {"enabled": value}
        if path.endswith("/toggle"):
            self.writes.append(payload["enabled"])
            if self.fault == "restore" and len(self.writes) == 3:
                return 403, {}
            self.flag = payload["enabled"]
            return 200, {"enabled": self.flag}
        if path != probe.PROBE:
            raise AssertionError
        if self.fault == "interrupt":
            raise KeyboardInterrupt
        if self.fault == "provider":
            return 200, {}
        if self.flag:
            return 503, {"detail": {"error": "ai_feature_unavailable"}}
        return 503, {"detail": {"error": "feature_disabled", "flag": probe.FLAG}}


class FlagContract(unittest.TestCase):
    def exercise(self, fake, port=18001, sha=SHA):
        self.errors = io.StringIO()
        with redirect_stderr(self.errors), redirect_stdout(io.StringIO()):
            probe.run(port, sha, "synthetic-admin", "synthetic-doctor", fake)

    def test_both_original_values(self):
        for original in (True, False):
            fake = Fixture(original)
            self.exercise(fake)
            self.assertEqual(fake.writes, [True, False, original])
            self.assertIs(fake.flag, original)

    def test_failure_or_interrupt_restores(self):
        for fault, error in (("provider", probe.CheckFailed), ("interrupt", KeyboardInterrupt)):
            fake = Fixture()
            fake.fault = fault
            with self.assertRaises(error):
                self.exercise(fake)
            self.assertEqual(fake.writes, [True, False])

    def test_failed_restore_or_wrong_readback_cannot_pass(self):
        for fault in ("restore", "readback"):
            fake = Fixture(True)
            fake.fault = fault
            with self.assertRaises(probe.CheckFailed):
                self.exercise(fake)
            self.assertIn("RESTORE_UNVERIFIED", self.errors.getvalue())

    def test_wrong_targets_receive_no_mutation(self):
        for port, sha, fault in [(18000, SHA, ""), (18001, "b" * 40, ""), (18001, SHA, "environment")]:
            fake = Fixture()
            fake.fault = fault
            with self.assertRaises(probe.CheckFailed):
                self.exercise(fake, port, sha)
            self.assertFalse(fake.writes)

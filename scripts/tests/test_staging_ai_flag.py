"""No real HTTP, database, authentication or provider use."""

import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from email.message import Message
from unittest.mock import Mock, patch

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


class TransportContract(unittest.TestCase):
    """Use the production probe transport with synthetic HTTP responses."""

    def setUp(self):
        self.fixture = Fixture()
        self.bootstraps = []
        self.posts = []
        self.fault = ""
        self.out = io.StringIO()
        self.err = io.StringIO()
        self.connection = Mock()
        self.connection.request.side_effect = self.respond

    def respond(self, method, path, data=None, headers=None):
        response = self.connection.getresponse.return_value
        response.headers = Message()
        if path == "/api/v1/auth/csrf-token":
            self.assertEqual(method, "GET")
            self.assertNotIn("Authorization", headers)
            self.assertNotIn("Cookie", headers)
            value = f"synthetic-{len(self.bootstraps)}".ljust(43, "_")
            self.bootstraps.append(value)
            cookie = f"csrf_token={value}; Path=/; SameSite=lax; Max-Age=28800"
            if self.fault == "secure":
                cookie += "; Secure"
            if self.fault == "expired":
                cookie = cookie.replace("28800", "0")
            if self.fault == "duplicate":
                response.headers.add_header("Set-Cookie", cookie)
            if self.fault != "missing" and not (self.fault == "second" and len(self.bootstraps) == 2):
                response.headers.add_header("Set-Cookie", cookie)
            response.headers.add_header("Set-Cookie", "unrelated=discard; Path=/")
            response.status = 403 if self.fault == "denied" else 200
            body = {"csrf_token": "wrong" if self.fault == "mismatch" else value}
        else:
            if method == "POST":
                role = "doctor" if path == probe.PROBE else "admin"
                self.assertEqual(headers.get("Authorization"), "Bearer synthetic-" + role)
                value = headers.get("X-CSRF-Token")
                self.assertIn(value, self.bootstraps)
                self.assertEqual(headers.get("Cookie"), "csrf_token=" + value)
                self.posts.append((role, value))
            else:
                self.assertNotIn("X-CSRF-Token", headers)
                self.assertNotIn("Cookie", headers)
            response.status, body = self.fixture(
                18001, path, headers.get("Authorization"), json.loads(data) if data else None
            )
        response.read.return_value = json.dumps(body).encode()

    def exercise(self):
        with patch.object(probe.http.client, "HTTPConnection", return_value=self.connection), \
                redirect_stdout(self.out), redirect_stderr(self.err):
            probe.run(18001, SHA, "synthetic-admin", "synthetic-doctor")

    def test_bootstrap_per_role_and_restore(self):
        self.exercise()
        self.assertEqual(self.fixture.writes, [True, False, False])
        self.assertEqual([role for role, _ in self.posts], ["admin", "doctor", "admin", "doctor", "admin"])
        self.assertNotEqual(self.posts[0][1], self.posts[1][1])
        self.assertEqual(self.posts[-1], self.posts[0])
        self.assertNotIn("synthetic-", self.out.getvalue() + self.err.getvalue())

    def test_reject_incomplete_or_insecure_bootstrap_before_writing(self):
        for fault in ("missing", "mismatch", "denied", "secure", "expired", "duplicate", "second"):
            self.fault = fault
            self.bootstraps.clear()
            with self.subTest(fault=fault), self.assertRaises(probe.CheckFailed):
                self.exercise()
            self.assertFalse(self.fixture.writes)
            self.assertFalse(self.posts)
            self.assertNotIn("synthetic-", self.out.getvalue() + self.err.getvalue())

    def test_wrong_environment_never_bootstraps(self):
        self.fixture.fault = "environment"
        with self.assertRaises(probe.CheckFailed):
            self.exercise()
        self.assertFalse(self.bootstraps)

    def test_interrupted_doctor_check_keeps_admin_restore_context(self):
        self.fixture.fault = "interrupt"
        with self.assertRaises(KeyboardInterrupt):
            self.exercise()
        self.assertEqual(self.fixture.writes, [True, False])
        self.assertEqual(self.posts[-1], self.posts[0])
        self.assertFalse(self.fixture.flag)

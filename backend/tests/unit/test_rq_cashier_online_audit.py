"""Pure mock checks for correlation; no application, database or HTTP imports."""

import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from tests._rq_cashier_online_audit import (
    PaymentInitCapture,
    request_ids,
    verify_committed_audit,
)


DOCTOR = "11111111-1111-4111-8111-111111111111"
CASHIER = "22222222-2222-4222-8222-222222222222"
OTHER = "33333333-3333-4333-8333-333333333333"


class TestOnlineAuditCorrelation(unittest.TestCase):
    def setUp(self):
        self.denied = SimpleNamespace(status_code=403, headers={"X-Request-ID": DOCTOR})
        self.pending = SimpleNamespace(
            status_code=200,
            headers={"X-Request-ID": CASHIER},
            json=lambda: {"success": True, "status": "pending", "payment_id": 30},
        )
        self.rows = [
            (10, "ACCESS_DENIED", "payments", None, DOCTOR, DOCTOR),
            (20, "CREATE", "payments", 30, CASHIER, CASHIER),
        ]

    def verify(self, rows=None):
        ids = request_ids(self.denied, self.pending, 30)
        verify_committed_audit(
            self.rows if rows is None else rows, doctor_id=10, cashier_id=20,
            payment_id=30, ids=ids,
        )

    def test_exact_pair_in_either_row_order(self):
        self.verify()
        self.verify(list(reversed(self.rows)))

    def test_missing_or_invalid_response_id(self):
        for value in [None, "", " ", "not-uuid", DOCTOR.upper().replace("1", "A")]:
            self.denied.headers = {} if value is None else {"X-Request-ID": value}
            with self.subTest(value=value), self.assertRaises(AssertionError):
                self.verify()

    def test_direct_verifier_rejects_noncanonical_ids_even_when_rows_match(self):
        def verify_direct(first, second):
            rows = [
                (10, "ACCESS_DENIED", "payments", None, first, first),
                (20, "CREATE", "payments", 30, second, second),
            ]
            verify_committed_audit(
                rows, doctor_id=10, cashier_id=20, payment_id=30,
                ids=(first, second),
            )

        verify_direct(DOCTOR, CASHIER)
        for invalid in [None, 42, "", "not-uuid", DOCTOR.replace("-", ""),
                        "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
                        "{" + DOCTOR + "}"]:
            with self.subTest(invalid=invalid), self.assertRaises(AssertionError):
                verify_direct(invalid, CASHIER)
            with self.subTest(invalid=invalid), self.assertRaises(AssertionError):
                verify_direct(DOCTOR, invalid)
        with self.assertRaisesRegex(AssertionError, "invalid request pair"):
            verify_direct(DOCTOR, DOCTOR)

    def test_same_response_ids(self):
        self.pending.headers["X-Request-ID"] = DOCTOR
        with self.assertRaisesRegex(AssertionError, "not distinct"):
            self.verify()

    def test_old_equal_request_and_session_labels_are_not_correlation(self):
        rows = [self.rows[0], (20, "CREATE", "payments", 30, OTHER, OTHER)]
        with self.assertRaisesRegex(AssertionError, "unexpected or duplicate"):
            self.verify(rows)

    def test_swapped_response_ids(self):
        self.denied.headers["X-Request-ID"] = CASHIER
        self.pending.headers["X-Request-ID"] = DOCTOR
        with self.assertRaisesRegex(AssertionError, "mismatch"):
            self.verify()

    def test_mismatched_session_id(self):
        row = (10, "ACCESS_DENIED", "payments", None, DOCTOR, OTHER)
        with self.assertRaisesRegex(AssertionError, "mismatch"):
            self.verify([row, self.rows[1]])

    def test_wrong_actor_event_scope_and_payment_identity(self):
        for row in [
            (21, "CREATE", "payments", 30, CASHIER, CASHIER),
            (20, "UPDATE", "payments", 30, CASHIER, CASHIER),
            (20, "CREATE", "patients", 30, CASHIER, CASHIER),
            (20, "CREATE", "payments", 31, CASHIER, CASHIER),
            (20, "CREATE", "payments", None, CASHIER, CASHIER),
        ]:
            with self.subTest(row=row), self.assertRaisesRegex(AssertionError, "mismatch"):
                self.verify([self.rows[0], row])
        with self.assertRaisesRegex(AssertionError, "mismatch"):
            self.verify([(10, "ACCESS_DENIED", "payments", 30, DOCTOR, DOCTOR), self.rows[1]])

    def test_missing_extra_and_duplicate_rows(self):
        for rows in [[], [self.rows[0]], self.rows + [self.rows[0]]]:
            with self.assertRaisesRegex(AssertionError, "exactly two"):
                self.verify(rows)
        with self.assertRaisesRegex(AssertionError, "duplicate"):
            self.verify([self.rows[0], self.rows[0]])

    def test_wrong_response_status_and_payment(self):
        self.denied.status_code = 200
        with self.assertRaisesRegex(AssertionError, "not denied"):
            self.verify()
        self.denied.status_code = 403
        self.pending.status_code = 409
        with self.assertRaisesRegex(AssertionError, "not successful"):
            self.verify()
        self.pending.status_code = 200
        for payload in [
            None,
            {"success": False, "status": "pending", "payment_id": 30},
            {"success": True, "status": "paid", "payment_id": 30},
            {"success": True, "status": "pending", "payment_id": 310},
        ]:
            self.pending.json = lambda p=payload: p
            with self.assertRaisesRegex(AssertionError, "does not identify"):
                self.verify()

    def test_capture_reuses_only_the_actual_mock_response(self):
        client = Mock()
        client.post.return_value = self.pending
        capture = PaymentInitCapture(client)
        self.assertIs(capture.post("/api/v1/payments/init", json={"visit_id": 40}), self.pending)
        self.assertIs(capture.response, self.pending)
        self.assertEqual(capture.visit_id, 40)
        with self.assertRaisesRegex(AssertionError, "repeated"):
            capture.post("/api/v1/payments/init", json={"visit_id": 40})
        client.post.assert_called_once_with("/api/v1/payments/init", json={"visit_id": 40})

    def test_capture_rejects_wrong_endpoint_before_mock_call(self):
        client = Mock()
        capture = PaymentInitCapture(client)
        with self.assertRaisesRegex(AssertionError, "endpoint"):
            capture.post("/api/v1/payments/create", json={"visit_id": 40})
        with self.assertRaisesRegex(AssertionError, "visit"):
            capture.post("/api/v1/payments/init", json={"visit_id": 0})
        client.post.assert_not_called()


if __name__ == "__main__":
    unittest.main()

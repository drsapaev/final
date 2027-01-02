"""Test-only correlation of two RQ payment responses with committed audit rows."""

from uuid import UUID


def _require(condition, reason):
    if not condition:
        raise AssertionError(reason)


def _positive_id(value):
    return type(value) is int and value > 0


def _canonical_request_id(raw):
    _require(type(raw) is str and bool(raw), "missing request ID")
    try:
        parsed = UUID(raw)
    except (ValueError, AttributeError):
        raise AssertionError("invalid request ID") from None
    _require(str(parsed) == raw, "noncanonical request ID")
    return raw


def _request_id(response):
    return _canonical_request_id(response.headers.get("X-Request-ID"))


def request_ids(doctor_response, cashier_response, payment_id):
    _require(doctor_response.status_code == 403, "Doctor request not denied")
    _require(cashier_response.status_code == 200, "Cashier request not successful")
    payload = cashier_response.json()
    _require(
        type(payload) is dict
        and payload.get("success") is True
        and payload.get("status") == "pending"
        and _positive_id(payment_id)
        and type(payload.get("payment_id")) is int
        and payload["payment_id"] == payment_id,
        "Cashier response does not identify committed pending payment",
    )
    doctor_id, cashier_id = _request_id(doctor_response), _request_id(cashier_response)
    _require(doctor_id != cashier_id, "request IDs are not distinct")
    return doctor_id, cashier_id


def verify_committed_audit(rows, *, doctor_id, cashier_id, payment_id, ids):
    """Require precisely one row for each response ID, independent of row order."""
    _require(
        all(_positive_id(i) for i in (doctor_id, cashier_id, payment_id))
        and doctor_id != cashier_id,
        "invalid actor/payment identity",
    )
    _require(type(ids) is tuple and len(ids) == 2, "invalid request pair")
    # The verifier is also independently callable: never accept a fabricated
    # matching pair of noncanonical identifiers just because rows repeat it.
    _canonical_request_id(ids[0])
    _canonical_request_id(ids[1])
    _require(ids[0] != ids[1], "invalid request pair")
    expected = {
        ids[0]: (doctor_id, "ACCESS_DENIED", "payments", None, ids[0], ids[0]),
        ids[1]: (cashier_id, "CREATE", "payments", payment_id, ids[1], ids[1]),
    }
    _require(len(rows) == 2, "expected exactly two committed payment audit rows")
    seen = set()
    for row in rows:
        row = tuple(row)
        _require(len(row) == 6, "invalid audit row shape")
        request_id = row[4]
        _require(request_id in expected and request_id not in seen, "unexpected or duplicate audit request ID")
        _require(type(row[0]) is int and row == expected[request_id], "audit actor/event/resource/session mismatch")
        if request_id == ids[1]:
            _require(type(row[3]) is int, "audit payment identity type mismatch")
        seen.add(request_id)
    _require(seen == set(expected), "missing committed request audit")


class PaymentInitCapture:
    """Retain the sole response returned through the existing RBAC test helper."""

    def __init__(self, client):
        self._client = client
        self._called = False
        self.response = None
        self.visit_id = None

    def post(self, path, **kwargs):
        _require(not self._called, "unexpected repeated payment initialization")
        _require(path == "/api/v1/payments/init", "unexpected cashier endpoint")
        payload = kwargs.get("json")
        _require(type(payload) is dict and _positive_id(payload.get("visit_id")), "missing cashier visit identity")
        self._called = True
        self.visit_id = payload["visit_id"]
        self.response = self._client.post(path, **kwargs)
        return self.response

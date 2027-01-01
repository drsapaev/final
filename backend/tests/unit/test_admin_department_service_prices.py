from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.api.v1.endpoints.admin_departments._services import get_department_services


@pytest.mark.unit
@pytest.mark.parametrize(
    ("base_price", "override", "expected_base", "expected_override"),
    [
        (Decimal("0"), Decimal("0"), 0.0, 0.0),
        (Decimal("100.25"), Decimal("0"), 100.25, 0.0),
        (Decimal("0"), None, 0.0, None),
        (None, Decimal("0"), None, 0.0),
        (None, None, None, None),
        (Decimal("100.25"), Decimal("75.50"), 100.25, 75.50),
    ],
)
def test_department_services_preserve_explicit_zero(
    base_price, override, expected_base, expected_override
):
    service = SimpleNamespace(
        id=11, name="Synthetic service", service_code="T01", price=base_price
    )
    row = SimpleNamespace(
        id=1, service=service, is_default=True, display_order=10, price_override=override
    )
    department_query = Mock()
    department_query.filter.return_value.first.return_value = SimpleNamespace(id=2)
    services_query = Mock()
    services_query.filter.return_value.order_by.return_value.all.return_value = [row]
    db = Mock()
    db.query.side_effect = [department_query, services_query]

    response = get_department_services(department_id=2, db=db, current_user=None)

    assert response["success"] is True
    assert response["count"] == 1
    item = response["data"][0]
    assert item["service"]["base_price"] == expected_base
    assert item["price_override"] == expected_override

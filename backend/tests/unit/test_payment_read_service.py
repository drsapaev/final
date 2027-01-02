from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from unittest.mock import Mock

import httpx
import pytest
from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError

from app.models.audit import AuditLog
from app.models.clinic import ClinicSettings
from app.models.payment import Payment
from app.models.visit import VisitService
from app.services.payment_providers.base import PaymentResult
from app.services.payment_providers.click import ClickProvider
from app.services.payment_read_service import PaymentReadDomainError, PaymentReadService


class _FakePaymentManager:
    def __init__(self, result: PaymentResult):
        self.result = result

    def check_payment_status(self, provider_name: str, provider_payment_id: str) -> PaymentResult:
        return self.result


def _provider_transitions(db_session, payment_id):
    return db_session.scalars(
        select(AuditLog).filter_by(
            event_type="PAYMENT_PROVIDER_STATUS_CHANGED", entity_type="payment", entity_id=payment_id,
        )
    ).all()


@pytest.mark.unit
class TestPaymentReadService:
    def test_get_payment_status_not_found(self, db_session):
        service = PaymentReadService(
            db_session, _FakePaymentManager(PaymentResult(success=True, status="paid"))
        )

        with pytest.raises(PaymentReadDomainError) as exc_info:
            service.get_payment_status(payment_id=999999)

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Платеж не найден"

    def test_get_payment_status_syncs_with_provider(self, db_session, test_visit):
        payment = Payment(
            visit_id=test_visit.id,
            amount=15_000.0,
            currency="UZS",
            method="online",
            status="pending",
            provider="click",
            provider_payment_id="provider-123",
            provider_data={"source": "unit"},
        )
        db_session.add(payment)
        db_session.commit()
        db_session.refresh(payment)

        evidence = {
            "status": 2, "merchant_trans_id": "provider-123", "amount": "15000.00",
            "click_trans_id": "123456", "synced": True,
        }
        service = PaymentReadService(
            db_session,
            _FakePaymentManager(PaymentResult(
                success=True, payment_id="provider-123", status="completed", provider_data=evidence,
            )),
        )
        result = service.get_payment_status(payment_id=payment.id)

        db_session.refresh(payment)
        assert payment.status == "paid"
        assert payment.provider_transaction_id == "123456"
        assert payment.provider_data == {"source": "unit", **evidence}
        assert result["status"] == "paid"
        assert result["payment_id"] == payment.id
        assert result["provider_data"] == payment.provider_data
        (transition,) = _provider_transitions(db_session, payment.id)
        assert transition.action == "payment_provider_status_changed"
        assert transition.actor_type == "system"
        assert transition.actor_user_id is None
        assert transition.resource_type == "payment"
        assert transition.resource_id == str(payment.id)
        assert transition.outcome == "success"
        assert transition.payload == {
            "previous_status": "pending",
            "new_status": "paid",
            "amount": "15000.00",
            "currency": "UZS",
            "provider": "click",
        }

    def test_provider_poll_rolls_back_if_audit_write_fails(self, db_session, test_visit, monkeypatch):
        order_id = "SYNTHETIC-audit"
        payment = Payment(
            visit_id=test_visit.id, amount=Decimal("7350.25"), currency="UZS",
            method="online", status="pending", provider="click", provider_payment_id=order_id,
            provider_data={"recorded": True},
        )
        db_session.add(payment)
        db_session.commit()
        payment_id = payment.id
        service = PaymentReadService(db_session, _FakePaymentManager(PaymentResult(
            success=True, payment_id=order_id, status="completed",
            provider_data={
                "status": 2, "merchant_trans_id": order_id, "amount": "7350.25",
                "click_trans_id": "123456",
            },
        )))

        def fail_audit(pending_payment, *, previous_status):
            assert previous_status == "pending"
            assert pending_payment.status == "paid" and pending_payment.paid_at is not None
            assert pending_payment.provider_transaction_id == "123456"
            raise SQLAlchemyError("SYNTHETIC-storage-error")

        monkeypatch.setattr(service.repository, "record_provider_transition", fail_audit)

        with pytest.raises(PaymentReadDomainError) as error:
            service.get_payment_status(payment_id=payment_id)

        assert error.value.status_code == 503
        assert error.value.detail == "Обновление статуса платежа временно недоступно"
        db_session.refresh(payment)
        assert payment.status == "pending" and payment.paid_at is None
        assert payment.provider_transaction_id is None
        assert payment.provider_data == {"recorded": True}
        assert _provider_transitions(db_session, payment_id) == []

    def test_provider_poll_preserves_payment_posted_during_lookup(self, db_session, test_visit):
        payment = Payment(
            visit_id=test_visit.id,
            amount=Decimal("15000.00"),
            currency="UZS",
            method="online",
            status="pending",
            provider="click",
            provider_payment_id="SYNTHETIC-status-read",
        )
        db_session.add(payment)
        db_session.commit()
        payment_id = payment.id
        posting_time = datetime(2026, 1, 10, 12, tzinfo=UTC)

        def check_payment_status(provider, order_id):
            assert provider == "click"
            assert order_id == "SYNTHETIC-status-read"
            # Apply the authoritative database change without updating the cached ORM row.
            db_session.connection().execute(
                update(Payment)
                .where(Payment.id == payment_id)
                .values(status="paid", paid_at=posting_time, provider_data={"source": "SYNTHETIC-settlement"})
            )
            return PaymentResult(
                success=True, payment_id=order_id, status="processing",
                provider_data={"status": 1, "merchant_trans_id": order_id, "amount": "15000.00"},
            )

        manager = Mock()
        manager.check_payment_status.side_effect = check_payment_status
        result = PaymentReadService(db_session, manager).get_payment_status(payment_id=payment_id)

        db_session.refresh(payment)
        assert result["status"] == payment.status == "paid"
        assert payment.paid_at is not None
        assert payment.paid_at.replace(tzinfo=payment.paid_at.tzinfo or UTC) == posting_time
        assert payment.provider_data == {"source": "SYNTHETIC-settlement"}
        assert _provider_transitions(db_session, payment_id) == []

    def test_provider_poll_reports_saved_status_without_evidence(self, db_session, test_visit):
        payment = Payment(
            visit_id=test_visit.id,
            amount=Decimal("15000.00"),
            currency="UZS",
            method="online",
            status="pending",
            provider="click",
            provider_payment_id="SYNTHETIC-incomplete-proof",
        )
        db_session.add(payment)
        db_session.commit()
        manager = _FakePaymentManager(PaymentResult(success=True, status="completed"))

        result = PaymentReadService(db_session, manager).get_payment_status(payment_id=payment.id)

        db_session.refresh(payment)
        assert result["status"] == payment.status == "pending"
        assert payment.paid_at is None
        assert payment.provider_data is None
        assert _provider_transitions(db_session, payment.id) == []

    @pytest.mark.parametrize(
        ("response_body", "expected_status", "known_status"),
        [
            pytest.param(b'{}', "pending", False, id="missing-status"),
            pytest.param(b'{"status":99}', "pending", False, id="unknown-status"),
            pytest.param(b'{"status":"-1"}', "pending", False, id="string-status"),
            pytest.param(b'{"status":true}', "pending", False, id="boolean-status"),
            pytest.param(b'[]', "pending", False, id="non-object-response"),
            pytest.param(b'{"status":1}', "pending", True, id="missing-evidence"),
            pytest.param(
                b'{"status":1,"merchant_trans_id":"synthetic-order","amount":15000.00}',
                "processing", True, id="reported-processing",
            ),
            pytest.param(
                b'{"status":-1,"merchant_trans_id":"synthetic-order","amount":"15000.00"}',
                "failed", True, id="reported-failure",
            ),
            pytest.param(
                b'{"status":2,"merchant_trans_id":"synthetic-order","amount":15000.00,"click_trans_id":123456}',
                "paid", True, id="recorded-completion",
            ),
            pytest.param(
                b'{"status":2,"merchant_trans_id":"synthetic-order","amount":15000.001,"click_trans_id":123456}',
                "pending", True, id="inexact-amount",
            ),
            pytest.param(
                b'{"status":2,"merchant_trans_id":"another-synthetic-order","amount":"15000.00","click_trans_id":123456}',
                "pending", True, id="different-order",
            ),
            pytest.param(
                b'{"status":2,"merchant_trans_id":"synthetic-order","amount":"15000.00"}',
                "pending", True, id="pending-provider-reference",
            ),
        ],
    )
    def test_click_status_read_requires_bound_amount_and_order(
        self, db_session, test_visit, monkeypatch, response_body, expected_status, known_status,
    ):
        payment = Payment(
            visit_id=test_visit.id,
            amount=Decimal("15000.00"),
            currency="UZS",
            method="online",
            status="pending",
            provider="click",
            provider_payment_id="synthetic-order",
        )
        db_session.add(payment)
        db_session.commit()
        provider = ClickProvider({
            "service_id": "synthetic-service",
            "merchant_id": "synthetic-merchant",
            "secret_key": "synthetic-config",
            "base_url": "https://synthetic-provider.invalid",
        })
        response = httpx.Response(
            200, content=response_body, request=httpx.Request("POST", "https://synthetic-provider.invalid"),
        )
        monkeypatch.setattr("app.services.payment_providers.click.httpx.post", Mock(return_value=response))

        observation = provider.check_payment_status(payment.provider_payment_id)
        service = PaymentReadService(db_session, _FakePaymentManager(observation))
        result = service.get_payment_status(payment_id=payment.id)

        db_session.refresh(payment)
        assert result["status"] == payment.status == expected_status
        assert (payment.paid_at is not None) is (expected_status == "paid")
        assert observation.success is known_status
        if expected_status == "pending":
            assert payment.provider_data is None
        else:
            assert payment.provider_data == observation.provider_data
            assert payment.provider_data["amount"] == "15000.00"
            assert service.get_payment_status(payment_id=payment.id)["status"] == expected_status
        transitions = _provider_transitions(db_session, payment.id)
        if expected_status == "pending":
            assert transitions == []
        else:
            (transition,) = transitions
            assert transition.payload["new_status"] == expected_status

    def test_get_visit_payments_returns_formatted_items(self, db_session, test_visit):
        payment_1 = Payment(
            visit_id=test_visit.id,
            amount=10_000.0,
            currency="UZS",
            method="cash",
            status="paid",
        )
        payment_2 = Payment(
            visit_id=test_visit.id,
            amount=5_000.0,
            currency="UZS",
            method="card",
            status="pending",
        )
        db_session.add(payment_1)
        db_session.add(payment_2)
        db_session.commit()

        service = PaymentReadService(db_session)
        result = service.get_visit_payments(visit_id=test_visit.id)

        assert result["total"] == 2
        returned_ids = {item["payment_id"] for item in result["payments"]}
        assert returned_ids == {payment_1.id, payment_2.id}

    def test_generate_receipt_not_found(self, db_session):
        service = PaymentReadService(db_session)

        with pytest.raises(PaymentReadDomainError) as exc_info:
            service.generate_receipt(payment_id=999999, format_type="pdf")

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Платеж не найден"

    def test_generate_receipt_success(self, db_session, test_visit):
        payment = Payment(
            visit_id=test_visit.id,
            amount=8_000.0,
            currency="UZS",
            method="cash",
            status="paid",
        )
        db_session.add(payment)
        db_session.commit()
        db_session.refresh(payment)

        service = PaymentReadService(db_session)
        result = service.generate_receipt(payment_id=payment.id, format_type="pdf")

        assert result["success"] is True
        assert result["receipt_data"]["payment_id"] == payment.id
        assert result["format"] == "pdf"

    def test_build_receipt_content_allows_missing_provider(self, db_session, test_visit):
        payment = Payment(
            visit_id=test_visit.id,
            amount=8_000.0,
            currency="UZS",
            method="cash",
            status="paid",
            provider=None,
        )
        db_session.add(payment)
        db_session.commit()
        db_session.refresh(payment)

        service = PaymentReadService(db_session)
        content = service.build_receipt_content(payment_id=payment.id)

        assert f"Номер платежа: {payment.id}" in content
        assert "Провайдер: —" in content

    def test_build_receipt_pdf_returns_pdf_bytes(self, db_session, test_visit):
        payment = Payment(
            visit_id=test_visit.id,
            amount=8_000.0,
            currency="UZS",
            method="cash",
            status="paid",
        )
        db_session.add(payment)
        db_session.commit()
        db_session.refresh(payment)

        service = PaymentReadService(db_session)
        pdf_bytes = service.build_receipt_pdf(payment_id=payment.id)

        assert pdf_bytes.startswith(b"%PDF")
        assert len(pdf_bytes) > 500

    @pytest.mark.parametrize(
        "zone,paid_at,note,expected_time,show_note",
        [
            ("Asia/Tashkent", datetime(2026, 12, 28, 8, 7, tzinfo=UTC),
             "Grouped cashier payment", "28.12.2026 13:07 (Asia/Tashkent, UTC+05:00)", False),
            ("Asia/Kathmandu", None, "Grouped cashier payment — SYNTHETIC",
             "29.12.2026 01:05 (Asia/Kathmandu, UTC+05:45)", True),
        ],
    )
    def test_pdf_uses_clinic_time_and_omits_only_the_default_group_note(
        self, db_session, test_visit, monkeypatch, zone, paid_at, note, expected_time, show_note,
    ):
        from reportlab.pdfgen import canvas

        setting = db_session.query(ClinicSettings).filter_by(key="timezone").one_or_none()
        if setting is None:
            setting = ClinicSettings(key="timezone")
            db_session.add(setting)
        setting.value, setting.category = zone, "queue"
        payment = Payment(
            visit_id=test_visit.id, amount=Decimal("50000"), currency="UZS", method="card",
            status="paid", paid_at=paid_at, created_at=datetime(2026, 12, 28, 19, 20, tzinfo=UTC),
            note=note,
        )
        db_session.add(payment)
        db_session.commit()
        lines = []
        draw = canvas.Canvas.drawString

        def record_draw(instance, x, y, text, *args, **kwargs):
            lines.append(text)
            return draw(instance, x, y, text, *args, **kwargs)

        monkeypatch.setattr(canvas.Canvas, "drawString", record_draw)
        service = PaymentReadService(db_session)
        assert service.build_receipt_pdf(payment_id=payment.id).startswith(b"%PDF")
        assert f"Дата: {expected_time}" in lines
        assert [line for line in lines if line.startswith("Примечание:")] == (
            [f"Примечание: {note}"] if show_note else []
        )
        assert payment.note == note


    def test_pdf_receipts_for_partial_payments_keep_individual_amounts(
        self, db_session, test_visit, test_service, monkeypatch,
    ):
        """Each receipt records its own collection, not the visit or paid-to-date total."""
        from reportlab.pdfgen import canvas

        # The standard fixture is an isolated temporary SQLite database.
        assert db_session.get_bind().dialect.name == "sqlite"
        test_visit.status = "open"
        line = VisitService(
            visit_id=test_visit.id,
            service_id=test_service.id,
            name="SYNTHETIC receipt service",
            qty=2,
            price=Decimal("50000.00"),
            currency="UZS",
        )
        first = Payment(
            visit_id=test_visit.id, amount=Decimal("30000.25"), currency="UZS",
            method="cash", status="paid", receipt_no="SYNTHETIC-PARTIAL-1",
        )
        second = Payment(
            visit_id=test_visit.id, amount=Decimal("20000.75"), currency="UZS",
            method="cash", status="paid", receipt_no="SYNTHETIC-PARTIAL-2",
        )
        db_session.add_all([line, first, second])
        db_session.commit()
        visit_id, first_id, second_id = test_visit.id, first.id, second.id
        db_session.expire_all()
        visit_lines = db_session.scalars(
            select(VisitService).where(VisitService.visit_id == visit_id)
        ).all()
        payments = db_session.scalars(
            select(Payment).where(Payment.visit_id == visit_id).order_by(Payment.id)
        ).all()
        assert first_id != second_id
        assert sum(item.price * item.qty for item in visit_lines) == Decimal("100000.00")
        assert sum(item.amount for item in payments) == Decimal("50001.00")
        assert [item.amount for item in payments] == [Decimal("30000.25"), Decimal("20000.75")]

        provider = Mock(side_effect=AssertionError("stored receipt must not call a provider"))
        service = PaymentReadService(db_session, provider)
        lines = []
        original_draw = canvas.Canvas.drawString

        def record_draw(instance, x, y, text, *args, **kwargs):
            lines.append(text)
            return original_draw(instance, x, y, text, *args, **kwargs)

        monkeypatch.setattr(canvas.Canvas, "drawString", record_draw)
        for payment_id, receipt_no, expected in [
            (first_id, "SYNTHETIC-PARTIAL-1", "30 000.25"),
            (second_id, "SYNTHETIC-PARTIAL-2", "20 000.75"),
        ]:
            lines.clear()
            pdf_bytes = service.build_receipt_pdf(payment_id=payment_id)
            assert pdf_bytes.startswith(b"%PDF") and len(pdf_bytes) > 500
            assert [text for text in lines if text.startswith("Сумма: ")] == [
                f"Сумма: {expected} UZS"
            ]
            assert [text for text in lines if text.startswith("Номер чека: ")] == [
                f"Номер чека: {receipt_no}"
            ]
            assert f"Визит ID: {visit_id}" in lines
            assert "Сумма: 100 000.00 UZS" not in lines
            assert "Сумма: 50 001.00 UZS" not in lines
            content = service.build_receipt_content(payment_id=payment_id)
            assert [text for text in content.splitlines() if text.startswith("Сумма: ")] == [
                f"Сумма: {expected} UZS"
            ]
            assert f"Номер платежа: {payment_id}" in content
        assert provider.mock_calls == []

    def test_receipt_keeps_recorded_amount_and_currency_after_catalog_change(
        self, db_session, test_visit, test_service, monkeypatch,
    ):
        """Changing a catalog entry cannot reprice an already recorded receipt."""
        from reportlab.pdfgen import canvas

        # The existing test fixture creates an isolated temporary SQLite file.
        assert db_session.get_bind().dialect.name == "sqlite"
        test_visit.status = "open"
        test_service.price = Decimal("25000.00")
        test_service.currency = "UZS"
        line = VisitService(
            visit_id=test_visit.id, service_id=test_service.id,
            name="SYNTHETIC catalog receipt", qty=2,
            price=Decimal("25000.00"), currency="UZS",
        )
        payment = Payment(
            visit_id=test_visit.id, amount=Decimal("12345.67"), currency="UZS",
            method="cash", status="paid", receipt_no="SYNTHETIC-CATALOG-RECEIPT",
        )
        db_session.add_all([line, payment])
        db_session.commit()
        visit_id, line_id, payment_id = test_visit.id, line.id, payment.id
        db_session.expire_all()

        provider = Mock(side_effect=AssertionError("stored receipt must not call a provider"))
        service = PaymentReadService(db_session, provider)
        rendered_lines = []
        original_draw = canvas.Canvas.drawString

        def record_draw(instance, x, y, text, *args, **kwargs):
            rendered_lines.append(text)
            return original_draw(instance, x, y, text, *args, **kwargs)

        monkeypatch.setattr(canvas.Canvas, "drawString", record_draw)

        def render_receipt():
            rendered_lines.clear()
            pdf = service.build_receipt_pdf(payment_id=payment_id)
            assert pdf.startswith(b"%PDF") and len(pdf) > 500
            assert [text for text in rendered_lines if text.startswith("Сумма: ")] == [
                "Сумма: 12 345.67 UZS"
            ]
            assert "Номер чека: SYNTHETIC-CATALOG-RECEIPT" in rendered_lines
            assert f"Визит ID: {visit_id}" in rendered_lines
            content = service.build_receipt_content(payment_id=payment_id)
            assert [text for text in content.splitlines() if text.startswith("Сумма: ")] == [
                "Сумма: 12 345.67 UZS"
            ]
            assert f"Номер платежа: {payment_id}" in content
            return list(rendered_lines), content

        before = render_receipt()
        # This is a synthetic catalog edit, not a request to update a real
        # service, and deliberately does not call catalog or payment commands.
        test_service.price = Decimal("40.00")
        test_service.currency = "USD"
        db_session.commit()
        db_session.expire_all()
        assert (test_service.price, test_service.currency) == (Decimal("40.00"), "USD")
        fixed_line = db_session.get(VisitService, line_id)
        fixed_payment = db_session.get(Payment, payment_id)
        assert (fixed_line.price, fixed_line.qty, fixed_line.currency) == (
            Decimal("25000.00"), 2, "UZS"
        )
        assert (fixed_payment.amount, fixed_payment.currency) == (
            Decimal("12345.67"), "UZS"
        )

        after = render_receipt()
        assert after == before
        assert "Сумма: 40.00 USD" not in rendered_lines
        assert "Сумма: 50 000.00 UZS" not in rendered_lines
        assert provider.mock_calls == []

    @pytest.mark.parametrize("currency,label", [
        ("USD", "USD"), ("UZS", "UZS"), (None, "валюта не указана"), ("usd", "валюта не указана"),
    ])
    def test_pdf_uses_payment_currency_and_exact_cents_for_refund(
        self, db_session, test_visit, monkeypatch, currency, label,
    ):
        from reportlab.pdfgen import canvas

        payment = Payment(visit_id=test_visit.id, amount=Decimal("10.25"), currency="USD", method="cash",
                          status="paid", refunded_amount=Decimal("1.75"))
        db_session.add(payment)
        db_session.commit()
        service = PaymentReadService(db_session)
        context = service._load_receipt_context(payment_id=payment.id)
        context["payment"].currency = currency
        monkeypatch.setattr(service, "_load_receipt_context", lambda **_: context)
        lines = []
        original_draw = canvas.Canvas.drawString

        def record_draw(instance, x, y, text, *args, **kwargs):
            lines.append(text)
            return original_draw(instance, x, y, text, *args, **kwargs)

        monkeypatch.setattr(canvas.Canvas, "drawString", record_draw)
        assert service.build_receipt_pdf(payment_id=payment.id).startswith(b"%PDF")
        assert f"Сумма: 10.25 {label}" in lines
        assert f"Возврат: 1.75 {label}" in lines
        assert f"Сумма: 10.25 {label}" in service.build_receipt_content(payment_id=payment.id)

    @pytest.mark.parametrize("amount", ["NaN", "1.001"])
    def test_receipt_rejects_amounts_that_cannot_be_rendered_exactly(self, amount):
        with pytest.raises(PaymentReadDomainError) as error:
            PaymentReadService._format_amount(Decimal(amount))
        assert error.value.status_code == 409

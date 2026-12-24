"""Render the files shipped with the backend. No printer, database or user data."""
from datetime import datetime
from hashlib import sha256
from types import SimpleNamespace

import pytest

from app.services.pdf_service import PDFService
from app.services.print_svc import PrintService
from app.services.print_svc import _core


@pytest.fixture()
def document():
    when = datetime(2026, 12, 22, 9, 5)
    item = dict(name="SYNTHETIC-SERVICE", price=12000, quantity=1, total=12000, currency="UZS")
    return dict(
        clinic={"name": "SYNTHETIC-CLINIC"},
        patient={"full_name": "SYNTHETIC-<patient>", "birth_date": when},
        doctor={"full_name": "SYNTHETIC-DOCTOR"},
        visit={"date": when},
        certificate={"number": "SYNTHETIC-CERT", "issue_date": when},
        prescription={"date": when, "time": when, "medications": [{"name": "SYNTHETIC-RX"}]},
        lab_order={"number": "SYNTHETIC-LAB", "collection_date": when, "ready_date": when},
        lab_results=[{"parameter_name": "SYNTHETIC-FIELD", "value": "SYNTHETIC-VALUE"}],
        lab_doctor={}, lab_head={}, referring_doctor={},
        date=when, time=when, clinic_name="SYNTHETIC-CLINIC",
        doctor_name="SYNTHETIC-DOCTOR", queue_number=42, services=[item],
        payment=dict(number="SYNTHETIC-RECEIPT", date=when, time=when, services=[item],
                     discount=0, total=12000, method="cash", paid_amount=12000,
                     change=0, status="SYNTHETIC-STATUS"),
    )


@pytest.mark.parametrize(("name", "marker"), [
    ("lab_results_a4.j2", "SYNTHETIC-VALUE"),
    ("medical_certificate_a4.j2", "SYNTHETIC-CERT"),
    ("prescription_a5.j2", "SYNTHETIC-RX"),
])
def test_paper_templates_render_with_escaping(document, name, marker):
    service = PDFService()
    html = service.jinja_env.get_template(name).render(**document)
    assert marker in html and "SYNTHETIC-&lt;patient&gt;" in html
    assert "22.12.2026" in html
    assert "{%" not in html and "{{" not in html


@pytest.mark.parametrize(("name", "kind", "marker"), [
    ("ticket_escpos.j2", "ticket", "№   42"),
    ("payment_receipt_escpos.j2", "receipt", "12 000 UZS"),
])
def test_thermal_commands_and_data(document, name, kind, marker):
    service = PrintService(None)
    source = (PDFService().templates_dir / name).read_text(encoding="utf-8")
    template = SimpleNamespace(template_type=kind, template_content=source)
    document["clinic_name"] = "SYNTHETIC-\x1b@\x1dV\x00\r\nTEST"
    text = service._render_template(template, document)
    assert text.startswith("\x1b@\x1ba\x01")
    assert text.rstrip().endswith("\x1dV\x00")
    assert text.count("\x1b@") == text.count("\x1dV\x00") == 1
    assert marker in text and "SYNTHETIC-SERVICE" in text
    assert "22.12.2026" in text and "{{" not in text and "{%" not in text
    for encoding in ("utf-8", "cp866"):
        assert b"\x1b!\x08\x1b-\x01" in text.encode(encoding)


def test_custom_thermal_raw_is_preserved(document):
    template = SimpleNamespace(
        template_type="ticket", template_content="{% raw %}{{ queue_number }}{% endraw %}"
    )
    assert PrintService(None)._render_template(template, document) == "{{ queue_number }}"


def test_stock_replacement_requires_exact_kind_and_source(monkeypatch):
    legacy = "{% raw %}\n{{ queue_number }}\n{% endraw %}"
    key = ("ticket", sha256(legacy.encode()).hexdigest())
    monkeypatch.setitem(_core._LEGACY_PRINT_DEFAULTS, key, "ticket_escpos.j2")
    stock = SimpleNamespace(template_type="ticket", template_content=legacy.replace("\n", "\r\n"))
    expected = (PDFService().templates_dir / "ticket_escpos.j2").read_text(encoding="utf-8")
    assert _core._print_source(stock) == expected
    stock.template_type = "receipt"
    assert _core._print_source(stock) == stock.template_content
    stock.template_type = "ticket"
    stock.template_content += "custom"
    assert _core._print_source(stock) == stock.template_content


def test_receipt_prints_only_card_tail(document):
    document["payment"].update(method="card", card_last4="SYNTHETIC-private-0000\r\n")
    template = SimpleNamespace(
        template_type="receipt",
        template_content=(PDFService().templates_dir / "payment_receipt_escpos.j2").read_text(
            encoding="utf-8"
        ),
    )
    receipt = PrintService(None)._render_template(template, document)
    assert "**** **** **** 0000" in receipt
    assert "private" not in receipt
    assert "Наличные" not in receipt


def test_multi_service_ticket_separates_prices_and_names(document):
    document["services"] *= 2
    document.update(source="online", time_window="09:00")
    template = SimpleNamespace(
        template_type="ticket",
        template_content=(PDFService().templates_dir / "ticket_escpos.j2").read_text(
            encoding="utf-8"
        ),
    )
    text = PrintService(None)._render_template(template, document)
    assert "Онлайн запись" in text and "09:00" in text
    assert "12000 UZS\n- SYNTHETIC-SERVICE" in text


@pytest.mark.parametrize("renderer", ["file", "stored"])
def test_multiline_print_fields_escape_only_user_text(document, renderer):
    service = PDFService()
    name = "medical_certificate_a4.j2"
    document["certificate"]["recommendations"] = "SYNTHETIC-<one>\r\nSYNTHETIC-&two"
    if renderer == "file":
        html = service.jinja_env.get_template(name).render(**document)
    else:
        template = SimpleNamespace(
            template_type="medical_certificate",
            template_content=(service.templates_dir / name).read_text(encoding="utf-8"),
        )
        html = PrintService(None)._render_template(template, document)
    assert "SYNTHETIC-&lt;one&gt;<br>SYNTHETIC-&amp;two" in html


@pytest.mark.parametrize(("kind", "file"), [
    ("prescription", "prescription_a5.j2"),
    ("medical_certificate", "medical_certificate_a4.j2"),
    ("receipt", "payment_receipt_escpos.j2"),
])
def test_optional_print_api_fields(document, kind, file):
    # The prescription endpoint supplies no visit. The certificate accepts null.
    document.pop("visit")
    if kind == "medical_certificate":
        document["visit"] = None
    document["patient"].pop("birth_date")
    document["payment"].pop("date")
    document["payment"].pop("time")
    document["clinic"] = document["clinic_name"] = None
    source = (PDFService().templates_dir / file).read_text(encoding="utf-8")
    template = SimpleNamespace(template_type=kind, template_content=source)
    output = PrintService(None)._render_template(template, document)
    assert "SYNTHETIC-" in output and "none" not in output.lower().split()
    assert "22.12.2026" in output
    if kind == "receipt":
        assert "09:05:00" in output

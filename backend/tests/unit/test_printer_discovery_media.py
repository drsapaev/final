"""OS discovery must not pretend to measure or overwrite printer media."""

import asyncio

import pytest

from app.models.print_config import PrinterConfig
from app.services.print_service import PrintService


@pytest.mark.parametrize("system_name", ["Windows", "Unix"])
def test_new_thermal_media_stays_unknown(db_session, monkeypatch, system_name):
    service = PrintService(db_session)
    raw = {"Name": "SYNTHETIC Thermal XPrinter", "DriverName": "XPrinter"}

    async def discover():
        return [service._normalize_discovered_printer(raw, system_name=system_name)]

    monkeypatch.setattr(service, "discover_system_printers", discover)
    [printer] = asyncio.run(service.sync_system_printers())
    assert printer.printer_type == "ESC/POS"
    assert printer.paper_width is None
    assert printer.paper_height is None
    assert printer.connection_type == "local"


@pytest.mark.parametrize(
    "name,printer_type,width,height",
    [
        ("SYNTHETIC Thermal XPrinter", "ESC/POS", 80, 210),
        ("SYNTHETIC Thermal variable", "ESC/POS", 80, None),
        ("SYNTHETIC Office", "A4", 216, 279),
    ],
)
def test_sync_preserves_configured_dimensions(
    db_session, monkeypatch, name, printer_type, width, height
):
    printer = PrinterConfig(
        name=name,
        display_name=name,
        printer_type=printer_type,
        connection_type="local",
        device_path=name,
        encoding="utf-8",
        paper_width=width,
        paper_height=height,
        active=True,
    )
    db_session.add(printer)
    db_session.commit()
    printer_id = printer.id
    service = PrintService(db_session)

    async def discover():
        return [
            service._normalize_discovered_printer(
                {"Name": name, "DriverName": name, "Comment": "SYNTHETIC renamed"},
                system_name="Windows",
            )
        ]

    monkeypatch.setattr(service, "discover_system_printers", discover)
    for _ in range(2):
        [synced] = asyncio.run(service.sync_system_printers())
        assert synced.id == printer_id
        assert synced.display_name == "SYNTHETIC renamed"
        assert (synced.paper_width, synced.paper_height) == (width, height)


def test_new_standard_paper_defaults_are_unchanged(db_session):
    service = PrintService(db_session)
    assert service._infer_paper_size("A4") == (210, 297)
    assert service._infer_paper_size("A5") == (148, 210)

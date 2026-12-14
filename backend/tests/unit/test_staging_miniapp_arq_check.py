"""Tests for the protected Lab seed helper's bounded DB diagnostics."""

from __future__ import annotations

import importlib
import sys
from pathlib import Path

import pytest
from sqlalchemy.exc import ProgrammingError

REPO_ROOT = Path(__file__).resolve().parents[3]
HELPER_DIR = REPO_ROOT / "ops" / "scripts"
if str(HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(HELPER_DIR))

pytest.importorskip("arq")
HELPER = importlib.import_module("staging_miniapp_arq_check")


class FakePostgresError(Exception):
    sqlstate = "42P01"


def test_seed_diagnostic_reports_only_validated_driver_metadata() -> None:
    error = ProgrammingError(
        "SELECT patient_name FROM patients WHERE password = :secret",
        {"secret": "synthetic-secret-marker"},
        FakePostgresError("synthetic-secret-marker"),
    )

    result = HELPER._format_safe_seed_diagnostic(error, "seed_fixture")

    assert result == (
        "Staging check failed (ProgrammingError). seed_phase=seed_fixture. "
        "db_error=FakePostgresError. sqlstate=42P01."
    )
    assert "SELECT" not in result
    assert "patient_name" not in result
    assert "synthetic-secret-marker" not in result


def test_seed_diagnostic_rejects_unsafe_sqlstate_and_phase() -> None:
    class UnsafeStateError(Exception):
        sqlstate = "42P01 synthetic-secret-marker"

    error = ProgrammingError(
        "SELECT secret FROM patients",
        {"secret": "synthetic-secret-marker"},
        UnsafeStateError("synthetic-secret-marker"),
    )

    result = HELPER._format_safe_seed_diagnostic(
        error,
        "seed_fixture; synthetic-secret-marker",
    )

    assert result == (
        "Staging check failed (ProgrammingError). seed_phase=seed_unknown. "
        "db_error=UnsafeStateError. sqlstate=unknown."
    )
    assert "SELECT" not in result
    assert "synthetic-secret-marker" not in result


def test_non_database_seed_exception_does_not_emit_exception_text() -> None:
    error = RuntimeError("synthetic-secret-marker in a fake query")

    result = HELPER._format_safe_seed_diagnostic(error, "seed_commit")

    assert result == (
        "Staging check failed (RuntimeError). seed_phase=seed_commit. "
        "db_error=none. sqlstate=unknown."
    )
    assert "synthetic-secret-marker" not in result

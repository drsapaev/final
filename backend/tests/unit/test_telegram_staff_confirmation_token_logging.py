"""Staff confirmation logging must never contain Telegram chat IDs or token data."""

import logging
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy.exc import OperationalError

from app.repositories.telegram_staff_confirmation_token_repository import (
    TelegramStaffConfirmationTokenRepository,
)
from app.services.telegram_staff_confirmation_token_service import (
    TelegramStaffConfirmationTokenService,
)

CHAT_ID = -1009876543210
TOKEN_HASH = "SYNTHETIC-confirmation-hash"
OPERATION = "queue_call_or_skip_patient"
NOW = datetime(2026, 12, 22, tzinfo=UTC)
LOGGER = "app.services.telegram_staff_confirmation_token_service"


@pytest.fixture
def service():
    repository = Mock(spec=TelegramStaffConfirmationTokenRepository)
    repository.create.return_value = SimpleNamespace(
        staff_user_id=42,
        telegram_chat_id=CHAT_ID,
        operation_key=OPERATION,
        action_payload_hash="SYNTHETIC-action-hash",
        idempotency_key_hash=None,
        consumed_at=None,
        expires_at=NOW + timedelta(minutes=2),
        command_key="/skip",
        target_type="queue_entry",
        request_id="SYNTHETIC-request",
    )
    repository.get_by_token_hash.return_value = repository.create.return_value
    repository.consume_active.return_value = 1
    return TelegramStaffConfirmationTokenService(Mock(), repository), repository


def _kwargs():
    return {
        "token_hash": TOKEN_HASH,
        "staff_user_id": 42,
        "telegram_chat_id": CHAT_ID,
        "operation_key": OPERATION,
        "action_payload_hash": "SYNTHETIC-action-hash",
        "now": NOW,
    }


def _assert_safe_logs(caplog):
    logs = [record for record in caplog.records if record.name == LOGGER]
    assert logs
    for record in logs:
        assert str(CHAT_ID) not in record.getMessage()
        assert TOKEN_HASH not in record.getMessage()
        assert "SYNTHETIC-action-hash" not in record.getMessage()
        assert record.exc_info is None
    assert str(CHAT_ID) not in caplog.text
    assert TOKEN_HASH not in caplog.text
    assert "SYNTHETIC-action-hash" not in caplog.text


def test_issuance_logs_do_not_expose_chat_id(service, caplog):
    instance, repository = service
    with caplog.at_level(logging.INFO, logger=LOGGER):
        result = instance.issue_token(
            **_kwargs(), expires_at=NOW + timedelta(minutes=2)
        )
    assert result is repository.create.return_value
    assert repository.create.call_args.kwargs["telegram_chat_id"] == CHAT_ID
    repository.commit.assert_called_once()
    repository.rollback.assert_not_called()
    _assert_safe_logs(caplog)


def test_issuance_failure_omits_database_exception_parameters(service, caplog):
    instance, repository = service
    failure = OperationalError(
        "SYNTHETIC insert",
        {"telegram_chat_id": CHAT_ID, "token_hash": TOKEN_HASH},
        RuntimeError("SYNTHETIC insertion error"),
    )
    repository.create.side_effect = failure
    with (
        caplog.at_level(logging.INFO, logger=LOGGER),
        pytest.raises(OperationalError) as caught,
    ):
        instance.issue_token(**_kwargs(), expires_at=NOW + timedelta(minutes=2))
    assert caught.value is failure
    repository.rollback.assert_called_once()
    repository.commit.assert_not_called()
    _assert_safe_logs(caplog)
    assert "OperationalError" in caplog.text


def test_consumption_preserves_binding_and_single_use_without_chat_id_in_logs(
    service, caplog
):
    instance, repository = service
    with caplog.at_level(logging.INFO, logger=LOGGER):
        mismatch = instance.consume_for_confirmation(
            **{**_kwargs(), "telegram_chat_id": CHAT_ID - 1}
        )
        assert mismatch == {"valid": False, "reason": "token_binding_mismatch"}
        repository.consume_active.assert_not_called()
        result = instance.consume_for_confirmation(**_kwargs())
        assert result["valid"] is True
        assert result["single_use_enforced"] is True
        repository.create.return_value.consumed_at = NOW
        repeated = instance.consume_for_confirmation(**_kwargs())
        assert repeated["reason"] == "already_used"
    repository.consume_active.assert_called_once()
    assert repository.consume_active.call_args.kwargs["telegram_chat_id"] == CHAT_ID
    repository.commit.assert_called_once()
    _assert_safe_logs(caplog)

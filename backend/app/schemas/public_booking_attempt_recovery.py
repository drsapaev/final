"""Contracts for patient-owned short-lived booking recovery attempts."""

from __future__ import annotations

import json
from datetime import datetime
from enum import StrEnum
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.public_booking_request import (
    PublicBookingRequestCreate,
    PublicBookingRequestResubmit,
)


class PublicBookingAttemptOperation(StrEnum):
    CREATE_REQUEST = "create_request"
    CONFIRMED_APPOINTMENT = "confirmed_appointment"
    RESUBMIT_REQUEST = "resubmit_request"


class PublicBookingAttemptRecoveryCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    operation: PublicBookingAttemptOperation
    request_id: UUID | None = None
    idempotency_key: str = Field(min_length=1, max_length=128)
    request_body: str = Field(min_length=2, max_length=16384)

    @field_validator("request_body")
    @classmethod
    def request_body_is_bounded_json_object(cls, value: str) -> str:
        try:
            encoded = value.encode("utf-8")
        except UnicodeEncodeError as exc:
            raise ValueError("Request body must be valid UTF-8.") from exc
        if len(encoded) > 16384:
            raise ValueError("Request body exceeds the recovery limit.")
        try:
            parsed = json.loads(value)
        except (json.JSONDecodeError, UnicodeError) as exc:
            raise ValueError("Request body must be valid JSON.") from exc
        if not isinstance(parsed, dict):
            raise ValueError("Request body must be a JSON object.")
        return value

    @model_validator(mode="after")
    def operation_matches_body_and_request_id(self):
        is_resubmit = self.operation is PublicBookingAttemptOperation.RESUBMIT_REQUEST
        if is_resubmit != (self.request_id is not None):
            raise ValueError("Only a resubmit operation can include request_id.")
        payload = json.loads(self.request_body)
        if is_resubmit:
            PublicBookingRequestResubmit.model_validate(payload)
        else:
            PublicBookingRequestCreate.model_validate(payload)
        return self


class PublicBookingAttemptRecoveryOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    operation: PublicBookingAttemptOperation
    request_id: UUID | None
    idempotency_key: str
    request_body: str
    expires_at: datetime


class PublicBookingAttemptRecoveryErrorDetail(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: Literal[
        "booking_attempt_recovery_pending",
        "booking_attempt_recovery_conflict",
        "booking_attempt_recovery_not_found",
        "public_booking_unavailable",
    ]


class PublicBookingAttemptRecoveryErrorOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    detail: PublicBookingAttemptRecoveryErrorDetail

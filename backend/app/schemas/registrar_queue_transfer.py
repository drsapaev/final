"""Contracts for an explicit registrar transfer between doctor queues."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class QueueTransferRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_queue_id: int = Field(gt=0)
    source_queue_id: int | None = Field(default=None, gt=0)
    source_number: int | None = Field(default=None, gt=0)
    reason_code: Literal["doctor_replacement", "patient_request", "registration_error"] = "doctor_replacement"


class QueueTransferTarget(BaseModel):
    queue_id: int
    doctor_id: int
    doctor_name: str
    cabinet: str | None = None


class QueueTransferTargetsResponse(BaseModel):
    entry_id: int
    queue_id: int
    number: int
    doctor_id: int
    doctor_name: str
    cabinet: str | None = None
    queue_tag: str | None
    targets: list[QueueTransferTarget]


class QueueTransferResponse(BaseModel):
    entry_id: int
    source_queue_id: int
    target_queue_id: int
    source_doctor_id: int
    target_doctor_id: int
    source_number: int
    target_number: int

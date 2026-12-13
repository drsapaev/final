"""Contracts for an explicit registrar transfer between doctor queues."""

from pydantic import BaseModel, ConfigDict, Field


class QueueTransferRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_queue_id: int = Field(gt=0)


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

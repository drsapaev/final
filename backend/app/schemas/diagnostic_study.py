from datetime import date, datetime
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, PositiveInt


class Request(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Assignment(Request):
    queue_resource_id: PositiveInt
    doctor_id: PositiveInt
    active: bool


class Person(BaseModel):
    id: int
    name: str


class Room(Person):
    doctor_ids: list[int]


class Assignments(BaseModel):
    doctors: list[Person]
    rooms: list[Room]


class StudyService(Person):
    queue_tag: str
    price: Decimal
    currency: str


class Order(Request):
    source_visit_id: PositiveInt
    service_id: PositiveInt


class Referral(BaseModel):
    id: int
    status: Literal["pending", "confirmed"]


class Pending(Order):
    id: int
    patient_id: int
    patient_name: str
    service_name: str
    queue_tag: str
    price: Decimal
    currency: str
    visit_date: date
    queue_resource_id: int
    unavailable_reason: (
        Literal["service", "room", "release", "active_ticket"] | None
    ) = None


class Sign(Request):
    expected_version: int = Field(ge=0)
    conclusion: str = Field(min_length=1, max_length=20000)


class Version(Request):
    version: PositiveInt


class StudyContext(BaseModel):
    visit_id: int
    patient_id: int
    patient_name: str
    service_name: str
    version: int
    conclusion: str | None


class Study(StudyContext):
    execution_id: int


class Result(StudyContext):
    id: int
    source_visit_id: int
    signed_at: datetime
    acknowledged: bool
    # Only an imaging interpretation has a service execution and a Doctor.
    execution_id: int | None
    signed_by: int | None
    signed_by_user_id: int | None = None
    lab_order_id: int | None = None
    lab_report_id: int | None = None

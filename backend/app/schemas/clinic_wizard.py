"""The setup draft contains navigation and scope only, never live configuration."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

Key = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
]


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    selected: list[Key] = Field(max_length=500)

    @field_validator("selected")
    @classmethod
    def unique_keys(cls, keys: list[str]) -> list[str]:
        if len(set(keys)) != len(keys):
            raise ValueError("Duplicate queue profile")
        return keys


class WizardProgress(Selection):
    mode: Literal["new", "existing", "add"]
    step: int = Field(ge=1, le=6)


class WizardSave(WizardProgress):
    expected_version: int = Field(ge=0)


class StoredProgress(WizardProgress):
    version: int = Field(ge=0)


class Readiness(BaseModel):
    key: str
    title: str
    kind: Literal["doctor", "resource", "unresolved"]
    active: bool
    doctors: int
    resources: int
    nurses: int
    services: int
    bookable: int
    registration_ready: bool
    service_ready: bool
    result_ready: bool | None
    qr_ready: bool
    issues: list[str]
    service_issues: dict[str, list[str]] = Field(default_factory=dict)


class Check(BaseModel):
    code: str
    status: Literal["ok", "warning", "blocked"]
    count: int


class ClinicInfo(BaseModel):
    name: str
    timezone: str
    currency: str


class NameCandidate(BaseModel):
    doctor_id: int
    user_id: int
    username: str
    name: str
    specialty: str


class WizardState(StoredProgress):
    names: list[NameCandidate]
    profiles: list[Readiness]
    clinic: ClinicInfo
    tabs_mode: str
    checks: list[Check]


class WizardPreview(BaseModel):
    ready: bool
    profiles: list[Readiness]
    service_count: int
    bookable_count: int

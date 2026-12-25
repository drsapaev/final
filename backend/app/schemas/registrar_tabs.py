"""Typed configuration for internal Registrar tabs; never queue ownership."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class RegistrarTabInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_kind: Literal["profile", "doctor"]
    target_id: int = Field(gt=0, strict=True)
    # A doctor can be explicitly nested under one profile. Profiles cannot
    # themselves have a parent. None leaves the doctor on the first level.
    parent_profile_id: int | None = Field(default=None, gt=0, strict=True)
    title: str | None = Field(default=None, max_length=100)
    visible: bool = Field(default=True, strict=True)

    @field_validator("title")
    @classmethod
    def normalize_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        if not value:
            return None
        if any(ord(char) < 32 for char in value):
            raise ValueError("Tab titles cannot contain control characters")
        return value

    @model_validator(mode="after")
    def profile_cannot_have_a_parent(self) -> RegistrarTabInput:
        if self.target_kind == "profile" and self.parent_profile_id is not None:
            raise ValueError("A profile tab cannot have a parent")
        return self


class RegistrarTabsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(ge=0, strict=True)
    # Optional for old clients; service keeps the stored value when omitted.
    layout: Literal["one_level", "two_level"] | None = None
    tabs: list[RegistrarTabInput] = Field(max_length=200)
    reason: Literal["configure_registrar_tabs"]

    @model_validator(mode="after")
    def unique_targets(self) -> RegistrarTabsUpdate:
        targets = [(tab.target_kind, tab.target_id) for tab in self.tabs]
        if len(set(targets)) != len(targets):
            raise ValueError("Each profile or doctor can appear only once")
        profile_ids = {
            tab.target_id for tab in self.tabs if tab.target_kind == "profile"
        }
        if any(
            tab.parent_profile_id is not None
            and tab.parent_profile_id not in profile_ids
            for tab in self.tabs
        ):
            raise ValueError("A doctor parent must be a configured profile")
        return self


class StoredRegistrarTabs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(gt=0, strict=True)
    layout: Literal["one_level", "two_level"] = "one_level"
    tabs: list[RegistrarTabInput] = Field(max_length=200)

    @model_validator(mode="after")
    def unique_targets(self) -> StoredRegistrarTabs:
        targets = [(tab.target_kind, tab.target_id) for tab in self.tabs]
        if len(set(targets)) != len(targets):
            raise ValueError("Duplicate configured target")
        profile_ids = {
            tab.target_id for tab in self.tabs if tab.target_kind == "profile"
        }
        if any(
            tab.parent_profile_id is not None
            and tab.parent_profile_id not in profile_ids
            for tab in self.tabs
        ):
            raise ValueError("A doctor parent must be a configured profile")
        return self


class ResolvedRegistrarTab(BaseModel):
    target_kind: Literal["profile", "doctor"]
    target_id: int
    parent_profile_id: int | None = None
    custom_title: str | None
    title: str
    title_ru: str | None
    profile_key: str | None
    queue_tags: list[str]
    icon: str | None
    color: str | None
    visible: bool
    available: bool
    reason_code: Literal["missing_target", "inactive_target"] | None


class RegistrarProfileFilter(BaseModel):
    """Historical deep-link filter metadata; does not create a visible tab."""

    key: str
    queue_tags: list[str]
    title: str
    title_ru: str | None


class RegistrarTabsOut(BaseModel):
    mode: Literal["legacy", "configured"]
    version: int
    layout: Literal["one_level", "two_level"] = "one_level"
    tabs: list[ResolvedRegistrarTab]
    profile_filters: list[RegistrarProfileFilter]


class AdminRegistrarTabsOut(RegistrarTabsOut):
    options: list[ResolvedRegistrarTab]


class RegistrarTabsErrorDetail(BaseModel):
    code: str


class RegistrarTabsErrorResponse(BaseModel):
    detail: RegistrarTabsErrorDetail


class RegistrarTabsValidationResponse(BaseModel):
    # Business validation uses a safe code object, while FastAPI's request
    # validation uses an array of location/message/type error objects.
    detail: RegistrarTabsErrorDetail | list[dict[str, Any]]

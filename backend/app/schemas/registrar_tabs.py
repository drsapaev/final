"""Typed configuration for internal Registrar tabs; never queue ownership."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class RegistrarTabInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_kind: Literal["profile", "doctor"]
    target_id: int = Field(gt=0, strict=True)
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


TabsLayout = Literal["one_level", "two_level"]


class _TabList(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tabs: list[RegistrarTabInput] = Field(max_length=200)

    @model_validator(mode="after")
    def validate_targets(self) -> _TabList:
        targets = {(tab.target_kind, tab.target_id) for tab in self.tabs}
        if len(targets) != len(self.tabs):
            raise ValueError("Each profile or doctor can appear only once")
        for tab in self.tabs:
            if tab.parent_profile_id is not None and (
                tab.target_kind != "doctor"
                or ("profile", tab.parent_profile_id) not in targets
            ):
                raise ValueError("Only doctors may link to a configured profile")
        return self


class RegistrarTabsUpdate(_TabList):
    expected_version: int = Field(ge=0, strict=True)
    # Omission preserves storage; avoid advertising a client-side default.
    layout: TabsLayout = Field(default_factory=lambda: "one_level")
    reason: Literal["configure_registrar_tabs"]


class StoredRegistrarTabs(_TabList):
    version: int = Field(gt=0, strict=True)
    layout: TabsLayout = "one_level"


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
    layout: TabsLayout
    version: int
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

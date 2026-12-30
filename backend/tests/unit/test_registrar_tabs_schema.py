"""Validation of the internal Registrar tab registry command."""

import pytest
from pydantic import ValidationError

from app.schemas.registrar_tabs import (
    RegistrarTabInput,
    RegistrarTabsUpdate,
    StoredRegistrarTabs,
)


def _payload(tabs=None, **overrides):
    return {
        "expected_version": 0,
        "tabs": tabs or [],
        "reason": "configure_registrar_tabs",
        **overrides,
    }


@pytest.mark.parametrize("target_id", [0, -1, True, "1"])
def test_target_identity_requires_a_positive_integer(target_id):
    with pytest.raises(ValidationError):
        RegistrarTabInput(target_kind="doctor", target_id=target_id)


def test_duplicate_typed_target_is_rejected_but_axes_may_share_numeric_id():
    with pytest.raises(ValidationError):
        RegistrarTabsUpdate.model_validate(
            _payload(
                [
                    {"target_kind": "doctor", "target_id": 1},
                    {"target_kind": "doctor", "target_id": 1},
                ]
            )
        )
    accepted = RegistrarTabsUpdate.model_validate(
        _payload(
            [
                {"target_kind": "profile", "target_id": 1},
                {"target_kind": "doctor", "target_id": 1},
            ]
        )
    )
    assert len(accepted.tabs) == 2


@pytest.mark.parametrize(
    "overrides",
    [
        {"expected_version": -1},
        {"expected_version": True},
        {"reason": "other"},
        {"extra": True},
    ],
)
def test_command_rejects_invalid_version_reason_or_unknown_fields(overrides):
    with pytest.raises(ValidationError):
        RegistrarTabsUpdate.model_validate(_payload(**overrides))


def test_saved_empty_list_is_explicit_and_not_replaced_by_defaults():
    command = RegistrarTabsUpdate.model_validate(_payload())
    assert command.tabs == []
    assert command.expected_version == 0


def test_title_normalization_and_control_character_rejection():
    tab = RegistrarTabInput(
        target_kind="profile", target_id=1, title="  SYNTHETIC label  "
    )
    assert tab.title == "SYNTHETIC label"
    assert (
        RegistrarTabInput(target_kind="doctor", target_id=1, title="  ").title is None
    )
    with pytest.raises(ValidationError):
        RegistrarTabInput(target_kind="doctor", target_id=1, title="invalid\nlabel")


def test_tab_limit_and_unknown_target_kind_are_rejected():
    with pytest.raises(ValidationError):
        RegistrarTabsUpdate.model_validate(
            _payload(
                [
                    {"target_kind": "doctor", "target_id": number}
                    for number in range(1, 202)
                ]
            )
        )
    with pytest.raises(ValidationError):
        RegistrarTabInput(target_kind="resource", target_id=1)


@pytest.mark.parametrize("layout", ["one_level", "two_level"])
def test_command_and_storage_share_typed_link_validation(layout):
    tabs = [
        {"target_kind": "profile", "target_id": 3},
        {"target_kind": "doctor", "target_id": 3, "parent_profile_id": 3},
    ]
    saved = StoredRegistrarTabs.model_validate(
        {"version": 7, "layout": layout, "tabs": tabs}
    )
    assert saved.tabs[1].parent_profile_id == 3
    assert saved.layout == layout
    command = RegistrarTabsUpdate.model_validate(_payload(tabs, layout=layout))
    assert command.layout == layout
    assert command.tabs[1].parent_profile_id == 3


def test_omission_and_explicit_detach_remain_distinct():
    doctor = {"target_kind": "doctor", "target_id": 3}
    omitted = RegistrarTabsUpdate.model_validate(_payload([doctor]))
    clear = RegistrarTabsUpdate.model_validate(
        _payload([{**doctor, "parent_profile_id": None}])
    )
    assert "layout" not in omitted.model_fields_set
    assert "parent_profile_id" not in omitted.tabs[0].model_fields_set
    assert "parent_profile_id" in clear.tabs[0].model_fields_set
    with pytest.raises(ValidationError):
        RegistrarTabsUpdate.model_validate(_payload(layout=None))


@pytest.mark.parametrize(
    "change",
    [
        {"parent_profile_id": 8},
        {"parent_profile_id": "3"},
        {"parent_profile_id": True},
        {"parent_profile_id": 0},
        {"parent_profile_id": 3, "target_kind": "profile"},
        {"unknown_setting": True},
    ],
)
def test_storage_rejects_invalid_link_or_unknown_field(change):
    with pytest.raises(ValidationError):
        StoredRegistrarTabs.model_validate(
            {
                "version": 2,
                "layout": "two_level",
                "tabs": [
                    {"target_kind": "profile", "target_id": 3},
                    {"target_kind": "doctor", "target_id": 8, **change},
                ],
            }
        )


def test_storage_defaults_do_not_upgrade_legacy_json():
    legacy = {"version": 1, "tabs": [{"target_kind": "doctor", "target_id": 3}]}
    stored = StoredRegistrarTabs.model_validate(legacy)
    assert stored.layout == "one_level"
    assert stored.model_dump(mode="json", exclude_unset=True) == legacy
    with pytest.raises(ValidationError):
        StoredRegistrarTabs.model_validate({**legacy, "layout": "unknown"})


def test_visibility_requires_boolean_and_target_fields_are_closed():
    with pytest.raises(ValidationError):
        RegistrarTabInput(target_kind="profile", target_id=1, visible="false")
    with pytest.raises(ValidationError):
        RegistrarTabInput(target_kind="profile", target_id=1, queue_tags=["synthetic"])

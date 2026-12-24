"""Test the offline profile guards without loading DLLs or requiring a system database."""
import hashlib
from types import SimpleNamespace

import pytest

from app import windows_native as native


@pytest.mark.parametrize("platform", ["win32", "win-arm64", "win-amd64"])
def test_profile_requires_matching_interpreter_architecture(monkeypatch, platform):
    interpreter = SimpleNamespace(
        platform="win32",
        prefix="venv",
        base_prefix="base",
        version_info=(3, 11, 9),
        implementation=SimpleNamespace(name="cpython"),
    )
    monkeypatch.setattr(native, "sys", interpreter)
    monkeypatch.setattr(native, "sysconfig", SimpleNamespace(get_platform=lambda: platform))
    if platform == "win-amd64":
        native._check_platform()
    else:
        with pytest.raises(RuntimeError, match="Windows x64"):
            native._check_platform()


@pytest.fixture
def profile(tmp_path, monkeypatch):
    root = tmp_path / "clinic-native"
    monkeypatch.setattr(native, "sys", SimpleNamespace(platform="win32", prefix=str(tmp_path)))
    monkeypatch.setattr(native, "_check_platform", lambda: None)
    monkeypatch.setenv("WINDIR", str(tmp_path / "Synthetic & Fonts"))
    return root


def test_no_profile_keeps_existing_startup(profile):
    assert native.configure() is False


def test_broken_profile_never_falls_back_to_system_libraries(profile):
    profile.mkdir()
    with pytest.raises(FileNotFoundError):
        native.configure()


def test_invalid_archive_is_not_installed(profile):
    (profile.parent / native._PRINT).write_bytes(b"SYNTHETIC-invalid")
    with pytest.raises(RuntimeError, match="Unrecognized archive"):
        native.prepare(profile.parent)
    assert not profile.exists()


def test_existing_profile_is_never_overwritten(profile):
    profile.mkdir()
    with pytest.raises(FileExistsError):
        native.prepare(profile.parent)
    assert profile.is_dir()


@pytest.mark.parametrize("change", ["modify", "extra", "delete", "fonts", "subdir"])
def test_tampered_profile_fails_before_loading_libraries(profile, monkeypatch, change):
    binary = profile / "bin"
    binary.mkdir(parents=True)
    (profile / "cache").mkdir()
    conf = profile / "fonts.conf"
    conf.write_bytes(native._fonts(profile))
    assert b"&amp;" in conf.read_bytes()
    lib = binary / "example.dll"
    lib.write_bytes(b"SYNTHETIC")
    row = f"{lib.name}:{hashlib.sha256(lib.read_bytes()).hexdigest()}\n"
    monkeypatch.setattr(native, "_PAYLOAD", hashlib.sha256(row.encode()).hexdigest())
    native._verify(profile, profile)

    if change == "modify":
        lib.write_bytes(b"changed")
    elif change == "extra":
        (binary / "unlisted.dll").write_bytes(b"extra")
    elif change == "delete":
        lib.unlink()
    elif change == "fonts":
        conf.write_bytes(b"invalid")
    else:
        (binary / "unexpected").mkdir()
    with pytest.raises(RuntimeError, match="integrity|configuration|Unexpected directory"):
        native.configure()


def test_no_activation_outside_windows(monkeypatch):
    monkeypatch.setattr(native, "sys", SimpleNamespace(platform="linux", prefix="/synthetic"))
    assert native.configure() is False

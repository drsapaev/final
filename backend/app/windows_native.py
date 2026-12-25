"""Offline Windows runtime for a dedicated backend venv. See WINDOWS_BACKEND_NATIVE.md."""
from __future__ import annotations

import argparse
import ctypes
import hashlib
import io
import os
import stat
import sys
import sysconfig
import tempfile
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

# Only these upstream releases are accepted. Never execute bundled installers
# or install the standalone wheel over the project's pinned python-magic.
_PRINT = "weasyprint-windows-onedir.zip"
_MAGIC = "python_magic_standalone-0.4.29-py2.py3-none-win_amd64.whl"
_SOURCES = {
    _PRINT: "ab1151f210b4e6bb7aa7a79e91a67e8ddb760094c107bfda55241b6aaefe7d53",
    _MAGIC: "ee9767392b66d0d63bc2ec6c79930308585f5b5bcb7f749eb7b68fa1e5bbdfc2",
}
# sha256 of sorted "filename:sha256\n" pairs. Covers the two shared DLLs
# once and rejects missing, modified and extra files in the DLL directory.
_PAYLOAD = "5b04625ab1bbb68533dbd8cb3fc9adf41c37f961dfefa4766c9511f1a14c8d8a"
_PRINT_LIBS = (
    "libbrotlicommon.dll libbrotlidec.dll libbz2-1.dll libdatrie-1.dll libexpat-1.dll "
    "libffi-8.dll libfontconfig-1.dll libfreetype-6.dll libfribidi-0.dll libgcc_s_seh-1.dll "
    "libgio-2.0-0.dll libglib-2.0-0.dll libgmodule-2.0-0.dll libgobject-2.0-0.dll "
    "libgraphite2.dll libharfbuzz-0.dll libharfbuzz-subset-0.dll libiconv-2.dll "
    "libintl-8.dll libpango-1.0-0.dll libpangoft2-1.0-0.dll libpcre2-8-0.dll "
    "libpng16-16.dll libstdc++-6.dll libthai-0.dll libwinpthread-1.dll zlib1.dll"
).split()
_MAGIC_FILES = ("libmagic-1.dll", "libsystre-0.dll", "libtre-5.dll", "magic.mgc")
_PG = Path(r"C:\Program Files\PostgreSQL\17\bin")
_HANDLES: list[object] = []


def _profile() -> Path:
    return Path(sys.prefix) / "clinic-native"


def _check_platform() -> None:
    if (
        sys.platform != "win32"
        or sys.prefix == sys.base_prefix
        or sys.implementation.name != "cpython"
        or sys.version_info[:2] != (3, 11)
        or sysconfig.get_platform() != "win-amd64"
    ):
        raise RuntimeError("Requires a dedicated Windows x64 CPython 3.11 venv")


def _fonts(root: Path) -> bytes:
    fonts = escape((Path(os.environ["WINDIR"]) / "Fonts").as_posix())
    cache = escape((root / "cache").as_posix())
    return (
        '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">\n'
        f"<fontconfig><dir>{fonts}</dir><cachedir>{cache}</cachedir></fontconfig>"
    ).encode()


def _reject_link(path: Path) -> None:
    entry = path.lstat()
    if stat.S_ISLNK(entry.st_mode) or (
        getattr(entry, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise RuntimeError("Unexpected link in Windows runtime")


def _verify(root: Path, final: Path) -> None:
    for item in (root, root / "bin", root / "cache", root / "fonts.conf"):
        _reject_link(item)
    if not (root / "cache").is_dir() or (root / "fonts.conf").read_bytes() != _fonts(final):
        raise RuntimeError("Invalid Windows font configuration")
    digest = hashlib.sha256()
    for file in sorted((root / "bin").iterdir(), key=lambda p: p.name):
        _reject_link(file)
        if not file.is_file():
            raise RuntimeError("Unexpected directory in Windows runtime")
        with file.open("rb") as stream:
            value = hashlib.file_digest(stream, "sha256").hexdigest()
        digest.update(f"{file.name}:{value}\n".encode())
    if digest.hexdigest() != _PAYLOAD:
        raise RuntimeError("Windows runtime integrity check failed")


def prepare(source: Path) -> None:
    """Install once from local archives, publishing only the verified directory."""
    _check_platform()
    final = _profile()
    if os.path.lexists(final):
        raise FileExistsError("Runtime already exists; use a fresh venv")
    with tempfile.TemporaryDirectory(dir=sys.prefix) as tmp:
        stage = Path(tmp) / "profile"
        (stage / "bin").mkdir(parents=True)
        (stage / "cache").mkdir()
        (stage / "fonts.conf").write_bytes(_fonts(final))
        for archive, prefix, files in (
            (_PRINT, "onedir/weasyprint/_internal/", _PRINT_LIBS),
            (_MAGIC, "magic/", _MAGIC_FILES),
        ):
            payload = (source / archive).read_bytes()
            if hashlib.sha256(payload).hexdigest() != _SOURCES[archive]:
                raise RuntimeError(f"Unrecognized archive: {archive}")
            with zipfile.ZipFile(io.BytesIO(payload)) as z:
                for name in files:
                    (stage / "bin" / name).write_bytes(z.read(prefix + name))
        _verify(stage, final)
        stage.rename(final)


def _verify_loaded(name: str, expected: Path) -> None:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
    kernel.GetModuleHandleW.restype = ctypes.c_void_p
    kernel.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_ulong]
    handle = kernel.GetModuleHandleW(name)
    buf = ctypes.create_unicode_buffer(4096)
    count = kernel.GetModuleFileNameW(handle, buf, len(buf)) if handle else 0
    if not 0 < count < len(buf) or Path(buf.value).resolve() != (expected / name).resolve():
        raise RuntimeError(f"Unexpected Windows module origin: {name}")


def configure() -> bool:
    """Called before importing app.main. Unprovisioned venvs keep the old startup."""
    root = _profile()
    if sys.platform != "win32":
        return False
    try:
        root.lstat()
    except FileNotFoundError:
        return False
    _check_platform()
    _verify(root, root)
    dll = root / "bin"
    if not (_PG / "libpq.dll").is_file():
        raise RuntimeError("PostgreSQL 17 client is missing")
    if not _HANDLES:
        # The PostgreSQL copy lacks the time64 symbols required by Pango.
        # Load the verified common dependency before either consumer.
        _HANDLES.append(ctypes.WinDLL(str(dll / "libwinpthread-1.dll")))
        _HANDLES.append(os.add_dll_directory(str(dll)))
        os.environ["PATH"] = os.pathsep.join((str(_PG), str(dll), os.environ.get("PATH", "")))
    _verify_loaded("libwinpthread-1.dll", dll)
    os.environ.update(
        PSYCOPG_IMPL="python", MAGIC=str(dll / "magic.mgc"),
        WEASYPRINT_DLL_DIRECTORIES=str(dll),
        FONTCONFIG_PATH=str(root), FONTCONFIG_FILE=str(root / "fonts.conf"),
    )
    from psycopg import pq

    import magic
    from weasyprint.text.ffi import pango

    if pq.__impl__ != "python" or pq.version() // 10000 != 17:
        raise RuntimeError("Unexpected Psycopg implementation or client version")
    _verify_loaded("libpq.dll", _PG)
    for name in ("libmagic-1.dll", "libpango-1.0-0.dll", "libgobject-2.0-0.dll", "libfontconfig-1.dll"):
        _verify_loaded(name, dll)
    if pango.pango_version() < 14400 or magic.from_buffer(b"%PDF-1.7\n%%EOF", mime=True) != "application/pdf":
        raise RuntimeError("Windows PDF or MIME runtime unavailable")
    return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--prepare", type=Path, metavar="ARCHIVE_DIRECTORY")
    action.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.prepare:
        prepare(args.prepare)
    if not configure():
        raise SystemExit("No native profile in this venv")
    print("Windows backend native runtime OK")

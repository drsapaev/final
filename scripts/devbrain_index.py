"""One explicit foreground build. Queries never launch CodeGraph, even for recovery."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

VERSION = "1.6.7"
PACKAGE = Path(__file__).resolve().parents[1]
COMMON = None
PLATFORM = "win32-x64" if os.name == "nt" else "linux-x64"
NODE = "node.exe" if os.name == "nt" else "node"
TOOLS = Path("tools/codegraph/node_modules")
BUNDLE = TOOLS / f"@colbymchenry/codegraph-{PLATFORM}"
CACHE = Path(".scratch/devbrain-codegraph")
FORMAT = 1


class AdapterError(Exception):
    """Only fixed status codes belong in user-facing diagnostics."""


def git(root, *args):
    return (
        subprocess.check_output(
            ["git", "-c", "core.fsmonitor=false", *args],
            cwd=root,
            stderr=subprocess.DEVNULL,
            timeout=120,
        )
        .decode("utf-8")
        .strip()
    )


def package_common():
    """Resolve the launcher clone without running Git outside the sandbox target."""
    marker = PACKAGE / ".git"
    if marker.is_dir():
        return marker.resolve(strict=True)
    key, _, value = marker.read_text(encoding="utf-8").strip().partition(": ")
    if key != "gitdir" or not value:
        raise AdapterError("invalid_worktree")
    admin = (PACKAGE / value).resolve(strict=True)
    common = (admin / "commondir").read_text(encoding="utf-8").strip()
    return (admin / common).resolve(strict=True)


def checkout(target):
    """Authorize a registered member of this exact clone before reading its files."""
    if any(
        key in os.environ
        for key in (
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_COMMON_DIR",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_NAMESPACE",
        )
    ):
        raise AdapterError("git_environment_override")
    if not target or not Path(target).is_dir():
        raise AdapterError("invalid_worktree")
    try:
        directory = Path(target).resolve(strict=True)
        common, top, git_dir = git(
            directory,
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--show-toplevel",
            "--git-dir",
        ).splitlines()
        expected = COMMON or package_common()
        if Path(common).resolve(strict=True) != expected:
            raise AdapterError("outside_clone")
        root = Path(top).resolve(strict=True)
        admin = Path(git_dir).resolve(strict=True)
        if not directory.is_relative_to(root):
            raise AdapterError("invalid_worktree")
        if root == expected.parent:
            if admin != expected:
                raise AdapterError("invalid_worktree")
        elif admin.parent != expected / "worktrees":
            raise AdapterError("invalid_worktree")
        entries = git(expected.parent, "worktree", "list", "--porcelain", "-z")
        if not any(
            Path(record[9:]) == root
            for record in entries.split("\0")
            if record.startswith("worktree ")
        ):
            raise AdapterError("unregistered_worktree")
        if root != expected.parent:
            backlink = (admin / "gitdir").read_text(encoding="utf-8").rstrip("\r\n")
            if (admin / backlink).resolve(strict=True) != root / ".git":
                raise AdapterError("invalid_worktree")
        return root
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        raise AdapterError("invalid_worktree") from exc


def revision(root):
    return git(root, "rev-parse", "--verify", "HEAD")


def dirty(root):
    return bool(git(root, "--no-optional-locks", "status", "--porcelain", "-uno"))


def local_path(root, relative):
    path = root / relative
    if not path.is_relative_to(root) or ".." in path.parts:
        raise AdapterError("unsafe_local_path")
    current = root
    for part in path.relative_to(root).parts:
        current /= part
        if current.is_symlink() or (
            current.exists()
            and getattr(current.lstat(), "st_file_attributes", 0) & 0x400
        ):
            raise AdapterError("unsafe_local_path")
    return path


def local_env():
    keep = {
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "SYSTEMDRIVE",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
        "TEMP",
        "TMP",
    }
    return {k: v for k, v in os.environ.items() if k.upper() in keep}


def bundle():
    root = PACKAGE
    directory = local_path(root, BUNDLE)
    try:
        meta = json.loads(local_path(directory, "package.json").read_bytes())
        if (meta.get("name"), meta.get("version")) != (
            f"@colbymchenry/codegraph-{PLATFORM}",
            VERSION,
        ):
            raise AdapterError("unsupported_codegraph_version")
        node = local_path(root, BUNDLE / NODE)
        cli = local_path(root, BUNDLE / "lib/dist/bin/codegraph.js")
        if node.is_file() and cli.is_file():
            return node, cli
    except (OSError, ValueError, AttributeError):
        pass
    raise AdapterError("codegraph_bundle_missing")


def export_revision(root, head, tmp):
    """Materialize tracked Git blobs only. Do not copy a user's worktree or .git."""
    archive = tmp / "source.tar"
    repo = tmp / "source"
    repo.mkdir()
    git(
        root,
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.eol=lf",
        "archive",
        "--format=tar",
        "--output",
        str(archive),
        head,
    )
    with tarfile.open(archive, "r|") as stream:
        for member in stream:
            if member.isdir():
                continue
            name = PurePosixPath(member.name)
            if (
                not member.isfile()
                or name.is_absolute()
                or ".." in name.parts
                or "\\" in member.name
                or ":" in member.name
                or any(
                    p.lower() in {".git", ".codegraph", ".env", ".scratch"}
                    or (p.lower().startswith(".env.") and p.lower() != ".env.example")
                    for p in name.parts
                )
                or name.parts[0] in {"storage", "output", "test-results"}
            ):
                raise AdapterError("unsupported_snapshot_entry")
            dest = repo / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with stream.extractfile(member) as src, dest.open("xb") as out:
                shutil.copyfileobj(src, out)
    return repo


def build_database(root, head, tmp):
    node, cli = bundle()
    repo = export_revision(root, head, tmp)
    home = tmp / "profile"
    home.mkdir()
    env = dict(
        local_env(),
        HOME=str(home),
        USERPROFILE=str(home),
        APPDATA=str(home),
        LOCALAPPDATA=str(home),
        TEMP=str(home),
        TMP=str(home),
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
        CODEGRAPH_INSTALL_DIR=str(home / ".codegraph"),
        CODEGRAPH_NO_DOWNLOAD="1",
        CODEGRAPH_TELEMETRY="0",
        DO_NOT_TRACK="1",
        CODEGRAPH_NO_UPDATE_CHECK="1",
        CODEGRAPH_NO_DAEMON="1",
        CODEGRAPH_PARSE_WORKERS="1",
        CODEGRAPH_NO_STORE_WORKER="1",
        CODEGRAPH_NO_PARALLEL_RESOLVE="1",
        CODEGRAPH_RESOLVE_WORKERS="1",
        CODEGRAPH_RESOLVER_CACHE_SIZE="2500",
        CODEGRAPH_QUERY_POOL_SIZE="1",
        CODEGRAPH_WAL_VALVE_MB="128",
        NODE_OPTIONS="--max-old-space-size=1536",
    )

    def run(args):
        subprocess.run(
            args,
            cwd=repo,
            env=env,
            check=True,
            timeout=1800,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0),
        )

    run(["git", "init", "-q", "--template="])
    run(["git", "-c", "core.autocrlf=false", "add", "-f", "--", "."])
    run(
        [
            node,
            "--liftoff-only",
            "--max-semi-space-size=16",
            cli,
            "init",
            ".",
            "--local-only",
            "--yes",
        ]
    )
    db = repo / ".codegraph/codegraph.db"
    if not db.is_file() or (
        db.with_name(db.name + "-wal").exists()
        and db.with_name(db.name + "-wal").stat().st_size
    ):
        raise AdapterError("incomplete_index")
    return db


def connect(path):
    con = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only=ON")
    con.execute("PRAGMA trusted_schema=OFF")
    return con


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inspect(root, head):
    """Only a complete database matching this worktree, revision and schema can be used."""
    meta = local_path(root, CACHE / "index.json")
    db = local_path(root, CACHE / "index.db")
    if not meta.is_file() or not db.is_file():
        return {"state": "missing"}
    try:
        data = json.loads(meta.read_bytes())
        if (data["format"], data["version"]) != (FORMAT, VERSION):
            return {"state": "incompatible"}
        if data["revision"] != head or data["worktree"] != str(root):
            return {"state": "stale"}
        if data["size"] == db.stat().st_size and data["sha256"] == digest(db):
            return {
                "state": "ready",
                "version": VERSION,
                "files": int(data["files"]),
                "nodes": int(data["nodes"]),
                "edges": int(data["edges"]),
            }
    except (ValueError, KeyError, TypeError, OSError):
        pass
    return {"state": "invalid"}


@contextlib.contextmanager
def writer(cache):
    # The OS releases the single-writer lock even if a foreground build is interrupted.
    with (cache / "build.lock").open("a+b") as handle:
        try:
            if os.name == "nt":
                import msvcrt

                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise AdapterError("index_busy") from exc
        yield


def build(root, head, force=False):
    cache = local_path(root, CACHE)
    local_path(root, CACHE / "build.lock")
    cache.mkdir(exist_ok=True, parents=True)
    with writer(cache):
        current = inspect(root, head)
        if not force and current["state"] == "ready":
            return dict(current, built=False)
        with tempfile.TemporaryDirectory(prefix="build-", dir=cache) as directory:
            tmp = Path(directory)
            path = build_database(root, head, tmp)
            with contextlib.closing(connect(path)) as db:
                if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise AdapterError("invalid_database")
                counts = {
                    table: db.execute("SELECT count(*) FROM " + table).fetchone()[0]
                    for table in ("files", "nodes", "edges")
                }
                if not all(counts.values()):
                    raise AdapterError("empty_index")
                db.execute(
                    "SELECT id, file_path, start_line, kind, name FROM nodes LIMIT 0"
                )
                db.execute("SELECT source, target, kind, line FROM edges LIMIT 0")
            data = dict(
                counts,
                format=FORMAT,
                version=VERSION,
                worktree=str(root),
                revision=head,
                size=path.stat().st_size,
                sha256=digest(path),
            )
            manifest = tmp / "index.json"
            manifest.write_text(json.dumps(data), encoding="utf-8")
            if revision(root) != head or dirty(root):
                raise AdapterError("checkout_changed")
            os.replace(path, cache / "index.db")
            os.replace(manifest, cache / "index.json")
            return dict(counts, state="ready", built=True, version=VERSION)

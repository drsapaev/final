"""Daily encrypted backup of the production PostgreSQL database.

Run by Task Scheduler "Final Supabase Backup" (daily 03:00) or manually:
    C:\\final\\backend\\.venv\\Scripts\\python.exe C:\\final\\backups\\backup_supabase.py

After the local database cutover, use --source local --schema public. This
checks the database identity and keeps local archives separate from Supabase
archives and their retention window.
Add --offsite-r2 for encrypted upload with size and SHA-256 verification.
Only --include-capabilities opts into the paired private schema.

The custom-format pg_dump archive stays in memory. Only its Fernet-encrypted
form is written to the backup directory. Offsite runs retain the newest 14
local archives only after verification and manifest replacement; local-only
runs do not prune existing archives.
"""
from __future__ import annotations

import argparse
import binascii
import ctypes
import ipaddress
import json
import os
import re
import runpy
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from cryptography.fernet import Fernet
from dotenv import dotenv_values
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

ROOT = Path(r"C:\final")
# The on-demand release backup runs under its own identity. Its reviewed
# helpers must come from the same protected installation, never from the
# mutable application checkout. Keep the daily job's original defaults.
RELEASE_ROOT = Path(r"C:\ProgramData\FinalClinicBackup")
if Path(__file__).resolve() == RELEASE_ROOT / "ops/scripts/backup_local_to_r2.py":
    ROOT = RELEASE_ROOT
PG_DUMP = r"C:\Program Files\PostgreSQL\17\bin\pg_dump.exe"
PG_RESTORE = r"C:\Program Files\PostgreSQL\17\bin\pg_restore.exe"
KEEP = 14
ATTEMPT_FILENAME = "last_backup_attempt.json"


class _AttemptReport:
    """Bounded diagnostic state; never store runtime inputs or exception text."""

    def __init__(self, directory: Path, *, per_run: bool = False):
        self.per_run = per_run
        self.path = directory / ATTEMPT_FILENAME
        self.run_id = uuid4().hex
        self.started_at = datetime.now(timezone.utc).isoformat()
        self.stage = "preflight"
        self.warned = False
        self.database_dump_error: dict[str, str | int] | None = None
        self._publish("running", None)

    def mark(self, stage: str) -> None:
        self.stage = stage
        self._publish("running", None)

    def finish(self, exit_code: int, failure_kind: str | None = None) -> None:
        if exit_code == 0:
            self.stage = "completed"
        self._publish("succeeded" if exit_code == 0 else "failed", exit_code, failure_kind)

    def _publish(
        self, state: str, exit_code: int | None, failure_kind: str | None = None
    ) -> None:
        now = datetime.now(timezone.utc).isoformat()
        record: dict[str, object] = {
            "version": 1,
            "run_id": self.run_id,
            "started_at_utc": self.started_at,
            "updated_at_utc": now,
            "finished_at_utc": None if state == "running" else now,
            "state": state,
            "stage": self.stage,
            "exit_code": exit_code,
            "failure_kind": failure_kind,
        }
        if (
            state == "failed"
            and self.stage == "database_dump"
            and self.database_dump_error is not None
        ):
            record["database_dump_error"] = self.database_dump_error
        if self.per_run:
            self._write_snapshot(self.path.with_name(f"backup_attempt_{self.run_id}.json"), record)
        self._write_snapshot(self.path, record)

    def _write_snapshot(self, path: Path, record: dict[str, object]) -> None:
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", prefix=".backup-attempt-", suffix=".tmp",
                dir=self.path.parent, delete=False,
            ) as output:
                temporary = Path(output.name)
                json.dump(record, output, sort_keys=True)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, path)
            temporary = None
        except OSError:
            # Observability must not change the backup's own exit status.
            if not self.warned:
                self.warned = True
                try:
                    print("BACKUP ATTEMPT REPORT UNAVAILABLE")
                except OSError:
                    pass
        finally:
            if temporary is not None:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass


def _ssl_mode(host: str) -> str:
    if host.lower() == "localhost":
        return "disable"
    try:
        return "disable" if ipaddress.ip_address(host).is_loopback else "require"
    except ValueError:
        return "require"


def _dump_failure_category(stderr: bytes) -> str:
    details = stderr.lower()
    if (
        b"permission denied" in details
        or b"must be owner" in details
        or b"query would be affected by row-level security policy" in details
    ):
        return "permission"
    if b"authentication failed" in details or b"password authentication" in details:
        return "authentication"
    if b"timed out" in details or b"timeout" in details:
        return "timeout"
    if b"too many connections" in details or b"remaining connection slots" in details:
        return "connection_limit"
    if any(
        marker in details
        for marker in (
            b"could not connect",
            b"connection refused",
            b"connection reset",
            b"server closed the connection",
            b"broken pipe",
            b"ssl syscall",
        )
    ):
        return "connection"
    if b"out of memory" in details or b"no space left" in details:
        return "resource"
    return "other"


class _CoverageError(Exception):
    """The runner cannot prove that all selected rows are visible."""


def _local_schemas(include_capabilities):
    if not include_capabilities:
        return ["public"]
    # Load the pure naming function without importing the app's DB session.
    namespace = runpy.run_path(str(ROOT / "backend/app/db/capability_namespace.py"))
    return ["public", namespace["capability_schema_name"]("public")]


_INVENTORY = """
SELECT n.nspname, c.relname, c.relkind, c.oid,
       has_table_privilege(c.oid, 'SELECT'),
       CASE WHEN c.relkind = 'r' THEN row_security_active(c.oid) ELSE false END
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ANY(%s) AND c.relkind IN ('r','p','S','m','f')
ORDER BY n.nspname, c.relname
"""

# Accept only a literal unconditional SELECT policy applicable to this login.
# Never infer visibility from a successful COPY or an empty result.
_VISIBLE = """
SELECT coalesce(bool_or(polpermissive AND unrestricted), false)
       AND NOT coalesce(bool_or(NOT polpermissive AND NOT unrestricted), false)
FROM (
    SELECT polpermissive, pg_get_expr(polqual, polrelid) IS NOT DISTINCT FROM 'true'
           AS unrestricted
    FROM pg_policy
    WHERE polrelid = %s AND polcmd IN ('r', '*')
      AND (0 = ANY(polroles) OR EXISTS (
          SELECT FROM unnest(polroles) AS r
          WHERE CASE WHEN r <> 0 THEN pg_has_role(current_user, r, 'USAGE') ELSE false END
      ))
) AS applicable
"""


def _reader_contract():
    return runpy.run_path(str(ROOT / "backend/app/db/windows_roles.py"))


@contextmanager
def _verified_snapshot(url, schemas):
    """Keep the read transaction open until pg_dump has finished importing it."""
    import psycopg
    from psycopg import sql

    with psycopg.connect(
        host=url.host, hostaddr=url.host, port=url.port, user=url.username,
        dbname=url.database, password=url.password, sslmode=_ssl_mode(url.host),
        connect_timeout=5, options="-c search_path=pg_catalog -c lock_timeout=3000 "
        "-c statement_timeout=30000 -c row_security=on",
    ) as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        if not db.execute(
            "SELECT current_user = session_user AND current_user = %s "
            "AND NOT rolsuper AND NOT rolbypassrls FROM pg_roles WHERE rolname = current_user",
            (url.username,),
        ).fetchone()[0]:
            raise _CoverageError
        if url.username in ("clinic_prod_backup", "km17_reader"):
            contract = _reader_contract()
            try:
                contract["verify_connection"](db, url.username)
            except contract["RoleBoundaryError"]:
                raise _CoverageError from None
        inventory = db.execute(_INVENTORY, (schemas,)).fetchall()
        if {item[0] for item in inventory} != set(schemas):
            raise _CoverageError
        counts = {}
        sequences = set()
        for schema, name, kind, oid, readable, active in inventory:
            if not readable or kind not in ("r", "S") or not re.fullmatch(r"[a-zA-Z_]\w*", name, re.ASCII):
                raise _CoverageError
            if kind == "S":
                sequences.add((schema, name))
                continue
            if active and not db.execute(_VISIBLE, (oid,)).fetchone()[0]:
                raise _CoverageError
            # AccessShare locks survive through the dump, without blocking DML.
            counts[(schema, name)] = db.execute(
                sql.SQL("SELECT count(*) FROM ONLY {}").format(sql.Identifier(schema, name))
            ).fetchone()[0]
        snapshot = db.execute("SELECT pg_export_snapshot()").fetchone()[0]
        yield snapshot, counts, sequences


def _verify_contents(archive, toc, counts, sequences, pg_restore):
    """Inspect COPY framing in memory only. Do not log or persist plaintext."""
    listed = {
        (a.decode("ascii"), b.decode("ascii"))
        for a, b in re.findall(rb" SEQUENCE SET (\w+) (\w+) ", toc)
    }
    if listed != sequences:
        raise _CoverageError
    restored = subprocess.run(
        [pg_restore, "--data-only", "--file=-"], input=archive,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
    )
    if restored.returncode:
        raise _CoverageError
    actual = {}
    current = None
    for line in restored.stdout.split(b"\n"):
        line = line.removesuffix(b"\r")
        if current is not None:
            if line == b"\\.":
                current = None
            else:
                actual[current] += 1
        elif line.startswith(b"COPY "):
            match = re.fullmatch(rb'COPY "(\w+)"\."(\w+)" .* FROM stdin;', line)
            if not match:
                raise _CoverageError
            current = tuple(part.decode("ascii") for part in match.groups())
            if current in actual:
                raise _CoverageError
            actual[current] = 0
    if current is not None or actual != counts:
        raise _CoverageError


def _is_local_tool(path: Path, expected_name: str) -> bool:
    if not path.is_absolute() or path.name.lower() != expected_name:
        return False
    parts = path.parts[1:]
    if any(
        part == ".."
        or part.rstrip(" .") != part
        or re.search(r'[\x00-\x1f:<>?"|*]', part)
        for part in parts
    ):
        return False
    try:
        if os.name == "nt":
            if not re.fullmatch(r"[A-Za-z]:", path.drive) or path.is_reserved():
                return False
            drive_type = ctypes.windll.kernel32.GetDriveTypeW
            drive_type.argtypes = [ctypes.c_wchar_p]
            drive_type.restype = ctypes.c_uint
            if drive_type(path.anchor) != 3:  # DRIVE_FIXED, not remote or removable
                return False
        for item in (path, *path.parents):
            info = item.lstat()
            if stat.S_ISLNK(info.st_mode) or (
                getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            ):
                return False
        return stat.S_ISREG(path.lstat().st_mode)
    except OSError:
        return False


def _backup_tools(
    dump: Path | None, restore: Path | None
) -> tuple[str, str] | None:
    if dump is None and restore is None:
        return PG_DUMP, PG_RESTORE
    if dump is None or restore is None or dump.parent != restore.parent:
        return None
    if not _is_local_tool(dump, "pg_dump.exe") or not _is_local_tool(
        restore, "pg_restore.exe"
    ):
        return None
    return str(dump), str(restore)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=ROOT / "backend" / ".env")
    parser.add_argument("--backup-dir", type=Path, default=ROOT / "backups")
    parser.add_argument("--schema", help="Back up only this schema (default: all schemas)")
    parser.add_argument("--source", choices=("supabase", "local"), default="supabase")
    parser.add_argument("--offsite-r2", action="store_true")
    parser.add_argument("--include-capabilities", action="store_true")
    parser.add_argument("--dedicated-reader", action="store_true",
                        help="Require an isolated read-only PostgreSQL backup profile")
    parser.add_argument("--pg1712", action="store_true",
                        help="Use the isolated 17.12 logical reader and explicit tool pair")
    parser.add_argument("--pg-dump", type=Path, help="Explicit local PostgreSQL dump tool")
    parser.add_argument("--pg-restore", type=Path, help="Explicit local PostgreSQL restore tool")
    parser.add_argument(
        "--preserve-existing",
        action="store_true",
        help="Do not delete any previous local encrypted backups",
    )
    args = parser.parse_args(argv)

    attempt = _AttemptReport(args.backup_dir, per_run=args.preserve_existing)
    exit_code = 1
    failure_kind = "stage_failure"
    try:
        exit_code = _run_backup(args, attempt)
    except KeyboardInterrupt:
        exit_code = 130
        failure_kind = "interrupted"
        print("BACKUP FAILED: interrupted")
    except Exception:  # noqa: BLE001 - CLI boundary must not expose exception details.
        failure_kind = "unexpected_exception"
        print("BACKUP FAILED: unexpected runner failure")
    finally:
        attempt.finish(exit_code, None if exit_code == 0 else failure_kind)
    return exit_code


def _run_backup(args: argparse.Namespace, attempt: _AttemptReport) -> int:
    if not args.backup_dir.is_dir():
        print("BACKUP FAILED: backup directory does not exist")
        return 1
    if args.schema is not None and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", args.schema):
        print("BACKUP FAILED: schema name must be a simple identifier")
        return 1
    if (args.offsite_r2 or args.include_capabilities or args.dedicated_reader) and (
        args.source != "local" or args.schema != "public"
    ):
        print("BACKUP FAILED: offsite upload requires the local public schema")
        return 1

    if args.pg1712 and not (
        args.dedicated_reader and args.source == "local" and not args.offsite_r2
        and args.preserve_existing and args.pg_dump and args.pg_restore
    ):
        print("BACKUP FAILED: isolated reader, preserve-existing and explicit tools required")
        return 1
    tools = _backup_tools(args.pg_dump, args.pg_restore)
    if tools is None:
        print("BACKUP FAILED: invalid PostgreSQL tool pair")
        return 1
    pg_dump, pg_restore = tools
    attempt.mark("configuration")
    try:
        if args.dedicated_reader:
            env = dotenv_values(args.env_file, interpolate=False)
            if "DATABASE_URL" in env or "MIGRATION_DATABASE_URL" in env:
                raise ValueError("mixed backup credentials")
            contract = _reader_contract()
            try:
                reader = contract["RECOVERY_READER" if args.pg1712 else "READER"]
                url = contract["local_url"](env["BACKUP_DATABASE_URL"], reader)
            except contract["RoleBoundaryError"]:
                raise ValueError("unexpected backup identity") from None
        else:
            env = dotenv_values(args.env_file)
            if "BACKUP_DATABASE_URL" in env:
                raise ValueError("dedicated reader required")
            url = make_url(env["DATABASE_URL"])
        fernet = Fernet(env["ENCRYPTION_KEY"])
        host = url.host or "localhost"
        if not url.username:
            raise ValueError("database user is missing")
    except (KeyError, TypeError, ValueError, OSError, ArgumentError, binascii.Error):
        print("BACKUP FAILED: invalid backup configuration")
        return 1

    if args.source == "local":
        if not args.dedicated_reader and (host, url.port, url.username, url.database) != (
            "127.0.0.1", 5432, "clinic_local_app", "clinic_prod_local"
        ):
            print("BACKUP FAILED: local database identity mismatch")
            return 1
    elif not host.lower().endswith(".supabase.com"):
        print("BACKUP FAILED: Supabase source identity mismatch")
        return 1
    if args.offsite_r2 and not all(
        (env.get(key) or "").strip()
        for key in ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")
    ):
        print("BACKUP FAILED: offsite configuration is missing")
        return 1

    verified = args.source == "local" and args.schema == "public"
    sub_env = os.environ.copy()
    if verified:
        # Never inherit another service, role or search path for the dump.
        sub_env = {k: v for k, v in sub_env.items() if not k.upper().startswith("PG")}
    sub_env["PGPASSWORD"] = url.password or ""
    sub_env["PGSSLMODE"] = _ssl_mode(host)
    sub_env["PGAPPNAME"] = attempt.run_id
    t0 = time.monotonic()
    dump_command = [
        pg_dump,
        "-h", host,
        "-p", str(url.port or 5432),
        "-U", url.username,
        "-d", url.database or "postgres",
        "--format=custom",
        "--no-owner",
        "--no-privileges",
    ]
    if verified:
        schemas = _local_schemas(args.include_capabilities)
        dump_command.extend(f"--schema={s}" for s in schemas)
        dump_command.extend(["--strict-names", "--quote-all-identifiers", "--no-password"])
        sub_env["PGHOSTADDR"] = host
    elif args.schema is not None:
        dump_command.append(f"--schema={args.schema}")
    attempt.mark("snapshot_validation")
    try:
        with (_verified_snapshot(url, schemas) if verified else nullcontext()) as proof:
            if verified:
                snapshot, counts, sequences = proof
                dump_command.extend(["--enable-row-security", f"--snapshot={snapshot}"])
            attempt.mark("database_dump")
            result = subprocess.run(
                dump_command,
                env=sub_env,
                capture_output=True,
                check=False,
            )
    except _CoverageError:
        print("BACKUP FAILED: selected schema visibility is not proven")
        return 1
    except OSError:
        attempt.database_dump_error = {"reason": "not_started"}
        print("BACKUP FAILED: pg_dump could not start")
        return 1

    if result.returncode != 0:
        category = _dump_failure_category(result.stderr or b"")
        attempt.database_dump_error = {
            "reason": "nonzero_exit",
            "category": category,
            "return_code": result.returncode,
        }
        print(f"BACKUP FAILED: pg_dump rc={result.returncode} category={category}")
        return 1
    if not result.stdout.startswith(b"PGDMP"):
        attempt.database_dump_error = {"reason": "invalid_archive"}
        print("BACKUP FAILED: pg_dump returned an invalid archive")
        return 1
    archive = result.stdout
    del result
    dump_secs = time.monotonic() - t0

    attempt.mark("archive_validation")
    try:
        check = subprocess.run(
            [pg_restore, "--list"],
            input=archive,
            stdout=subprocess.PIPE if verified else subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    except OSError:
        print("BACKUP FAILED: pg_restore could not start")
        return 1
    if check.returncode != 0:
        print(f"BACKUP FAILED: archive verification rc={check.returncode}")
        return 1

    if verified:
        attempt.mark("archive_coverage")
        try:
            _verify_contents(archive, check.stdout, counts, sequences, pg_restore)
        except (_CoverageError, OSError):
            print("BACKUP FAILED: archive coverage mismatch")
            return 1

    attempt.mark("encryption")
    encrypted = fernet.encrypt(archive)
    del archive
    ts = datetime.now(timezone.utc).astimezone().strftime("%Y%m%d_%H%M%S_%f")
    if args.pg1712:
        backup_prefix = "pg1712_paired" if args.include_capabilities else "pg1712_schema_public"
    elif args.include_capabilities:
        backup_prefix = "local_prod_paired"
    elif args.source == "local":
        backup_prefix = (
            "local_prod" if args.schema is None else f"local_prod_schema_{args.schema}"
        )
    else:
        backup_prefix = (
            "supabase_prod" if args.schema is None else f"supabase_schema_{args.schema}"
        )
    enc = args.backup_dir / f"{backup_prefix}_{ts}.dump.enc"
    temporary: Path | None = None
    attempt.mark("archive_publish")
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            prefix=f".{enc.name}.",
            suffix=".tmp",
            dir=args.backup_dir,
            delete=False,
        ) as output:
            temporary = Path(output.name)
            output.write(encrypted)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, enc)
        temporary = None
    except OSError:
        print("BACKUP FAILED: encrypted backup could not be published")
        return 1
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass

    retention_summary = "retention skipped (local-only)"

    if args.offsite_r2:
        attempt.mark("offsite_verification")
        try:
            sys.path.insert(0, str(ROOT / "backend"))
            from app.services import r2_uploader

            for key in ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
                os.environ[key] = (env[key] or "").strip()
            if env.get("R2_BUCKET"):
                os.environ["R2_BUCKET"] = env["R2_BUCKET"].strip()
            else:
                os.environ.pop("R2_BUCKET", None)
            folder = "encrypted-paired" if args.include_capabilities else "encrypted-public"
            r2_key = f"daily/{folder}/{enc.name}"
            r2_uploader.upload_file(key=r2_key, filepath=enc)
        except Exception as exc:  # noqa: BLE001 - never disclose provider details
            # Manifest is intentionally NOT updated on failure: health reads
            # it as "the whole chain (dump -> local archive -> R2 verify)
            # succeeded", so a broken upload must age the old manifest out
            # and keep the stale alarm active.
            print(f"BACKUP SAVED: {enc.name}; offsite verification failed ({type(exc).__name__})")
            return 1

        # Success manifest — written ONLY after the full chain succeeded
        # (identity check -> dump -> archive verify -> encrypt
        # -> R2 upload with size+SHA-256 HeadObject verification).
        # Local pruning is permitted only after this report is published.
        # /health/detailed reads this file instead of scanning archive
        # mtimes, so a broken upload keeps the stale alarm active.
        import hashlib as _hashlib
        import json as _json

        attempt.mark("success_manifest")
        manifest = {
            "completed_at_utc": datetime.now(timezone.utc).isoformat(),
            "source": args.source,
            "schema": "public+capabilities" if args.include_capabilities else args.schema,
            "archive": enc.name,
            "size_bytes": enc.stat().st_size,
            "sha256": _hashlib.sha256(enc.read_bytes()).hexdigest(),
            "r2_verified": True,
            "r2_key": r2_key,
        }
        manifest_path = args.backup_dir / "last_backup_report.json"
        try:
            tmp_manifest = manifest_path.with_suffix(".json.tmp")
            tmp_manifest.write_text(
                _json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            os.replace(tmp_manifest, manifest_path)
        except OSError as exc:
            print(f"backup ok: {enc.name}; manifest write failed ({type(exc).__name__})")
            return 1

        attempt.mark("local_retention")
        try:
            older = sorted(
                (
                    path for path in args.backup_dir.glob(f"{backup_prefix}_*.dump.enc")
                    if path != enc
                ),
                key=lambda path: path.stat().st_mtime,
            )
            kept = len(older) + 1
            if not args.preserve_existing:
                for stale in older[:-(KEEP - 1)]:
                    stale.unlink()
                kept = min(kept, KEEP)
        except OSError:
            # Report failed maintenance without rolling back verified backup evidence.
            print(f"BACKUP SAVED: {enc.name}; retention cleanup failed")
            return 1

        retention_summary = f"total kept {kept}"

    attempt.mark("completion_output")
    print(
        f"backup ok: {enc.name} | {enc.stat().st_size} bytes | "
        f"dump {dump_secs:.0f}s | {retention_summary}"
        + (" | offsite verified" if args.offsite_r2 else "")
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

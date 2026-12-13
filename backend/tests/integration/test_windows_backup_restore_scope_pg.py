"""Opt-in #4346 local PostgreSQL archive coverage rehearsal; no app DSN is read.

Set BACKUP_SCOPE_PG_BIN to the local PostgreSQL bin directory, then run this
file with pytest --noconftest -o addopts=. Only a new scratch cluster is used.
"""

from __future__ import annotations

import os
import secrets
import socket
import subprocess
from pathlib import Path

import pytest

_PUBLIC = "public"
_PRIVATE = "clinic_internal_synthetic"


@pytest.fixture
def scratch_pg(tmp_path):
    bin_setting = os.environ.get("BACKUP_SCOPE_PG_BIN")
    if not bin_setting:
        pytest.skip(
            "set BACKUP_SCOPE_PG_BIN to opt into an isolated PostgreSQL rehearsal"
        )
    bin_dir = Path(bin_setting)
    assert bin_dir.is_absolute(), "PostgreSQL bin directory must be absolute"
    suffix = ".exe" if os.name == "nt" else ""
    commands = ["initdb", "pg_ctl", "psql", "pg_dump", "pg_restore"]
    tools = {name: bin_dir / (name + suffix) for name in commands}
    assert all(tool.is_file() for tool in tools.values()), "PostgreSQL tool missing"

    user = "rehearsal_" + secrets.token_hex(6)
    password = secrets.token_hex(24)
    data = tmp_path / "cluster"
    pwfile = tmp_path / "synthetic.pw"
    pwfile.write_text(password + "\n", encoding="ascii")
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PG")
    }
    env.update(
        PGPASSWORD=password,
        PGPASSFILE=str(tmp_path / "unused.pgpass"),
        PGCONNECT_TIMEOUT="4",
    )
    env.update(LC_ALL="C", LANG="C")
    startup = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

    def run(name, *args, archive=None, success=True):
        # On Windows a started server can inherit pg_ctl's pipe handles.
        # Use no pipes for cluster control; server startup goes to pg.log.
        output = (
            {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
            if name == "pg_ctl"
            else {"capture_output": True}
        )
        result = subprocess.run(
            [str(tools[name]), *map(str, args)],
            input=archive,
            env=env,
            timeout=45,
            creationflags=startup,
            check=False,
            **output,
        )
        if success:
            assert result.returncode == 0, (
                result.stderr or b"pg_ctl failed; see pg.log"
            ).decode(errors="replace")
        return result

    run(
        "initdb",
        "-D",
        data,
        "-U",
        user,
        "--encoding=UTF8",
        "--no-locale",
        "--auth=scram-sha-256",
        f"--pwfile={pwfile}",
    )
    pwfile.unlink()
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        port = reserved.getsockname()[1]
    connect = ("-h", "127.0.0.1", "-p", port, "-U", user)

    def sql(db, statement, *, success=True):
        return run(
            "psql",
            *connect,
            "-d",
            db,
            "-X",
            "-qAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            statement,
            success=success,
        )

    def invoke(name, db, *args, archive=None, success=True):
        return run(name, *connect, "-d", db, *args, archive=archive, success=success)

    try:
        run(
            "pg_ctl",
            "start",
            "-D",
            data,
            "-l",
            tmp_path / "pg.log",
            "-w",
            "-t",
            25,
            "-o",
            f"-h 127.0.0.1 -p {port}",
        )
        identity = sql("postgres", "SHOW data_directory").stdout.decode().strip()
        assert Path(identity).resolve() == data.resolve()
        for name in ("synthetic_source", "synthetic_negative", "synthetic_restore"):
            sql("postgres", f"CREATE DATABASE {name} TEMPLATE template0")
        yield sql, invoke, run
    finally:
        if (data / "postmaster.pid").is_file():
            run("pg_ctl", "stop", "-D", data, "-m", "fast", "-w", "-t", 25)


def test_public_only_archive_is_not_a_recovery_of_cross_schema_dependencies(scratch_pg):
    sql, invoke, run = scratch_pg
    sql("postgres", "CREATE ROLE synthetic_app NOLOGIN NOSUPERUSER NOBYPASSRLS")
    sql(
        "synthetic_source",
        """
        CREATE SCHEMA clinic_internal_synthetic;
        CREATE TABLE clinic_internal_synthetic.metadata (value text NOT NULL);
        INSERT INTO clinic_internal_synthetic.metadata VALUES ('private-sentinel');
        CREATE FUNCTION clinic_internal_synthetic.normalize_payload() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN NEW.payload := upper(NEW.payload); RETURN NEW; END;
        $trigger$;
        CREATE TABLE public.synthetic_rows (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            cohort int NOT NULL,
            payload text NOT NULL
        );
        CREATE TRIGGER normalize_payload BEFORE INSERT ON public.synthetic_rows FOR EACH ROW
            EXECUTE FUNCTION clinic_internal_synthetic.normalize_payload();
        INSERT INTO public.synthetic_rows (cohort, payload) VALUES (1, 'alpha'), (2, 'beta');
        SELECT setval('public.synthetic_rows_id_seq', 41, true);
        ALTER TABLE public.synthetic_rows ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.synthetic_rows FORCE ROW LEVEL SECURITY;
        CREATE POLICY synthetic_visibility ON public.synthetic_rows TO synthetic_app
            USING (cohort = 1);
        GRANT SELECT ON public.synthetic_rows TO synthetic_app;
    """,
    )

    flags = ("--format=custom", "--no-owner", "--no-privileges")
    partial = invoke(
        "pg_dump", "synthetic_source", *flags, f"--schema={_PUBLIC}"
    ).stdout
    listing = run("pg_restore", "--list", archive=partial).stdout
    assert b"TABLE DATA public synthetic_rows" in listing
    assert b"clinic_internal_synthetic normalize_payload" not in listing
    restore_flags = (
        "--single-transaction",
        "--clean",
        "--if-exists",
        "--no-owner",
        "--no-privileges",
    )
    failed = invoke(
        "pg_restore",
        "synthetic_negative",
        *restore_flags,
        archive=partial,
        success=False,
    )
    assert failed.returncode != 0
    assert b'schema "clinic_internal_synthetic" does not exist' in failed.stderr
    assert (
        sql(
            "synthetic_negative", "SELECT to_regclass('public.synthetic_rows') IS NULL"
        ).stdout.strip()
        == b"t"
    )

    full = invoke(
        "pg_dump",
        "synthetic_source",
        *flags,
        f"--schema={_PUBLIC}",
        f"--schema={_PRIVATE}",
    ).stdout
    invoke("pg_restore", "synthetic_restore", *restore_flags, archive=full)

    def rows(db, statement):
        return sql(db, statement).stdout.splitlines()

    for statement, expected in [
        (
            "SELECT id, cohort, payload FROM public.synthetic_rows ORDER BY id",
            [b"1|1|ALPHA", b"2|2|BETA"],
        ),
        ("SELECT value FROM clinic_internal_synthetic.metadata", [b"private-sentinel"]),
        ("SELECT last_value, is_called FROM public.synthetic_rows_id_seq", [b"41|t"]),
        (
            "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.synthetic_rows'::regclass",
            [b"t|t"],
        ),
    ]:
        assert rows("synthetic_source", statement) == expected
        assert rows("synthetic_restore", statement) == expected

    app_query = (
        "SET ROLE synthetic_app; SELECT payload FROM public.synthetic_rows ORDER BY id"
    )
    assert rows("synthetic_source", app_query) == [b"ALPHA"]
    denied = sql("synthetic_restore", app_query, success=False)
    assert (
        denied.returncode != 0
        and b"permission denied for schema public" in denied.stderr
    )
    sql("synthetic_restore", "GRANT USAGE ON SCHEMA public TO synthetic_app")
    still_denied = sql("synthetic_restore", app_query, success=False)
    assert still_denied.returncode != 0
    assert b"permission denied for table synthetic_rows" in still_denied.stderr
    sql("synthetic_restore", "GRANT SELECT ON public.synthetic_rows TO synthetic_app")
    assert rows("synthetic_restore", app_query) == [b"ALPHA"]

    # Exercise restored trigger and the next generated identity from actual state.
    assert (
        rows(
            "synthetic_restore",
            """
        INSERT INTO public.synthetic_rows (cohort, payload) VALUES (1, 'recovered')
        RETURNING id, payload
    """,
        )[0]
        == b"42|RECOVERED"
    )

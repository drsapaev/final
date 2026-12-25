"""Opt-in #4346 local PostgreSQL archive coverage rehearsal; no app DSN is read.

Set BACKUP_SCOPE_PG_BIN to the local PostgreSQL bin directory, then run this
file with pytest --noconftest -o addopts=. Only a new scratch cluster is used.
"""

from __future__ import annotations

import gzip
import os
import runpy
import secrets
import socket
import subprocess
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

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
    # Keep the cluster lifetime shorter than pytest's retained temp directories.
    with TemporaryDirectory(dir=tmp_path) as root:
        with _scratch_cluster(tools, user, password, Path(root)) as cluster:
            yield cluster


@contextmanager
def _scratch_cluster(tools, user, password, tmp_path):
    data = tmp_path / "cluster"
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PG")
    }
    env.update(
        PGPASSFILE=str(tmp_path / "unused.pgpass"),
        PGCONNECT_TIMEOUT="4",
    )
    env.update(LC_ALL="C", LANG="C")

    def run(name, *args, archive=None, success=True, password_override=None):
        # initdb asks twice. Both prompts must read the pipe, never a console.
        init = name == "initdb"
        startup = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        child_env = env.copy()
        if init and os.name == "nt":
            # PostgreSQL 17 simple_prompt can reopen CONIN$ in its Windows
            # subprocess. Use its standard stdin fallback for initdb only.
            child_env["OSTYPE"] = "msys"
        if name in {"psql", "pg_dump", "pg_restore", "pg_basebackup"}:
            child_env["PGPASSWORD"] = (
                password if password_override is None else password_override
            )
        # On Windows a started server can inherit pg_ctl's pipe handles.
        # Use no pipes for cluster control; server startup goes to pg.log.
        output = (
            {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
            if name == "pg_ctl"
            else {"capture_output": True}
        )
        result = subprocess.run(
            [str(tools[name]), *map(str, args)],
            input=(password + "\n").encode("ascii") * 2 if init else archive,
            env=child_env,
            timeout=45,
            creationflags=startup,
            start_new_session=init and os.name != "nt",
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
        "--pwprompt",
    )
    with _running_cluster(run, tools, user, data) as cluster:
        sql, invoke, _ = cluster
        for name in ("synthetic_source", "synthetic_negative", "synthetic_restore"):
            sql("postgres", f"CREATE DATABASE {name} TEMPLATE template0")
        yield cluster


@contextmanager
def _running_cluster(run, tools, user, data):
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        port = reserved.getsockname()[1]
    assert port not in (5432, 25432)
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

    def invoke(name, db, *args, archive=None, success=True, as_reader=None):
        role, secret = (user, None) if as_reader is None else as_reader
        return run(
            name,
            *connect[:-1],
            role,
            "-d",
            db,
            *args,
            archive=archive,
            success=success,
            password_override=secret,
        )

    invoke.port = port
    invoke.endpoint = connect
    invoke.user = user
    invoke.data = data
    invoke.tools = tools
    invoke.pg_restore = tools["pg_restore"]
    try:
        options = f"-h 127.0.0.1 -p {port} -c shared_buffers=16MB -c max_connections=20"
        options += " -c cluster_name=kosmed_recovery_1712"
        if os.name != "nt":
            options += " -c unix_socket_directories="
        run(
            "pg_ctl",
            "start",
            "-D",
            data,
            "-l",
            data.with_suffix(".log"),
            "-w",
            "-t",
            25,
            "-o",
            options,
        )
        identity = sql("postgres", "SHOW data_directory").stdout.decode().strip()
        assert Path(identity).resolve() == data.resolve()
        assert (
            sql("postgres", "SELECT inet_server_port()").stdout.strip()
            == str(port).encode()
        )
        yield sql, invoke, run
    finally:
        if (data / "postmaster.pid").is_file():
            run("pg_ctl", "stop", "-D", data, "-m", "fast", "-w", "-t", 25)


def test_service_gzip_restore_reads_back_and_rolls_back(
    scratch_pg, monkeypatch, tmp_path
):
    """Exercise the real backup, gzip and pg_restore tools on fixture databases."""
    from app.services import backup_service as service

    sql, invoke, _ = scratch_pg
    source, target = "synthetic_source", "synthetic_restore"
    password = secrets.token_hex(24)
    # Keep the ephemeral login out of psql's argv.
    invoke(
        "psql",
        "postgres",
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-f",
        "-",
        archive=(
            "CREATE ROLE synthetic_operator LOGIN NOSUPERUSER NOBYPASSRLS "
            f"NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '{password}';"
        ).encode("ascii"),
    )
    for db in (source, target):
        sql(
            db,
            "GRANT CREATE ON SCHEMA public TO synthetic_operator; "
            "SET ROLE synthetic_operator; "
            "CREATE TABLE public.synthetic_probe (value text NOT NULL)",
        )
    sql(source, "INSERT INTO public.synthetic_probe VALUES ('SYNTHETIC-restored')")
    sql(target, "INSERT INTO public.synthetic_probe VALUES ('SYNTHETIC-before')")

    def dump():
        return invoke("pg_dump", source, "-Fc", "--table=public.synthetic_probe").stdout

    def read_target():
        return sql(target, "SELECT value FROM public.synthetic_probe").stdout.strip()

    tools = {
        "pg_restore": invoke.pg_restore,
        "pg_dump": invoke.pg_restore.with_name("pg_dump" + invoke.pg_restore.suffix),
    }
    monkeypatch.setattr(service, "_resolve_pg_tool", lambda name: str(tools[name]))
    monkeypatch.setattr(
        service,
        "_get_database_url",
        lambda: f"postgresql://synthetic_operator:{password}@127.0.0.1:{invoke.port}/{target}",
    )
    monkeypatch.setattr(service.r2_uploader, "r2_configured", lambda: False)
    monkeypatch.setenv("BACKUP_COMPRESS", "true")
    monkeypatch.setenv("BACKUP_RETENTION_DAYS", "7")
    monkeypatch.setenv("MAX_BACKUPS", "10")
    svc = service.BackupService(None, str(tmp_path / "archives"))
    plain = svc.backup_dir / "synthetic.db"
    payload = dump()
    plain.write_bytes(payload)
    assert svc.verify_backup(plain.name)["valid"]
    plain.unlink()
    archive = svc.backup_dir / "synthetic.db.gz"
    original = gzip.compress(payload)
    archive.write_bytes(original)
    assert read_target() == b"SYNTHETIC-before"
    assert svc.verify_backup(archive.name)["valid"]
    restored = svc.restore_backup(archive.name)
    assert restored["success"] and read_target() == b"SYNTHETIC-restored"
    assert svc.verify_backup(restored["safety_backup"])["valid"]
    assert archive.read_bytes() == original

    sql(target, "UPDATE public.synthetic_probe SET value = 'SYNTHETIC-keep'")
    for content, error in ((original[:-4], EOFError), (gzip.compress(b""), ValueError)):
        archive.write_bytes(content)
        assert not svc.verify_backup(archive.name)["valid"]
        with pytest.raises(error):
            svc.restore_backup(archive.name)
        assert archive.read_bytes() == content
        assert read_target() == b"SYNTHETIC-keep"

    # A table-only dump has a valid TOC but its default needs a source-only
    # function. CREATE fails after DROP, so the old table must be rolled back.
    sql(
        source,
        "CREATE FUNCTION public.synthetic_default() RETURNS text LANGUAGE SQL "
        "AS $$ SELECT 'SYNTHETIC-default'::text $$; "
        "ALTER TABLE public.synthetic_probe ALTER COLUMN value "
        "SET DEFAULT public.synthetic_default()",
    )
    incomplete = gzip.compress(dump())
    archive.write_bytes(incomplete)
    assert svc.verify_backup(archive.name)["valid"]
    with pytest.raises(RuntimeError, match="pg_restore failed"):
        svc.restore_backup(archive.name)
    assert archive.read_bytes() == incomplete
    assert read_target() == b"SYNTHETIC-keep"

    # Also recover the pre-restore sentinel from the service's own safety dump.
    assert svc.restore_backup(restored["safety_backup"])["success"]
    assert read_target() == b"SYNTHETIC-before"


def _seed_cross_schema(sql):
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


def test_public_only_archive_is_not_a_recovery_of_cross_schema_dependencies(scratch_pg):
    sql, invoke, run = scratch_pg
    _seed_cross_schema(sql)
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


def test_archive_restore_success_does_not_prove_complete_rls_rows(scratch_pg):
    sql, invoke, run = scratch_pg
    reader = "synthetic_backup_reader"
    password = secrets.token_hex(24)
    assert sql("postgres", "SHOW server_version_num").stdout.strip().isdigit()
    sql(
        "postgres",
        f"CREATE ROLE {reader} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE "
        f"NOINHERIT PASSWORD '{password}'",
    )
    sql(
        "synthetic_source",
        f"""
        CREATE SCHEMA {_PRIVATE};
        CREATE SCHEMA unrelated_fixture;
        CREATE TABLE unrelated_fixture.excluded (id int);
        CREATE TABLE public.closed_rows (id int PRIMARY KEY, marker text NOT NULL);
        CREATE TABLE {_PRIVATE}.scoped_rows (
            id int PRIMARY KEY, cohort int NOT NULL, marker text NOT NULL
        );
        CREATE SEQUENCE {_PRIVATE}.independent_state;
        SELECT setval('{_PRIVATE}.independent_state', 71, true);
        INSERT INTO public.closed_rows VALUES (1, 'closed-a'), (2, 'closed-b');
        INSERT INTO {_PRIVATE}.scoped_rows VALUES
            (1, 1, 'scope-a'), (2, 2, 'scope-b'), (3, 3, 'scope-hidden');
        ALTER TABLE public.closed_rows ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.closed_rows FORCE ROW LEVEL SECURITY;
        ALTER TABLE {_PRIVATE}.scoped_rows ENABLE ROW LEVEL SECURITY;
        ALTER TABLE {_PRIVATE}.scoped_rows FORCE ROW LEVEL SECURITY;
        CREATE POLICY first_scope ON {_PRIVATE}.scoped_rows FOR SELECT TO {reader}
            USING (cohort = 1);
        CREATE POLICY second_scope ON {_PRIVATE}.scoped_rows FOR SELECT TO {reader}
            USING (cohort = 2);
        GRANT USAGE ON SCHEMA public, {_PRIVATE} TO {reader};
        GRANT SELECT ON TABLE public.closed_rows, {_PRIVATE}.scoped_rows TO {reader};
        GRANT SELECT ON SEQUENCE {_PRIVATE}.independent_state TO {reader};
        """,
    )

    def reader_rights():
        return sql(
            "synthetic_source",
            f"""
            SELECT rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolinherit
                  OR EXISTS (SELECT FROM pg_auth_members WHERE member = pg_roles.oid),
                has_schema_privilege(rolname, 'unrelated_fixture', 'USAGE'),
                has_table_privilege(rolname, '{_PRIVATE}.scoped_rows', 'INSERT')
            FROM pg_roles WHERE rolname = '{reader}'
            """,
        ).stdout.strip()

    assert reader_rights() == b"f|f|f"

    def inventory(db):
        # Synthetic writers are quiescent. Table digests are read by the
        # trusted fixture owner in one read-only snapshot, never by the reader.
        return dict(
            tuple(line.split(b"|", 1))
            for line in sql(
                db,
                f"""
                BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
                SELECT 'closed', count(*), encode(sha256(convert_to(
                    coalesce(jsonb_agg(jsonb_build_array(id,marker) ORDER BY id)::text,'[]'),
                    'UTF8')), 'hex') FROM public.closed_rows
                UNION ALL
                SELECT 'scoped', count(*), encode(sha256(convert_to(
                    coalesce(jsonb_agg(jsonb_build_array(id,cohort,marker) ORDER BY id)::text,'[]'),
                    'UTF8')), 'hex') FROM {_PRIVATE}.scoped_rows;
                SELECT 'sequence', last_value, is_called FROM {_PRIVATE}.independent_state;
                COMMIT;
                """,
            ).stdout.splitlines()
        )

    def count(value):
        return int(value.split(b"|", 1)[0])

    expected = inventory("synthetic_source")
    assert (count(expected[b"closed"]), count(expected[b"scoped"])) == (2, 3)
    assert expected[b"sequence"] == b"71|t"
    flags = (
        "--format=custom",
        "--strict-names",
        f"--schema={_PUBLIC}",
        f"--schema={_PRIVATE}",
    )
    login = (reader, password)
    from sqlalchemy.engine import URL

    runner = runpy.run_path(
        str(Path(__file__).resolve().parents[3] / "ops/scripts/backup_local_to_r2.py")
    )
    snapshot = runner["_verified_snapshot"]
    verify = runner["_verify_contents"]
    url = URL.create(
        "postgresql",
        username=reader,
        password=password,
        host="127.0.0.1",
        port=invoke.port,
        database="synthetic_source",
    )
    with pytest.raises(runner["_CoverageError"]), snapshot(url, [_PUBLIC, _PRIVATE]):
        pytest.fail("must not export a snapshot for a filtered reader")
    default = invoke(
        "pg_dump", "synthetic_source", *flags, as_reader=login, success=False
    )
    assert default.returncode != 0
    assert b"would be affected by row-level security" in default.stderr

    def restore(db):
        archive = invoke(
            "pg_dump",
            "synthetic_source",
            *flags,
            "--enable-row-security",
            as_reader=login,
        ).stdout
        toc = run("pg_restore", "--list", archive=archive).stdout
        assert b"TABLE DATA public closed_rows" in toc
        assert f"TABLE DATA {_PRIVATE} scoped_rows".encode() in toc
        assert f"SEQUENCE SET {_PRIVATE} independent_state".encode() in toc
        assert b"unrelated_fixture" not in toc
        invoke(
            "pg_restore",
            db,
            "--single-transaction",
            "--clean",
            "--if-exists",
            "--no-owner",
            "--no-privileges",
            archive=archive,
        )
        return inventory(db)

    partial = restore("synthetic_negative")
    assert (count(partial[b"closed"]), count(partial[b"scoped"])) == (0, 2)
    assert partial[b"sequence"] == expected[b"sequence"]
    assert partial != expected

    sql(
        "synthetic_source",
        f"""
        CREATE POLICY approved_closed_rows ON public.closed_rows FOR SELECT TO {reader} USING (true);
        CREATE POLICY approved_scope_rows ON {_PRIVATE}.scoped_rows FOR SELECT TO {reader} USING (true);
        """,
    )
    assert restore("synthetic_restore") == expected
    assert reader_rights() == b"f|f|f"

    with snapshot(url, [_PUBLIC, _PRIVATE]) as (token, counts, sequences):
        # Concurrent inserts belong to the next backup, not the exported view.
        sql("synthetic_source", "INSERT INTO public.closed_rows VALUES (3, 'later')")
        archive = invoke(
            "pg_dump",
            "synthetic_source",
            *flags,
            "--enable-row-security",
            "--quote-all-identifiers",
            f"--snapshot={token}",
            as_reader=login,
        ).stdout
    toc = run("pg_restore", "--list", archive=archive).stdout
    verify(archive, toc, counts, sequences, str(invoke.pg_restore))
    invoke(
        "pg_restore",
        "synthetic_restore",
        "--single-transaction",
        "--clean",
        "--if-exists",
        "--no-owner",
        "--no-privileges",
        archive=archive,
    )
    assert inventory("synthetic_restore") == expected
    sql(
        "synthetic_source",
        f"CREATE POLICY hidden ON {_PRIVATE}.scoped_rows AS RESTRICTIVE "
        f"FOR SELECT TO {reader} USING (cohort = 1)",
    )
    with pytest.raises(runner["_CoverageError"]), snapshot(url, [_PUBLIC, _PRIVATE]):
        pytest.fail("a restrictive policy must block the dump")


def _reservation(invoke):
    assert invoke.port != 5432
    path = (
        Path(__file__).resolve().parents[3]
        / "scripts/provision_windows_postgres_roles.psql"
    )
    script = path.read_text(encoding="utf-8")
    assert script.count("'clinic_prod_local'") == script.count("= 5432") == 1
    return script.replace("'clinic_prod_local'", "'synthetic_source'").replace(
        "= 5432", f"= {invoke.port}"
    )


def test_windows_role_reservation_is_atomic(scratch_pg):
    sql, invoke, _ = scratch_pg
    target = "synthetic_source"
    reserve = _reservation(invoke)
    inventory = """SELECT count(*) FROM pg_roles WHERE rolname IN
        ('clinic_prod_runtime','clinic_prod_backup','clinic_prod_migrator')"""
    assert sql("synthetic_negative", reserve, success=False).returncode
    assert sql(target, inventory).stdout.strip() == b"0"
    sql(target, "GRANT CREATE ON SCHEMA public TO PUBLIC")
    assert sql(target, reserve, success=False).returncode
    assert sql(target, inventory).stdout.strip() == b"0"
    sql(target, "REVOKE CREATE ON SCHEMA public FROM PUBLIC")
    sql(target, "CREATE ROLE clinic_prod_migrator NOLOGIN CREATEDB")
    assert sql(target, reserve, success=False).returncode
    assert sql(target, inventory).stdout.strip() == b"1"
    assert (
        sql(
            target,
            "SELECT rolcreatedb FROM pg_roles WHERE rolname='clinic_prod_migrator'",
        ).stdout.strip()
        == b"t"
    )


def _archive_runner(invoke, url, tmp_path, monkeypatch):
    from cryptography.fernet import Fernet

    backend = Path(__file__).resolve().parents[2]
    runner = runpy.run_path(str(backend.parent / "ops/scripts/backup_local_to_r2.py"))
    env = runner["main"].__globals__
    # Load the same standalone contract as the task, without importing the
    # application's engine or reading a real configuration. Only the target
    # database and port differ, both belonging to the new test cluster.
    contract = runpy.run_path(str(backend / "app/db/windows_roles.py"))
    contract["local_url"].__globals__.update(
        DATABASE="synthetic_source", PORT=invoke.port, RECOVERY_PORT=invoke.port
    )
    monkeypatch.setitem(env, "_reader_contract", lambda: contract)
    monkeypatch.setitem(
        env,
        "PG_DUMP",
        str(invoke.pg_restore.with_name("pg_dump" + invoke.pg_restore.suffix)),
    )
    monkeypatch.setitem(env, "PG_RESTORE", str(invoke.pg_restore))
    profile = tmp_path / "backup.env"
    cipher_key = Fernet.generate_key()
    profile.write_text(
        "BACKUP_DATABASE_URL="
        + url.render_as_string(hide_password=False)
        + "\nENCRYPTION_KEY="
        + cipher_key.decode(),
        encoding="utf-8",
    )
    args = [
        "--source",
        "local",
        "--schema",
        "public",
        "--dedicated-reader",
        "--preserve-existing",
        "--backup-dir",
        str(tmp_path),
        "--env-file",
        str(profile),
    ]
    return runner["main"], args, Fernet(cipher_key)


def test_isolated_windows_database_roles(scratch_pg, monkeypatch, tmp_path):
    """Use real LOGIN sessions, never SET ROLE as a substitute for authentication."""
    import shutil

    from alembic.config import Config
    from sqlalchemy import create_engine, text
    from sqlalchemy.engine import URL
    from sqlalchemy.exc import DBAPIError
    from sqlalchemy.pool import NullPool

    from alembic import command
    from app.core.config import settings
    from app.db import windows_roles as roles

    sql, invoke, _ = scratch_pg
    assert invoke.port != 5432
    target = "synthetic_source"
    monkeypatch.setattr(roles, "DATABASE", target)
    secrets_by_role = {
        role: secrets.token_hex(24)
        for role in (roles.RUNTIME, roles.READER, roles.MIGRATOR)
    }
    reserve = _reservation(invoke)
    sql(target, reserve)
    assert sql(target, reserve, success=False).returncode
    assert (
        sql(
            target,
            """SELECT count(*) FROM pg_authid r WHERE rolname IN
           ('clinic_prod_runtime','clinic_prod_backup','clinic_prod_migrator')
           AND rolpassword IS NULL AND NOT (rolcanlogin OR rolinherit OR rolsuper
           OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
           AND NOT EXISTS (SELECT FROM pg_auth_members m
                           WHERE m.member=r.oid OR m.roleid=r.oid)""",
        ).stdout.strip()
        == b"3"
    )
    # Activation is strictly a fixture operation on the disposable cluster.
    for role, secret in secrets_by_role.items():
        sql(target, f"ALTER ROLE {role} LOGIN PASSWORD '{secret}'")
    sql(
        target,
        """
        CREATE ROLE synthetic_elevated NOLOGIN CREATEDB;
        REVOKE CREATE ON SCHEMA public FROM PUBLIC;
        GRANT USAGE ON SCHEMA public TO clinic_prod_runtime, clinic_prod_backup;
        GRANT USAGE, CREATE ON SCHEMA public TO clinic_prod_migrator;
    """,
    )

    def login(role):
        url = URL.create(
            "postgresql+psycopg",
            username=role,
            password=secrets_by_role[role],
            host="127.0.0.1",
            port=invoke.port,
            database=target,
        )
        engine = create_engine(
            url, poolclass=NullPool, connect_args={"connect_timeout": 4}
        )
        roles.guard_engine(engine, role, owner="pg_database_owner")
        return engine

    runtime, reader, migrator = [
        login(r) for r in (roles.RUNTIME, roles.READER, roles.MIGRATOR)
    ]

    # Reuse the real Alembic env bootstrap with one isolated migration. No
    # repository revision or configured application DB can be selected here.
    backend = Path(__file__).resolve().parents[2]
    monkeypatch.setattr(roles, "PORT", invoke.port)
    script = tmp_path / "synthetic_alembic"
    (script / "versions").mkdir(parents=True)
    shutil.copyfile(backend / "alembic/env.py", script / "env.py")
    (script / "versions/probe.py").write_text(
        "from alembic import op\nrevision='synthetic'\ndown_revision=None\n"
        "def upgrade():\n"
        "    op.execute('CREATE TABLE public.synthetic_probe (id int primary key, visible bool)')\n",
        encoding="utf-8",
    )
    cfg = Config()
    cfg.set_main_option("script_location", str(script))
    monkeypatch.setattr(settings, "WINDOWS_POSTGRES_ROLE_SPLIT", True)
    monkeypatch.setattr(settings, "AUTO_BACKUP_ENABLED", False)
    monkeypatch.setattr(settings, "TRUSTED_DB_SCHEMA", "public")
    monkeypatch.setattr(settings, "TRUSTED_DB_SCHEMA_OWNER", "pg_database_owner")
    monkeypatch.setattr(settings, "TRUSTED_DB_RUNTIME_ROLE", roles.RUNTIME)
    monkeypatch.setattr(settings, "TRUSTED_DB_OWNER_MEMBERS", ())
    monkeypatch.setenv(
        "DATABASE_URL", runtime.url.render_as_string(hide_password=False)
    )
    path = tmp_path / "migration.env"
    monkeypatch.setattr(roles, "MIGRATION_FILE", path)
    with pytest.raises(roles.RoleBoundaryError):
        command.upgrade(cfg, "head")
    path.write_text(
        "MIGRATION_DATABASE_URL=" + migrator.url.render_as_string(hide_password=False),
        encoding="utf-8",
    )
    command.upgrade(cfg, "head")
    assert (
        sql(
            target,
            "SELECT tableowner FROM pg_tables WHERE schemaname='public' "
            "AND tablename='synthetic_probe'",
        ).stdout.strip()
        == roles.MIGRATOR.encode()
    )
    with migrator.begin() as conn:
        conn.execute(
            text("GRANT SELECT ON public.alembic_version TO clinic_prod_backup")
        )
        conn.execute(
            text("INSERT INTO public.synthetic_probe VALUES (1,true),(2,false)")
        )
        conn.execute(
            text("ALTER TABLE public.synthetic_probe ENABLE ROW LEVEL SECURITY")
        )
        conn.execute(
            text("ALTER TABLE public.synthetic_probe FORCE ROW LEVEL SECURITY")
        )
        conn.execute(
            text(
                "GRANT SELECT ON public.synthetic_probe TO clinic_prod_runtime, clinic_prod_backup"
            )
        )
        conn.execute(
            text(
                "CREATE POLICY runtime_read ON public.synthetic_probe FOR SELECT "
                "TO clinic_prod_runtime USING (visible)"
            )
        )
        conn.execute(
            text(
                "CREATE POLICY archive_read ON public.synthetic_probe FOR SELECT "
                "TO clinic_prod_backup USING (true)"
            )
        )

    sql(target, "REVOKE CREATE ON SCHEMA public FROM clinic_prod_migrator")
    for engine, count in [(runtime, 1), (reader, 2)]:
        with engine.connect() as conn:
            assert (
                conn.scalar(text("SELECT count(*) FROM public.synthetic_probe"))
                == count
            )
            assert conn.scalar(text("SELECT session_user=current_user"))
        for denied in (
            "CREATE TABLE public.denied(i int)",
            "DELETE FROM public.synthetic_probe",
            "SET ROLE clinic_prod_migrator",
        ):
            with pytest.raises(DBAPIError) as error, engine.begin() as conn:
                conn.execute(text(denied))
            assert error.value.orig.sqlstate == "42501"

    for engine, grant, revoke in [
        (
            migrator,
            "GRANT synthetic_elevated TO clinic_prod_migrator",
            "REVOKE synthetic_elevated FROM clinic_prod_migrator",
        ),
        (
            runtime,
            "ALTER DATABASE synthetic_source OWNER TO clinic_prod_migrator",
            "ALTER DATABASE synthetic_source OWNER TO CURRENT_USER",
        ),
        (
            reader,
            "GRANT clinic_prod_runtime TO clinic_prod_backup",
            "REVOKE clinic_prod_runtime FROM clinic_prod_backup",
        ),
        (
            runtime,
            "GRANT CREATE ON SCHEMA public TO clinic_prod_runtime",
            "REVOKE CREATE ON SCHEMA public FROM clinic_prod_runtime",
        ),
        (
            reader,
            "GRANT UPDATE (visible) ON public.synthetic_probe TO clinic_prod_backup",
            "REVOKE UPDATE (visible) ON public.synthetic_probe FROM clinic_prod_backup",
        ),
        (
            runtime,
            "GRANT clinic_prod_migrator TO clinic_prod_runtime",
            "REVOKE clinic_prod_migrator FROM clinic_prod_runtime",
        ),
    ]:
        sql(target, grant)
        with pytest.raises(roles.RoleBoundaryError), engine.connect():
            pytest.fail("overprivileged login accepted")
        sql(target, revoke)
        with engine.connect() as conn:
            assert conn.scalar(text("SELECT 1")) == 1

    # Exercise the scheduled runner with the real dump, encryption, verification
    # and restore path. The temporary profile is never uploaded.
    backup, args, cipher = _archive_runner(
        invoke, reader.url, invoke.data.parent, monkeypatch
    )
    sql(
        target, "GRANT UPDATE (visible) ON public.synthetic_probe TO clinic_prod_backup"
    )
    assert backup(args) == 1
    assert not list(invoke.data.parent.glob("*.dump.enc"))
    sql(
        target,
        "REVOKE UPDATE (visible) ON public.synthetic_probe FROM clinic_prod_backup",
    )
    sql(
        target,
        "CREATE POLICY synthetic_hidden ON public.synthetic_probe AS RESTRICTIVE "
        "FOR SELECT TO clinic_prod_backup USING (visible)",
    )
    with reader.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM public.synthetic_probe")) == 1
    assert backup(args) == 1
    assert not list(invoke.data.parent.glob("*.dump.enc"))
    sql(target, "DROP POLICY synthetic_hidden ON public.synthetic_probe")
    sql(target, "DROP POLICY archive_read ON public.synthetic_probe")
    assert backup(args) == 1
    assert not list(invoke.data.parent.glob("*.dump.enc"))
    sql(
        target,
        "CREATE POLICY archive_read ON public.synthetic_probe FOR SELECT "
        "TO clinic_prod_backup USING (true)",
    )
    assert backup(args) == 0
    (archive,) = list(invoke.data.parent.glob("*.dump.enc"))
    raw = cipher.decrypt(archive.read_bytes())
    invoke(
        "pg_restore",
        "synthetic_restore",
        "--no-owner",
        "--no-privileges",
        "--clean",
        "--if-exists",
        "--single-transaction",
        archive=raw,
    )
    assert (
        sql(
            "synthetic_restore", "SELECT count(*) FROM public.synthetic_probe"
        ).stdout.strip()
        == b"2"
    )


def _assert_original_boundary(sql):
    # This reader is deliberately unusable in the serving cluster.
    assert (
        sql(
            "synthetic_source",
            """SELECT NOT rolcanlogin AND NOT rolreplication
              AND NOT has_table_privilege(oid,'public.synthetic_rows','SELECT')
              AND NOT has_schema_privilege(oid,'clinic_internal_synthetic','USAGE')
              AND NOT EXISTS (SELECT FROM pg_policies WHERE schemaname='public'
                              AND policyname='archive_read')
           FROM pg_roles WHERE rolname='clinic_prod_backup'""",
        ).stdout.strip()
        == b"t"
    )
    assert (
        sql(
            "synthetic_source",
            "SET ROLE synthetic_app; SELECT payload FROM public.synthetic_rows",
        ).stdout.strip()
        == b"ALPHA"
    )


def _check_copy_export(cluster, monkeypatch, folder):
    """Only the disposable copy gets a login and a policy exposing both rows."""
    from sqlalchemy.engine import URL

    sql, invoke, run = cluster
    target = "synthetic_source"
    _assert_original_boundary(sql)
    # Capture clean structure before the temporary archive grants. The public
    # trigger needs the private schema even though its rows must stay local.
    structure = invoke("pg_dump", target, "-Fc", "--schema-only").stdout
    secret = secrets.token_hex(24)
    invoke(
        "psql",
        target,
        "-X",
        "-q",
        "-v",
        "ON_ERROR_STOP=1",
        archive=f"ALTER ROLE clinic_prod_backup LOGIN PASSWORD '{secret}';".encode(),
    )
    url = URL.create(
        "postgresql+psycopg",
        username="clinic_prod_backup",
        password=secret,
        host="127.0.0.1",
        port=invoke.port,
        database=target,
    )
    backup, args, cipher = _archive_runner(invoke, url, folder, monkeypatch)
    sql(
        target,
        """GRANT USAGE ON SCHEMA public TO clinic_prod_backup;
           GRANT SELECT ON public.synthetic_rows TO clinic_prod_backup;
           GRANT SELECT ON SEQUENCE public.synthetic_rows_id_seq TO clinic_prod_backup""",
    )
    # SELECT alone silently misses rows under forced RLS. Never publish this.
    assert backup(args) == 1
    assert not list(folder.glob("*.dump.enc"))
    sql(
        target,
        """CREATE POLICY archive_read ON public.synthetic_rows
           FOR SELECT TO clinic_prod_backup USING (true)""",
    )
    assert backup(args) == 0
    (archive,) = folder.glob("*.dump.enc")
    public = cipher.decrypt(archive.read_bytes())
    assert (
        b"clinic_internal_synthetic"
        not in run("pg_restore", "--list", archive=public).stdout
    )
    assert (
        sql(
            target,
            """SELECT NOT has_schema_privilege('clinic_prod_backup',
                                          'clinic_internal_synthetic','USAGE')
           AND NOT has_table_privilege('clinic_prod_backup',
                                       'public.synthetic_rows','UPDATE')""",
        ).stdout.strip()
        == b"t"
    )
    restore = "synthetic_restore"
    for raw, section in [
        (structure, "--section=pre-data"),
        (public, "--data-only"),
        (structure, "--section=post-data"),
    ]:
        invoke("pg_restore", restore, "--single-transaction", section, archive=raw)
    assert (
        sql(
            restore,
            """SELECT id,payload FROM public.synthetic_rows ORDER BY id;
           SELECT last_value,is_called FROM public.synthetic_rows_id_seq;
           SELECT count(*) FROM clinic_internal_synthetic.metadata;
           SET ROLE synthetic_app; SELECT count(*) FROM public.synthetic_rows""",
        ).stdout.splitlines()
        == [b"1|ALPHA", b"2|BETA", b"41|t", b"0", b"1"]
    )


def test_public_export_on_disposable_copy(scratch_pg, monkeypatch):
    """Independent logical check. This test cannot certify a physical backup."""
    sql, invoke, _ = scratch_pg
    _seed_cross_schema(sql)
    sql("synthetic_source", _reservation(invoke))
    _check_copy_export(scratch_pg, monkeypatch, invoke.data.parent)


def test_verified_physical_copy_keeps_archive_access_off_source(
    scratch_pg, monkeypatch
):
    """No configured server, external upload or fallback that omits WAL."""
    sql, invoke, run = scratch_pg
    target = "synthetic_source"
    _seed_cross_schema(sql)
    sql(target, _reservation(invoke))
    _assert_original_boundary(sql)
    for tool in ("pg_basebackup", "pg_verifybackup", "pg_waldump"):
        path = invoke.pg_restore.with_name(tool + invoke.pg_restore.suffix)
        assert path.is_file(), f"PostgreSQL 17 tool required: {tool}"
        invoke.tools[tool] = path

    # No clinic login is used as the cluster-wide snapshot identity. Only
    # this random, initdb-created test administrator can reach the source.
    mirror = invoke.data.parent / "mirror"
    assert not mirror.exists()
    run(
        "pg_basebackup",
        *invoke.endpoint,
        "--no-password",
        "-D",
        mirror,
        "--checkpoint=fast",
        "--wal-method=stream",
        "--manifest-checksums=SHA256",
    )
    run("pg_verifybackup", mirror)
    marker = mirror / "PG_VERSION"
    original = marker.read_bytes()
    assert original.strip() == b"17"
    marker.write_bytes(original.replace(b"17", b"16"))
    try:
        damaged = run("pg_verifybackup", mirror, success=False)
        assert damaged.returncode != 0 and b"PG_VERSION" in damaged.stderr
    finally:
        marker.write_bytes(original)
    run("pg_verifybackup", mirror)
    # A write after the snapshot must stay in the source. If the second
    # connection were accidentally pointed there, stop before any grants.
    sql(target, "INSERT INTO public.synthetic_rows(cohort,payload) VALUES (2,'after')")
    with _running_cluster(run, invoke.tools, invoke.user, mirror) as copy:
        copied_sql, copied_invoke, _ = copy
        assert copied_invoke.port != invoke.port
        assert (
            copied_sql(
                target,
                """SELECT NOT pg_is_in_recovery();
               SELECT count(*) FROM public.synthetic_rows;
               SELECT value FROM clinic_internal_synthetic.metadata""",
            ).stdout.splitlines()
            == [b"t", b"2", b"private-sentinel"]
        )
        _check_copy_export(copy, monkeypatch, mirror.parent)
        _assert_original_boundary(sql)
    assert not (mirror / "postmaster.pid").exists()
    assert (
        sql(
            target, "SELECT id,payload FROM public.synthetic_rows WHERE id=42"
        ).stdout.strip()
        == b"42|AFTER"
    )
    _assert_original_boundary(sql)


def test_pg1712_guarded_sessions_and_logical_backup(scratch_pg, monkeypatch, tmp_path):
    from sqlalchemy import create_engine, text
    from sqlalchemy.engine import URL
    from sqlalchemy.pool import NullPool

    from app.db import windows_roles as roles

    sql, invoke, _ = scratch_pg
    if sql("postgres", "SHOW server_version_num").stdout.strip() != b"170012":
        pytest.skip("profile requires PostgreSQL 17.12")
    monkeypatch.setattr(roles, "RECOVERY_PORT", invoke.port)
    target = "kosmed_recovery"
    # PostgreSQL considers a superuser an implicit member of every role.
    sql("postgres", "CREATE ROLE km17_admin NOLOGIN SUPERUSER")
    sql("postgres", "CREATE ROLE km17_owner NOLOGIN")
    sql("postgres", "CREATE DATABASE kosmed_recovery OWNER km17_owner")
    urls = {}
    for name in ("km17_app", "km17_reader", "km17_migrator"):
        secret = secrets.token_hex(24)
        invoke(
            "psql",
            target,
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-f",
            "-",
            archive=f"CREATE ROLE {name} LOGIN NOINHERIT PASSWORD '{secret}';".encode(),
        )
        urls[name] = URL.create(
            "postgresql+psycopg", name, secret, "127.0.0.1", invoke.port, target
        )

    def probe(name):
        engine = create_engine(urls[name], poolclass=NullPool)
        roles.guard_engine(engine, name, owner="km17_owner")
        with engine.connect() as conn:
            assert conn.scalar(text("SELECT current_user")) == name

    # The implicit owner is not the reviewed NOLOGIN schema owner.
    for role in urls:
        with pytest.raises(roles.RoleBoundaryError):
            probe(role)
    sql(target, "ALTER SCHEMA public OWNER TO km17_owner")
    sql(target, "GRANT CREATE ON SCHEMA public TO km17_migrator")
    for role in urls:
        probe(role)
    monkeypatch.setattr(roles, "RECOVERY_PORT", 1)
    with pytest.raises(roles.RoleBoundaryError):
        probe("km17_app")
    monkeypatch.setattr(roles, "RECOVERY_PORT", invoke.port)
    sql(target, "CREATE TABLE public.synthetic_probe(id int PRIMARY KEY)")
    sql(target, "INSERT INTO public.synthetic_probe VALUES (42)")
    sql(target, "GRANT SELECT ON public.synthetic_probe TO km17_reader")
    main, args, _ = _archive_runner(invoke, urls["km17_reader"], tmp_path, monkeypatch)
    assert main(args) == 1
    assert main([*args, "--pg1712"]) == 1
    if os.name == "nt":
        explicit = [
            *args,
            "--pg1712",
            "--pg-dump",
            str(invoke.tools["pg_dump"]),
            "--pg-restore",
            str(invoke.pg_restore),
        ]
        assert main(explicit) == 0
        assert len(list(tmp_path.glob("pg1712_schema_public_*.dump.enc"))) == 1
        assert not list(tmp_path.glob("local_prod*.dump.enc"))
        sql(target, "GRANT INSERT ON public.synthetic_probe TO km17_reader")
        assert main(explicit) == 1


def test_recovery_migration_requires_visible_existing_revision(scratch_pg):
    """RLS-hidden or missing version rows must not authorize baseline DDL."""
    from sqlalchemy import create_engine
    from sqlalchemy.engine import URL
    from sqlalchemy.pool import NullPool

    # Load the role contract without importing application DB settings: this
    # regression also runs in the standalone recovery CI image.
    roles = runpy.run_path(
        str(Path(__file__).resolve().parents[2] / "app/db/windows_roles.py")
    )

    sql, invoke, _ = scratch_pg
    target = "synthetic_source"
    password = secrets.token_hex(24)
    invoke(
        "psql",
        target,
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-f",
        "-",
        archive=(
            "CREATE ROLE km17_migrator LOGIN NOINHERIT " f"PASSWORD '{password}';"
        ).encode(),
    )
    engine = create_engine(
        URL.create(
            "postgresql+psycopg",
            "km17_migrator",
            password,
            "127.0.0.1",
            invoke.port,
            target,
        ),
        poolclass=NullPool,
        hide_parameters=True,
    )

    def require_revision():
        with engine.connect() as connection:
            roles["verify_recovery_migration_revision"](connection)

    def expect_rejected():
        with pytest.raises(roles["RoleBoundaryError"], match="migration revision"):
            require_revision()

    try:
        expect_rejected()  # Missing version table.
        sql(
            target,
            "CREATE TABLE public.alembic_version(version_num text PRIMARY KEY); "
            "INSERT INTO public.alembic_version VALUES ('0176_synthetic'); "
            "ALTER TABLE public.alembic_version ENABLE ROW LEVEL SECURITY; "
            "GRANT SELECT ON public.alembic_version TO km17_migrator",
        )
        expect_rejected()  # SQL SELECT permitted, but RLS hides the version.
        sql(
            target,
            "CREATE POLICY revision_read ON public.alembic_version FOR SELECT "
            "TO km17_migrator USING (true)",
        )
        require_revision()
        sql(target, "INSERT INTO public.alembic_version VALUES ('0177_synthetic')")
        expect_rejected()  # Recovery profile expects exactly one head.
        sql(target, "DELETE FROM public.alembic_version")
        expect_rejected()  # Empty visible table must not authorize bootstrap.
    finally:
        engine.dispose()

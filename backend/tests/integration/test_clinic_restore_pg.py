"""Run with scripts/test_clinic_launch_postgres.ps1 -Restore and PostgreSQL 16+ tools.

Exercise the manual clinic runbook on a second, newly created database.
Cluster roles are deliberately retained. No deployment profiles are loaded.
"""

import hashlib
import os
import re
import secrets
import subprocess
import sys
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.crud.clinic import clinic_today
from app.models.online_queue import OnlineQueueEntry
from app.models.payment import Payment
from app.models.visit import Visit
from tests.integration import test_clinic_launch_postgres as launch
from tests.integration.clinic_launch_postgres import ROOT, runtime_sessions


@contextmanager
def _empty_database(owner, runtime, *, reference=False):
    # No input parameter or environment override can select an existing target.
    purpose = "reference" if reference else "restore"
    name = f"clinic_test_{purpose}_" + secrets.token_hex(6)
    cluster = create_engine(
        owner.url.set(database="postgres"),
        isolation_level="AUTOCOMMIT",
        hide_parameters=True,
    )
    target = create_engine(owner.url.set(database=name), hide_parameters=True)
    web = create_engine(runtime.url.set(database=name), hide_parameters=True)
    try:
        with cluster.connect() as conn:
            conn.exec_driver_sql(f"CREATE DATABASE {name} TEMPLATE template0")
            try:
                with target.connect() as db:
                    assert not db.exec_driver_sql(
                        "SELECT EXISTS (SELECT FROM pg_tables WHERE schemaname='public')"
                    ).scalar_one()
                print("RESTORE blank database", name, flush=True)
                yield target, web
            finally:
                web.dispose()
                target.dispose()
                conn.exec_driver_sql(f"DROP DATABASE {name}")
                print("CLEANUP removed", purpose, "database")
    finally:
        cluster.dispose()


def _environment(workdir):
    # Avoid inherited database/service defaults, backup paths and live-restore flags.
    env = {
        k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR") if k in os.environ
    }
    env.update(
        APP_ROOT=str(workdir),
        APP_ENV="synthetic",
        LIFECYCLE_ENV_FILE=str(workdir / "unused.env"),
    )
    return env


def _lifecycle(owner, target, workdir):
    env = _environment(workdir)
    (workdir / "backend").mkdir()
    archive = workdir / "synthetic.dump"
    env.update(
        DATABASE_URL=owner.url.render_as_string(hide_password=False),
        RESTORE_DATABASE_URL=target.url.render_as_string(hide_password=False),
        BACKUP_FILE=str(archive),
    )
    for script, marker in [
        ("backup_db.py", "PASS: backup_db created"),
        ("restore_db.py", "PASS: restore_db restored"),
    ]:
        start = monotonic()
        run = subprocess.run(
            [sys.executable, str(ROOT / "ops" / "vps" / "scripts" / script)],
            env=env,
            cwd=workdir,
            capture_output=True,
            text=True,
            timeout=300,
        )
        assert run.returncode == 0 and marker in run.stdout, (script, run.returncode)
        if script == "backup_db.py":
            with archive.open("rb") as stream:
                assert stream.read(5) == b"PGDMP"
        else:
            assert "--single-transaction" in run.stdout
        print(
            marker,
            archive.name,
            archive.stat().st_size,
            "bytes",
            round(monotonic() - start, 2),
            "s",
            flush=True,
        )


def _schema_tool(engine, workdir, *flags, archive=None):
    url = engine.url
    env = _environment(workdir)
    env["PGPASSWORD"] = url.password
    return subprocess.check_output(
        [
            "pg_dump" if archive is None else "pg_restore",
            "-h",
            url.host,
            "-p",
            str(url.port),
            "-U",
            url.username,
            "-d",
            url.database,
            "--schema-only",
            *flags,
        ],
        env=env,
        timeout=240,
        stderr=subprocess.PIPE,
        input=archive,
    )


def _schema(engine, workdir):
    # Modern pg_dump randomizes the psql restriction key on every invocation.
    ddl = _schema_tool(engine, workdir).replace(b"\r\n", b"\n")
    ddl = re.sub(rb"(?m)^\\(?:un)?restrict \S+$", b"", ddl)
    # Compare complete definitions independent of object traversal order.
    sections = Counter()
    for section in ddl.rsplit(b"\n--\n-- PostgreSQL database dump complete", 1)[
        0
    ].split(b"\n--\n-- Name: "):
        header = section.partition(b"\n")[0].decode()
        sections[header, hashlib.sha256(section.strip()).hexdigest()] += 1
    return sections


def _check_schema(owner, runtime, target, workdir):
    expected, actual = _schema(owner, workdir), _schema(target, workdir)
    assert Counter(name for name, _ in expected.elements()) == Counter(
        name for name, _ in actual.elements()
    )
    assert {key for key in expected if "; Type: ACL;" in key[0]} == {
        key for key in actual if "; Type: ACL;" in key[0]
    }
    if expected != actual:
        # PostgreSQL can rewrite e.g. an array cast as casts on its elements
        # when re-parsing a CHECK or policy. Use an independent schema-only
        # round trip as the reference, never strip clauses from the comparison.
        archive = _schema_tool(owner, workdir, "--format=custom")
        with _empty_database(owner, runtime, reference=True) as (reference, _):
            _schema_tool(
                reference,
                workdir,
                "--single-transaction",
                "--clean",
                "--if-exists",
                archive=archive,
            )
            assert _schema(reference, workdir) == actual, "schema definitions differ"
    print("RESTORE matched DDL, object owners, policies and grants", flush=True)


def _snapshot(engine):
    """Compare a multiset of row digests per table and exact sequence state."""
    tables, sequences = {}, {}
    with engine.connect() as db:
        objects = db.exec_driver_sql("""
            SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname), c.relkind
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                AND c.relkind IN ('r','m','S')
        """).all()
        for name, kind in objects:
            if kind == "S":
                sequences[name] = tuple(
                    db.exec_driver_sql(
                        f"SELECT last_value, is_called FROM {name}"
                    ).one()
                )
                continue
            rows = db.exec_driver_sql(
                f"SELECT row_to_json(t)::text FROM ONLY {name} t"
            ).scalars()
            hashes = sorted(hashlib.sha256(row.encode()).digest() for row in rows)
            tables[name] = (len(hashes), hashlib.sha256(b"".join(hashes)).hexdigest())
    return tables, sequences


def _check_security(target, web):
    with target.connect() as db:
        head = db.exec_driver_sql(
            "SELECT version_num FROM public.alembic_version"
        ).scalar_one()
        policies = db.exec_driver_sql(
            "SELECT count(*) FROM pg_policies WHERE schemaname='public'"
        ).scalar_one()
        assert policies > 0
        public_tables = db.exec_driver_sql(
            "SELECT count(*) FROM pg_tables WHERE schemaname='public'"
        ).scalar_one()
    with web.connect() as db:
        active = (
            db.exec_driver_sql("""
            SELECT relname FROM pg_class
            WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p')
              AND row_security_active(oid)
        """)
            .scalars()
            .all()
        )
        assert {
            "users",
            "patients",
            "queue_entries",
            "payment_invoices",
            "diagnostic_results",
            "lab_orders",
        } <= set(active)
        assert len(active) == public_tables
        # The cashier may mark a pending invoice as paid. An invoice
        # cannot be created already paid by the restricted application login.
        assert db.exec_driver_sql("""
            SELECT has_column_privilege(current_user,'public.payment_invoices','paid_at','UPDATE')
               AND NOT has_column_privilege(current_user,'public.payment_invoices','paid_at','INSERT')
               AND NOT has_table_privilege(current_user,'public.diagnostic_results','DELETE')
        """).scalar_one()
    print(
        "RESTORE head",
        head,
        "restricted login,",
        len(active),
        "public RLS tables,",
        policies,
        "policies",
    )


def _new_visit(target, send, people, doctors, services, original):
    doctor = people["doctor"]
    results = send(doctor, "GET", f"{launch.BASE}/visits/{original}/results")
    assert len(results) == 3 and all(
        r["acknowledged"] and r["signed_at"] for r in results
    )
    assert sum(bool(r.get("lab_report_id")) for r in results) == 1
    desk = people["desk"]
    patient = send(
        desk,
        "POST",
        "/api/v1/patients/",
        {
            "first_name": "Synthetic",
            "last_name": "Recovery",
            "birth_date": "1991-01-01",
            "sex": "F",
        },
        key=str(uuid4()),
    )["id"]
    with Session(target) as db:
        day = clinic_today(db).isoformat()
    tag = launch.SPECIALTY
    cart = launch._register(
        send, desk, patient, services[tag], day, doctor_id=doctors[tag].id
    )
    visit, entry = launch._pay(target, send, people["cash"], cart)
    board = send(doctor, "GET", f"/api/v1/doctor/{tag}/queue/today")
    assert any(
        row["id"] == entry and row["visit_id"] == visit and row["patient_id"] == patient
        for row in board["entries"]
    )
    queue = f"/api/v1/doctor/queue/{entry}"
    send(doctor, "POST", queue + "/call")
    send(doctor, "POST", queue + "/start-visit")
    send(doctor, "POST", queue + "/complete", {})
    with Session(target) as db:
        assert db.get(Visit, visit).status == "completed"
        assert db.get(OnlineQueueEntry, entry).status == "served"
        assert db.query(Visit).count() == db.query(Payment).count() == 5
        assert sum(row.amount for row in db.query(Payment)) == 172000
    print(
        "RESTORE 3 signed results read, new registration, payment and visit verified, 172000 UZS total"
    )


@pytest.mark.integration
def test_clinic_restore_pg(monkeypatch):
    with launch.completed_clinic(monkeypatch) as (
        owner,
        runtime,
        send,
        people,
        doctors,
        services,
        visit,
    ):
        with (
            _empty_database(owner, runtime) as (target, web),
            TemporaryDirectory() as temp,
        ):
            workdir = Path(temp)
            source = _snapshot(owner)
            _lifecycle(owner, target, workdir)
            restored = _snapshot(target)
            assert source[0] == restored[0], "row or table mismatch"
            assert source[1] == restored[1], "sequence mismatch"
            print(
                "RESTORE matched",
                len(source[0]),
                "tables,",
                sum(t[0] for t in source[0].values()),
                "rows,",
                len(source[1]),
                "sequences",
                flush=True,
            )
            with runtime_sessions(monkeypatch, web):
                _check_security(target, web)
                _new_visit(target, send, people, doctors, services, visit)
            assert _snapshot(owner) == source
            _check_schema(owner, runtime, target, workdir)
            print("RESTORE original database unchanged after application writes")
        assert not workdir.exists()
        print("CLEANUP removed archive")

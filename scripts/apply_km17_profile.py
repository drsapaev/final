"""One offline KM17 owner transaction. No connection factory, credentials or implicit COMMIT.

The operator supplies a fresh SQLAlchemy connection and the independently
verified backup record. Never called by application startup or Alembic.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

from app.db.windows_roles import RECOVERY_DATABASE, RECOVERY_PORT
from sqlalchemy.engine import Connection

from scripts import provision_km17_guard_policies as guards
from scripts import rehearse_km17_cashier as cash
from scripts import rehearse_km17_profile as profile

_DATA = Path(r"D:\KosMedRecovery\pg1712\data")


@dataclass(frozen=True)
class RestoreProof:
    """Trusted operator inputs from a successful restore, never from the write target."""

    system_id: str
    archive_sha256: str
    baseline_sha256: str


def _require(ok: bool, message: str) -> None:
    if not ok:
        raise RuntimeError(message)


def _identity(db: Connection, system_id: str, copy_dir: Path | None) -> str:
    q = db.exec_driver_sql
    _require(
        q(
            """SELECT current_user=session_user AND current_setting('is_superuser')='on'
            AND inet_client_addr()='127.0.0.1'::inet AND inet_server_addr()='127.0.0.1'::inet
            AND current_setting('listen_addresses')='127.0.0.1'
            AND current_setting('server_version_num')='170012'
            AND current_setting('cluster_name')='kosmed_recovery_1712'
            AND current_setting('row_security')='on' AND NOT pg_is_in_recovery()
            AND current_setting('session_replication_role')='origin'
            AND pg_my_temp_schema()=0
            AND (SELECT system_identifier::text FROM pg_control_system())=%s
            AND (SELECT datdba='km17_owner'::regrole FROM pg_database WHERE datname=current_database())
            AND NOT EXISTS (SELECT FROM pg_prepared_xacts)
            AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE pid<>pg_backend_pid()
                            AND (datname=current_database() OR backend_type='client backend'))""",
            (system_id,),
        ).scalar_one()
        is True,
        "Exclusive KM17 maintenance connection required",
    )
    if copy_dir is not None:
        profile._check_target(db, system_id, copy_dir)
        return "clinic_test_cart"
    _require(
        q(
            """SELECT current_database()=%s AND inet_server_port()=%s
               AND session_user::regrole::oid=10""",
            (RECOVERY_DATABASE, RECOVERY_PORT),
        ).scalar_one()
        is True,
        "Wrong recovery database, port or bootstrap operator",
    )
    _require(
        _DATA.is_absolute()
        and Path(q("SHOW data_directory").scalar_one()) == _DATA
        and _DATA.resolve(strict=True) == _DATA,
        "Unexpected recovery directory",
    )
    profile._lock_baseline(db)
    return RECOVERY_DATABASE


def _baseline_digest(db: Connection) -> str:
    # The catalog guard pins routines, RLS and ACLs. Also bind the operation
    # to the data and sequence state of the independently restored generation.
    digest = hashlib.sha256()
    q = db.exec_driver_sql
    grants = (
        """SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,
                  rolreplication,rolbypassrls,rolconnlimit FROM pg_roles
           WHERE left(rolname,5)='km17_' ORDER BY rolname""",
        """SELECT roleid, member, grantor, admin_option, inherit_option, set_option
           FROM pg_auth_members ORDER BY roleid, member, grantor""",
        """SELECT conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid)
           FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1,2,4""",
        """SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1""",
    )
    for statement in grants:
        for record in q(statement):
            digest.update(repr(tuple(record)).encode())
    names = q(
        """SELECT n.nspname,c.relname,c.relkind FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public',%s) AND c.relkind IN ('r','S')
        ORDER BY 1,2""",
        (profile.CAP,),
    ).all()
    quote = db.dialect.identifier_preparer.quote_identifier
    for schema, name, kind in names:
        relation = f"{quote(schema)}.{quote(name)}"
        digest.update(relation.encode())
        if kind == "S":
            value = q(f"SELECT last_value,is_called FROM {relation}").one()
            digest.update(str(tuple(value)).encode())
        else:
            for row in q(f"""SELECT sha256(convert_to(to_jsonb(t)::text,'UTF8'))
                              FROM ONLY {relation} t ORDER BY 1"""):
                digest.update(row[0])
    return digest.hexdigest()


def _settings(db: Connection) -> None:
    _require(
        db.in_transaction()
        and db.dialect.name == "postgresql"
        and db.dialect.driver == "psycopg"
        and not db.connection.driver_connection.autocommit,
        "An explicit PostgreSQL transaction is required",
    )
    for setting in (
        "search_path=pg_catalog",
        "lock_timeout='2s'",
        "statement_timeout='45s'",
        "timezone='UTC'",
        "datestyle='ISO, YMD'",
        "intervalstyle='postgres'",
    ):
        db.exec_driver_sql(f"SET LOCAL {setting}")


def restored_baseline(db: Connection, *, system_id: str, data_dir: Path) -> str:
    """Capture the comparison value on a disposable restore only."""
    _settings(db)
    _require(isinstance(data_dir, Path), "Expected disposable data directory")
    _identity(db, system_id, data_dir)
    return _baseline_digest(db)


def _owned_policies(raw) -> None:
    # Called inside the same savepoint, after SET LOCAL ROLE km17_owner.
    guards._owner(raw)
    guards._apply_locked(raw)


def _apply(
    db: Connection, proof: RestoreProof, archive: Path, copy_dir: Path | None
) -> None:
    _require(
        bool(re.fullmatch("[0-9]{18,20}", proof.system_id))
        and bool(re.fullmatch("[0-9a-f]{64}", proof.archive_sha256))
        and bool(re.fullmatch("[0-9a-f]{64}", proof.baseline_sha256)),
        "Incomplete restore evidence",
    )
    _require(
        archive.is_absolute()
        and archive.is_file()
        and archive.resolve(strict=True) == archive,
        "Expected a regular backup file",
    )
    with archive.open("rb") as source:
        _require(
            hashlib.file_digest(source, "sha256").hexdigest() == proof.archive_sha256,
            "Backup generation changed",
        )
    _require(
        db.in_transaction() and not db.in_nested_transaction(),
        "Fresh outer transaction required",
    )
    with db.begin_nested():
        _settings(db)
        database = _identity(db, proof.system_id, copy_dir)
        q = db.exec_driver_sql
        _require(
            not q(
                "SELECT FROM pg_roles WHERE rolname=ANY(%s)", (list(cash.ROLES),)
            ).all(),
            "Unexpected preexisting service role",
        )
        _require(
            _baseline_digest(db) == proof.baseline_sha256,
            "Restored generation mismatch",
        )
        profile._migrate_locked(db, _owned_policies)
        cash._complete(db, profile._missing(db), database)
        _require(
            q(
                """SELECT count(*)=4 AND bool_and(relrowsecurity AND relforcerowsecurity)
                    FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY(%s)""",
                (list(profile.FINANCE),),
            ).scalar_one()
            is True,
            "Incomplete forced RLS",
        )
        _require(
            not q("""SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
                        AND relkind IN ('r','p') AND has_table_privilege('km17_app',oid,'UPDATE')""").all(),
            "Unexpected table UPDATE",
        )
        _require(
            q(
                """SELECT count(*)=2 AND bool_and(rolcanlogin AND NOT (rolsuper OR rolbypassrls
                         OR rolcreaterole OR rolcreatedb OR rolinherit OR rolreplication)
                         AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=pg_roles.oid)
                         AND NOT has_any_column_privilege(oid,'public.users','SELECT')
                         AND NOT has_any_column_privilege(oid,'public.patients','SELECT')
                         AND NOT has_any_column_privilege(oid,'public.payments','SELECT'))
                    FROM pg_roles WHERE rolname=ANY(%s)""",
                (list(cash.LOGINS),),
            ).scalar_one()
            is True,
            "Unexpected reader or migrator rights",
        )
        _require(
            q("SELECT version_num FROM public.alembic_version").all()
            == [(profile.CHAIN[-1],)],
            "Final revision mismatch",
        )


def rehearse(
    db: Connection, *, proof: RestoreProof, archive: Path, data_dir: Path
) -> None:
    """Run the owner body, only on the existing synthetic high-port target."""
    _require(isinstance(data_dir, Path), "Expected disposable data directory")
    _apply(db, proof, archive, data_dir)


def apply_recovery(db: Connection, *, proof: RestoreProof, archive: Path) -> None:
    """For a separately authorized, write-fenced window. Caller owns the transaction."""
    _apply(db, proof, archive, None)

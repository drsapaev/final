"""Ops catalogue-only preflight for the registrar cart.

This is an incomplete, proposed privilege contract, not a role provisioner or
a release admission. The CLI permits only an explicitly named disposable
loopback PostgreSQL 17 database. Never call business SQL or application startup.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

CONTRACT = Path(__file__).with_name("registrar_cart_acl.json")
OP_IDS = (
    "I01",
    "I02",
    "I03",
    "I04",
    "I05",
    "A01",
    "A02",
    "C01",
    "C02",
    "C03",
    "C04",
    "C05",
    "Q01",
    "Q02",
    "Q03",
    "Q04",
    "Q05",
    "Q06",
    "Q07",
    "R01",
    "R02",
    "R03",
    "R04",
    "L01",
)
PASS, FAIL, UNPROVEN = "PASS", "FAIL", "UNPROVEN"
CODE = re.compile(r"[A-Z][A-Z0-9_]{1,79}\Z")
IDENT = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]{0,62}\Z")
TEST_DB = re.compile(r"registrar_acl_preflight_[a-z0-9_]{1,39}\Z")
PRIVS = (
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
    "MAINTAIN",
)
COL_PRIVS = ("SELECT", "INSERT", "UPDATE", "REFERENCES")
SEQUENCE_PRIVS = ("USAGE", "SELECT", "UPDATE")

# Every query is fixed, fully qualified and limited to system metadata. Object
# names are values, not interpolated identifiers. No relation data, sequence
# advancement, policy evaluation, lock probes or business functions are used.
IDENTITY_SQL = """
SELECT session_user::text AS session_name, current_user::text AS role_name,
       pg_catalog.current_database() AS database_name,
       pg_catalog.current_setting('transaction_read_only') = 'on' AS read_only,
       pg_catalog.current_setting('transaction_isolation') = 'repeatable read' AS snapshot,
       pg_catalog.current_setting('server_version_num')::integer AS server_version,
       r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls,
       r.rolcreaterole AS createrole, r.rolcreatedb AS createdb, r.rolreplication AS replication,
       pg_catalog.pg_has_role(current_user,d.datdba,'USAGE') AS database_owner_usage,
       pg_catalog.pg_has_role(current_user,d.datdba,'SET') AS database_owner_set,
       pg_catalog.has_database_privilege(d.oid,'CREATE') AS database_create,
       pg_catalog.has_database_privilege(d.oid,'CONNECT') AS database_connect
FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d
  ON d.datname=pg_catalog.current_database()
WHERE r.rolname=current_user
"""
MEMBERS_SQL = """
SELECT r.rolname AS name, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls,
       r.rolcreaterole AS createrole, r.rolcreatedb AS createdb, r.rolreplication AS replication,
       pg_catalog.pg_has_role(current_user,r.oid,'USAGE') AS usable,
       pg_catalog.pg_has_role(current_user,r.oid,'SET') AS settable,
       EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m
              WHERE m.roleid=r.oid AND m.admin_option AND
                  (m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)
                   OR pg_catalog.pg_has_role(current_user,m.member,'SET'))) AS admin
FROM pg_catalog.pg_roles r
WHERE r.rolname<>current_user AND pg_catalog.pg_has_role(current_user,r.oid,'MEMBER')
"""
SCHEMA_SQL = """
SELECT n.nspname AS name, pg_catalog.has_schema_privilege(n.oid,'USAGE') AS usage,
       pg_catalog.has_schema_privilege(n.oid,'CREATE') AS create,
       pg_catalog.pg_has_role(current_user,n.nspowner,'USAGE') AS owner_usage,
       pg_catalog.pg_has_role(current_user,n.nspowner,'SET') AS owner_set
FROM pg_catalog.pg_namespace n WHERE n.nspname=ANY(%s)
"""
RELATION_SQL = """
SELECT c.oid, c.relname AS name, c.relkind AS kind, c.relrowsecurity AS rls,
       c.relforcerowsecurity AS force, pg_catalog.row_security_active(c.oid) AS active,
       pg_catalog.pg_has_role(current_user,c.relowner,'USAGE') AS owner_usage,
       pg_catalog.pg_has_role(current_user,c.relowner,'SET') AS owner_set,
       EXISTS(SELECT 1 FROM pg_catalog.pg_inherits i
              WHERE i.inhrelid=c.oid OR i.inhparent=c.oid) AS inherited,
       ARRAY(SELECT p FROM pg_catalog.unnest(%s::text[]) p
             WHERE pg_catalog.has_table_privilege(c.oid,p)) AS privileges,
       ARRAY(SELECT p FROM pg_catalog.unnest(%s::text[]) p
             WHERE pg_catalog.has_table_privilege(c.oid,p||' WITH GRANT OPTION')) AS grant_options,
       ARRAY(SELECT DISTINCT a.privilege_type FROM pg_catalog.aclexplode(
             COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) a
             WHERE a.grantee=0) AS public_privileges
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname=%s AND c.relname=ANY(%s) AND c.relkind IN ('r','p','v','m','f')
"""
COLUMN_SQL = """
SELECT a.attrelid AS relation_oid, a.attname AS name,
       ARRAY(SELECT p FROM pg_catalog.unnest(%s::text[]) p
             WHERE pg_catalog.has_column_privilege(a.attrelid,a.attnum,p)) AS privileges,
       ARRAY(SELECT p FROM pg_catalog.unnest(%s::text[]) p
             WHERE pg_catalog.has_column_privilege(a.attrelid,a.attnum,p||' WITH GRANT OPTION')) AS grant_options,
       ARRAY(SELECT DISTINCT x.privilege_type FROM pg_catalog.aclexplode(a.attacl) x
             WHERE x.grantee=0) AS public_privileges
FROM pg_catalog.pg_attribute a
WHERE a.attrelid=ANY(%s::oid[]) AND a.attnum>0 AND NOT a.attisdropped
"""
POLICY_SQL = """
SELECT p.polrelid AS relation_oid, p.polcmd AS command, p.polpermissive AS permissive,
       EXISTS(SELECT 1 FROM pg_catalog.unnest(p.polroles) role_id
              WHERE CASE WHEN role_id=0 THEN true
                    ELSE pg_catalog.pg_has_role(current_user,role_id,'USAGE') END) AS applicable,
       EXISTS(SELECT 1 FROM pg_catalog.unnest(p.polroles) role_id
              WHERE CASE WHEN role_id=0 THEN true
                    ELSE pg_catalog.pg_has_role(current_user,role_id,'SET') END) AS settable,
       (pg_catalog.pg_get_expr(p.polqual,p.polrelid)='true') IS TRUE AS using_true,
       (pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid)='true') IS TRUE AS check_true
FROM pg_catalog.pg_policy p WHERE p.polrelid=ANY(%s::oid[])
"""
SEQUENCE_SQL = """
WITH ownership AS (
 SELECT d.refobjid AS relation_oid,d.refobjsubid AS attnum,d.objid AS seq_oid
 FROM pg_catalog.pg_depend d
 JOIN pg_catalog.pg_class s ON s.oid=d.objid AND s.relkind='S'
 WHERE d.classid='pg_catalog.pg_class'::pg_catalog.regclass
 AND d.refclassid='pg_catalog.pg_class'::pg_catalog.regclass AND d.deptype IN ('a','i')
 AND d.refobjid=ANY(%s::oid[])
 UNION
 SELECT a.adrelid,a.adnum,d.refobjid
 FROM pg_catalog.pg_attrdef a JOIN pg_catalog.pg_depend d
 ON d.classid='pg_catalog.pg_attrdef'::pg_catalog.regclass AND d.objid=a.oid
 JOIN pg_catalog.pg_class s ON s.oid=d.refobjid AND s.relkind='S'
 WHERE d.refclassid='pg_catalog.pg_class'::pg_catalog.regclass AND a.adrelid=ANY(%s::oid[])
)
SELECT o.relation_oid,a.attname AS column_name,
       pg_catalog.has_sequence_privilege(o.seq_oid,'USAGE') AS usage,
       pg_catalog.has_sequence_privilege(o.seq_oid,'UPDATE') AS update,
       pg_catalog.pg_has_role(current_user,s.relowner,'USAGE') AS owner_usage,
       pg_catalog.pg_has_role(current_user,s.relowner,'SET') AS owner_set,
       pg_catalog.has_schema_privilege(s.relnamespace,'USAGE') AS schema_usage
FROM ownership o JOIN pg_catalog.pg_attribute a ON a.attrelid=o.relation_oid AND a.attnum=o.attnum
JOIN pg_catalog.pg_class s ON s.oid=o.seq_oid
"""
FUNCTION_SQL = """
SELECT n.nspname AS schema_name, p.proname AS name,
       ARRAY(SELECT pg_catalog.format_type(arg,NULL)
             FROM pg_catalog.unnest(p.proargtypes::oid[]) arg) AS arguments,
       pg_catalog.has_function_privilege(p.oid,'EXECUTE') AS execute,
       pg_catalog.has_schema_privilege(n.oid,'USAGE') AS schema_usage,
       pg_catalog.pg_has_role(current_user,p.proowner,'USAGE') AS owner_usage,
       pg_catalog.pg_has_role(current_user,p.proowner,'SET') AS owner_set,
       p.prosecdef AS security_definer,
       EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl,
              pg_catalog.acldefault('f',p.proowner))) a
              WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname=ANY(%s) AND p.proname=ANY(%s) AND p.prokind='f'
"""
DEFAULT_ACL_SQL = """
SELECT EXISTS(
  SELECT 1 FROM pg_catalog.pg_default_acl d
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid=d.defaclnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  WHERE (d.defaclnamespace=0 OR n.nspname=ANY(%s))
    AND (CASE WHEN a.grantee=0 THEN true
              ELSE pg_catalog.pg_has_role(current_user,a.grantee,'USAGE')
                OR pg_catalog.pg_has_role(current_user,a.grantee,'SET') END)
) AS observed
"""
TRIGGER_SQL = """
SELECT t.tgrelid AS relation_oid,t.tgname AS name,t.tgenabled AS enabled,
       t.tgdeferrable AS deferrable,t.tginitdeferred AS initially_deferred,
       p.proname AS function_name,n.nspname AS schema_name
FROM pg_catalog.pg_trigger t
JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
WHERE t.tgrelid=ANY(%s::oid[]) AND NOT t.tgisinternal
"""


def load_contract() -> dict[str, Any]:
    data = json.loads(CONTRACT.read_text(encoding="utf-8"))
    validate_contract(data)
    return data


def validate_contract(data: dict[str, Any]) -> None:
    if (
        data.get("version") != 1
        or data.get("contract_state") != "PROPOSED_METADATA_PREREQUISITES"
    ):
        raise ValueError("unsupported contract")
    # The proposal is explicitly bound to the canonical public capability
    # namespace and intended migration head; the actual DB revision and
    # opt-in 0180 privileges are not proven by this catalogue-only checker.
    if (
        data.get("application_schema") != "public"
        or data.get("private_schema")
        != "clinic_internal_5fb2309029087ddd402703a4392c9faa"
        or data.get("intended_alembic_head") != "0184_diagnostic_visit_idx"
    ):
        raise ValueError("unsupported schema or revision")
    ops = data["operations"]
    if tuple(op["id"] for op in ops) != OP_IDS:
        raise ValueError("incomplete operation matrix")
    cases = data["cases"]
    if [row["id"] for row in cases] != [f"{n:02d}" for n in range(1, 23)]:
        raise ValueError("incomplete case matrix")
    if any(not set(row["operations"]).issubset(OP_IDS) for row in cases):
        raise ValueError("invalid cases")
    for op in ops:
        if (
            not op["checks"]
            or type(op["metadata_complete"]) is not bool
            or op["metadata_complete"] != (op["id"] == "I01")
        ):
            raise ValueError("incomplete or falsely approved metadata contract")
        for check in op["checks"]:
            if check["kind"] not in {
                "identity",
                "membership",
                "schema",
                "ownership",
                "rls",
                "table",
                "table_acl",
                "columns",
                "row_lock",
                "lock_acl",
                "lock_policy",
                "rls_active",
                "sequence",
                "function",
                "trigger",
                "excess",
                "excess_table",
                "public_acl",
                "default_acl",
                "unproven",
            }:
                raise ValueError("unknown check")
            if "table" in check and not IDENT.fullmatch(check["table"]):
                raise ValueError("invalid object")
            if "name" in check and not IDENT.fullmatch(check["name"]):
                raise ValueError("invalid object")
            if "column" in check and not IDENT.fullmatch(check["column"]):
                raise ValueError("invalid column")
            if any(not IDENT.fullmatch(col) for col in check.get("columns", [])):
                raise ValueError("invalid columns")
            if "privilege" in check and check["privilege"] not in PRIVS:
                raise ValueError("invalid privilege")
            if any(p not in PRIVS for p in check.get("privileges", [])):
                raise ValueError("invalid privileges")
            if any(
                check.get(key, "public") not in ("public", "private")
                for key in ("schema", "function_schema")
            ):
                raise ValueError("invalid schema reference")
            # This proposal does not authorize a deny rule or grant policy.
            if check.get("authoritative") is True:
                raise ValueError("unapproved authoritative ACL rule")
            if check["kind"] == "unproven" and not CODE.fullmatch(
                check.get("reason", "")
            ):
                raise ValueError("invalid reason")


def aggregate(statuses: list[str]) -> str:
    if FAIL in statuses:
        return FAIL
    return PASS if statuses and all(s == PASS for s in statuses) else UNPROVEN


def result(status: str, code: str) -> tuple[str, str]:
    return status, code


def identity_result(
    row: dict[str, Any], expected_role: str, expected_db: str
) -> tuple[str, str]:
    required = (
        "session_name",
        "role_name",
        "database_name",
        "read_only",
        "snapshot",
        "server_version",
        "login",
        "superuser",
        "bypassrls",
        "createrole",
        "createdb",
        "replication",
        "database_owner_usage",
        "database_owner_set",
        "database_create",
        "database_connect",
    )
    if any(key not in row for key in required):
        return result(UNPROVEN, "IDENTITY_METADATA_UNAVAILABLE")
    if (
        row["session_name"] != expected_role
        or row["role_name"] != expected_role
        or row["database_name"] != expected_db
    ):
        return result(FAIL, "TARGET_IDENTITY_MISMATCH")
    if not row["read_only"] or not row["snapshot"]:
        return result(FAIL, "TRANSACTION_NOT_READ_ONLY_SNAPSHOT")
    if not 170000 <= row["server_version"] < 180000:
        return result(UNPROVEN, "POSTGRES_VERSION_NOT_REVIEWED")
    if (
        not row["login"]
        or not row["database_connect"]
        or any(
            row[k]
            for k in (
                "superuser",
                "bypassrls",
                "createrole",
                "createdb",
                "replication",
                "database_owner_usage",
                "database_owner_set",
                "database_create",
            )
        )
    ):
        return result(FAIL, "RUNTIME_IDENTITY_EXCESSIVE")
    return result(PASS, "IDENTITY_AND_READ_ONLY_CONFIRMED")


def _fetch(cur: Any, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    cur.execute(sql, params)
    return cur.fetchall()


def collect_catalog(
    cur: Any, contract: dict[str, Any], expected_role: str, expected_db: str
) -> dict[str, Any]:
    """Read a consistent system-catalog snapshot. Stop if target identity is wrong."""
    rows = _fetch(cur, IDENTITY_SQL)
    snap: dict[str, Any] = {"identity": rows[0] if len(rows) == 1 else {}}
    if identity_result(snap["identity"], expected_role, expected_db)[0] != PASS:
        return snap
    specs = [c for op in contract["operations"] for c in op["checks"]]
    names = sorted({c["table"] for c in specs if "table" in c})
    functions = sorted({c["name"] for c in specs if c["kind"] == "function"})
    schemas = [contract["application_schema"], contract["private_schema"]]
    snap["memberships"] = _fetch(cur, MEMBERS_SQL)
    acl_rows = _fetch(cur, DEFAULT_ACL_SQL, (schemas,))
    snap["default_acl"] = acl_rows[0]["observed"] if len(acl_rows) == 1 else None
    snap["schemas"] = {x["name"]: x for x in _fetch(cur, SCHEMA_SQL, (schemas,))}
    relations = _fetch(cur, RELATION_SQL, (list(PRIVS), list(PRIVS), schemas[0], names))
    by_oid = {x["oid"]: x for x in relations}
    snap["relations"] = {x["name"]: x for x in relations}
    for row in relations:
        row.update(columns={}, policies=[], sequences={}, triggers={})
    oids = list(by_oid)
    if oids:
        for item in _fetch(cur, COLUMN_SQL, (list(COL_PRIVS), list(COL_PRIVS), oids)):
            by_oid[item["relation_oid"]]["columns"][item["name"]] = item
        for item in _fetch(cur, POLICY_SQL, (oids,)):
            by_oid[item["relation_oid"]]["policies"].append(item)
        for item in _fetch(cur, SEQUENCE_SQL, (oids, oids)):
            by_oid[item["relation_oid"]]["sequences"].setdefault(
                item["column_name"], []
            ).append(item)
        for item in _fetch(cur, TRIGGER_SQL, (oids,)):
            by_oid[item["relation_oid"]]["triggers"][item["name"]] = item
    snap["functions"] = {
        (x["schema_name"], x["name"], tuple(x["arguments"])): x
        for x in _fetch(cur, FUNCTION_SQL, (schemas, functions))
    }
    return snap


def _all_cols(rel: dict[str, Any], privilege: str) -> bool:
    return privilege in rel["privileges"] or (
        bool(rel["columns"])
        and all(privilege in col["privileges"] for col in rel["columns"].values())
    )


def _row_policy_applies(rel: dict[str, Any], command: str) -> bool:
    return any(
        p["applicable"] and p["permissive"] and p["command"] in (command, "*")
        for p in rel["policies"]
    )


def evaluate(
    check: dict[str, Any],
    snap: dict[str, Any],
    contract: dict[str, Any],
    expected_role: str,
    expected_db: str,
) -> tuple[str, str]:
    kind = check["kind"]
    if kind == "identity":
        return identity_result(snap.get("identity", {}), expected_role, expected_db)
    if kind == "unproven":
        return result(UNPROVEN, check["reason"])
    if identity_result(snap.get("identity", {}), expected_role, expected_db)[0] != PASS:
        return result(UNPROVEN, "CATALOG_NOT_INSPECTED")
    if kind == "membership":
        rows = snap.get("memberships")
        if rows is None:
            return result(UNPROVEN, "MEMBERSHIP_METADATA_UNAVAILABLE")
        forbidden = {
            "clinic_prod_migrator",
            "clinic_prod_backup",
            "pg_database_owner",
            "pg_write_all_data",
            "pg_read_all_data",
            "pg_execute_server_program",
            "pg_read_server_files",
            "pg_write_server_files",
        }
        if any(
            row["admin"]
            or (
                (row["usable"] or row["settable"])
                and (
                    row["name"] in forbidden
                    or any(
                        row[k]
                        for k in (
                            "superuser",
                            "bypassrls",
                            "createrole",
                            "createdb",
                            "replication",
                        )
                    )
                )
            )
            for row in rows
        ):
            return result(FAIL, "PRIVILEGED_ROLE_PATH")
        if rows:
            return result(UNPROVEN, "MEMBERSHIP_ALLOWLIST_UNREVIEWED")
        return result(PASS, "NO_ROLE_MEMBERSHIP")
    if kind == "schema":
        schema = (
            contract["private_schema"]
            if check["schema"] == "private"
            else contract["application_schema"]
        )
        row = snap.get("schemas", {}).get(schema)
        if row is None or not row["usage"]:
            return result(FAIL, "SCHEMA_USAGE_MISSING")
        if row["create"] or row["owner_usage"] or row["owner_set"]:
            return result(FAIL, "SCHEMA_OWNER_OR_CREATE_ACCESS")
        return result(PASS, "SCHEMA_USAGE_AND_NO_CREATE")
    if kind == "ownership":
        rels = snap.get("relations", {}).values()
        schemas = snap.get("schemas", {}).values()
        functions = snap.get("functions", {}).values()
        sequences = (s for r in rels for seqs in r["sequences"].values() for s in seqs)
        if any(
            x["owner_usage"] or x["owner_set"]
            for x in (*rels, *schemas, *functions, *sequences)
        ):
            return result(FAIL, "OBJECT_OWNER_ROLE_REACHABLE")
        if any(
            r["grant_options"] or any(c["grant_options"] for c in r["columns"].values())
            for r in rels
        ):
            return result(FAIL, "EFFECTIVE_GRANT_OPTION")
        return result(UNPROVEN, "FULL_OBJECT_ACL_ALLOWLIST_UNREVIEWED")
    if kind == "default_acl":
        observed = snap.get("default_acl")
        if observed is None:
            return result(UNPROVEN, "DEFAULT_ACL_METADATA_UNAVAILABLE")
        return (
            result(UNPROVEN, "DEFAULT_ACL_ALLOWLIST_UNREVIEWED")
            if observed
            else result(PASS, "NO_EXPLICIT_REACHABLE_DEFAULT_ACL")
        )
    if kind == "function":
        schema = (
            contract["private_schema"]
            if check["schema"] == "private"
            else contract["application_schema"]
        )
        row = snap.get("functions", {}).get(
            (schema, check["name"], tuple(check["arguments"]))
        )
        if row is None:
            return result(FAIL, "EXACT_FUNCTION_MISSING")
        if not row["execute"] or not row["schema_usage"]:
            return result(FAIL, "FUNCTION_EXECUTE_OR_SCHEMA_USAGE_MISSING")
        if row["owner_usage"] or row["owner_set"] or row["public_execute"]:
            return result(FAIL, "FUNCTION_OWNER_OR_PUBLIC_EXECUTE")
        return result(PASS, "EXACT_FUNCTION_ACL_PRESENT")
    rel = snap.get("relations", {}).get(check.get("table"))
    if rel is None:
        return result(FAIL, "REQUIRED_RELATION_MISSING")
    if rel["kind"] not in ("r", "p"):
        return result(FAIL, "UNEXPECTED_RELATION_KIND")
    if kind == "table_acl":
        # Trusted relation locks require a table-level privilege, not merely
        # an equivalent SELECT grant on each currently existing column.
        return (
            result(PASS, "TABLE_LEVEL_ACL_PRESENT")
            if check["privilege"] in rel["privileges"]
            else result(FAIL, "TABLE_LEVEL_ACL_MISSING")
        )
    if kind == "table":
        return (
            result(PASS, "REQUIRED_TABLE_OR_ALL_COLUMN_ACL_PRESENT")
            if _all_cols(rel, check["privilege"])
            else result(FAIL, "TABLE_OR_COLUMN_ACL_MISSING")
        )
    if kind in ("columns", "excess"):
        columns = check["columns"]
        if any(col not in rel["columns"] for col in columns):
            return result(FAIL, "REQUIRED_COLUMN_MISSING")
        actual = [
            check["privilege"] in rel["columns"][col]["privileges"] for col in columns
        ]
        if kind == "columns":
            return (
                result(PASS, "REQUIRED_COLUMN_ACL_PRESENT")
                if all(actual)
                else result(FAIL, "COLUMN_ACL_MISSING")
            )
        if any(actual):
            return (
                result(FAIL, "FORBIDDEN_COLUMN_ACL_PRESENT")
                if check.get("authoritative") is True
                else result(UNPROVEN, "POTENTIALLY_EXCESSIVE_COLUMN_ACL")
            )
        return result(PASS, "CHECKED_COLUMN_ACL_ABSENT")
    if kind == "public_acl":
        observed = bool(
            rel.get("public_privileges")
            or any(c.get("public_privileges") for c in rel["columns"].values())
        )
        if observed:
            return (
                result(FAIL, "FORBIDDEN_PUBLIC_ACL_PRESENT")
                if check.get("authoritative") is True
                else result(UNPROVEN, "PUBLIC_ACL_ALLOWLIST_UNREVIEWED")
            )
        if "public_privileges" not in rel or any(
            "public_privileges" not in c for c in rel["columns"].values()
        ):
            return result(UNPROVEN, "PUBLIC_ACL_METADATA_UNAVAILABLE")
        return result(PASS, "CHECKED_PUBLIC_ACL_ABSENT")
    if kind == "excess_table":
        if set(check["privileges"]).intersection(rel["privileges"]):
            return (
                result(FAIL, "FORBIDDEN_TABLE_ACL_PRESENT")
                if check.get("authoritative") is True
                else result(UNPROVEN, "POTENTIALLY_EXCESSIVE_TABLE_ACL")
            )
        return result(PASS, "CHECKED_TABLE_ACL_ABSENT")
    if kind in ("rls", "rls_active"):
        if (
            not rel["rls"]
            or not rel["active"]
            or rel["owner_usage"]
            or rel["owner_set"]
        ):
            return result(FAIL, "RLS_NOT_EFFECTIVE_FOR_RUNTIME")
        if kind == "rls_active":
            return result(PASS, "RLS_EFFECTIVE_FOR_RUNTIME")
        if check.get("force") is None:
            return result(UNPROVEN, "FORCE_EXPECTATION_UNREVIEWED")
        if rel["force"] != check["force"]:
            return result(FAIL, "FORCE_RLS_MISMATCH")
        return result(UNPROVEN, "POLICY_BEHAVIOR_UNPROVEN")
    if kind in ("row_lock", "lock_acl", "lock_policy"):
        if any(
            col not in rel["columns"]
            or "SELECT" not in rel["columns"][col]["privileges"]
            for col in check["columns"]
        ):
            return result(FAIL, "LOCK_SELECT_ACL_MISSING")
        if not any("UPDATE" in c["privileges"] for c in rel["columns"].values()):
            return result(FAIL, "LOCK_UPDATE_ACL_MISSING")
        if kind == "lock_acl":
            return result(PASS, "LOCK_SELECT_AND_UPDATE_ACL_PRESENT")
        if (
            not rel["rls"]
            or not rel["active"]
            or rel["owner_usage"]
            or rel["owner_set"]
        ):
            return result(FAIL, "RLS_NOT_EFFECTIVE_FOR_RUNTIME")
        if not _row_policy_applies(rel, "r") or not _row_policy_applies(rel, "w"):
            return result(FAIL, "LOCK_POLICY_MISSING")
        if kind == "lock_policy":
            return result(PASS, "APPLICABLE_PERMISSIVE_LOCK_POLICIES_PRESENT")
        return result(UNPROVEN, "ROW_LOCK_BEHAVIOR_UNPROVEN")
    if kind == "sequence":
        rows = rel["sequences"].get(check["column"], [])
        if not rows:
            return result(UNPROVEN, "SEQUENCE_DEPENDENCY_UNPROVEN")
        if any(
            not row["schema_usage"] or not (row["usage"] or row["update"])
            for row in rows
        ):
            return result(FAIL, "SEQUENCE_NEXTVAL_ACL_MISSING")
        if any(row["owner_usage"] or row["owner_set"] or row["update"] for row in rows):
            return result(UNPROVEN, "SEQUENCE_UPDATE_OR_OWNER_ACCESS_UNREVIEWED")
        return result(PASS, "SEQUENCE_USAGE_ACL_PRESENT")
    if kind == "trigger":
        row = rel["triggers"].get(check["name"])
        if row is None or row["enabled"] not in ("O", "A"):
            return result(FAIL, "REQUIRED_TRIGGER_MISSING_OR_DISABLED")
        expected_schema = (
            contract["private_schema"]
            if check.get("function_schema") == "private"
            else contract["application_schema"]
        )
        if check.get("function_name") and (
            row["function_name"] != check["function_name"]
            or row["schema_name"] != expected_schema
        ):
            return result(FAIL, "TRIGGER_FUNCTION_IDENTITY_MISMATCH")
        if check.get("deferrable") is True and not (
            row["deferrable"] and row["initially_deferred"]
        ):
            return result(FAIL, "DEFERRED_TRIGGER_CONTRACT_MISMATCH")
        return result(UNPROVEN, "TRIGGER_DEFINITION_AND_BEHAVIOR_UNPROVEN")
    return result(UNPROVEN, "CHECK_NOT_IMPLEMENTED")


def assess(
    contract: dict[str, Any], snap: dict[str, Any], expected_role: str, expected_db: str
) -> dict[str, Any]:
    operations = []
    for op in contract["operations"]:
        details = []
        for index, spec in enumerate(op["checks"], 1):
            try:
                status, reason = evaluate(
                    spec, snap, contract, expected_role, expected_db
                )
            except (KeyError, TypeError, ValueError):
                status, reason = UNPROVEN, "CATALOG_METADATA_INCOMPLETE"
            details.append(
                {"id": f"{op['id']}.{index:02}", "status": status, "reason": reason}
            )
        statuses = [d["status"] for d in details]
        if not op["metadata_complete"]:
            statuses.append(UNPROVEN)
        operations.append(
            {
                "id": op["id"],
                "metadata": aggregate(statuses),
                "behavior": UNPROVEN,
                "checks": details,
            }
        )
    return {
        "version": 1,
        "contract_state": "PROPOSED_METADATA_PREREQUISITES",
        "metadata": aggregate([o["metadata"] for o in operations]),
        "behavior": UNPROVEN,
        "release_ready": False,
        "operations": operations,
    }


def failure(reason: str) -> dict[str, Any]:
    return {
        "version": 1,
        "contract_state": "PROPOSED_METADATA_PREREQUISITES",
        "metadata": UNPROVEN,
        "behavior": UNPROVEN,
        "release_ready": False,
        "reason": reason,
        "operations": [
            {"id": i, "metadata": UNPROVEN, "behavior": UNPROVEN, "checks": []}
            for i in OP_IDS
        ],
    }


def connection_settings(
    dsn: str, expected_role: str, expected_db: str
) -> dict[str, Any]:
    """Reject implicit/remote destinations; no credentials in argv or output."""
    from psycopg.conninfo import conninfo_to_dict

    if not TEST_DB.fullmatch(expected_db) or not IDENT.fullmatch(expected_role):
        raise ValueError("explicit disposable database required")
    parts = conninfo_to_dict(dsn)
    if not set(parts).issubset(
        {"host", "port", "dbname", "user", "password", "sslmode"}
    ):
        raise ValueError("unsupported connection options")
    if (
        parts.get("host") not in ("127.0.0.1", "::1")
        or parts.get("dbname") != expected_db
        or parts.get("user") != expected_role
    ):
        raise ValueError("unexpected connection target")
    if (
        not parts.get("port")
        or not 1 <= int(parts["port"]) <= 65535
        or not parts.get("password")
    ):
        raise ValueError("explicit port and password required")
    return dict(
        parts,
        hostaddr=parts["host"],
        connect_timeout=3,
        application_name="kosmed_registrar_acl_preflight",
        options="-c default_transaction_read_only=on -c search_path=pg_catalog "
        "-c statement_timeout=5000 -c lock_timeout=500 -c idle_in_transaction_session_timeout=15000",
    )


def run(dsn: str, expected_role: str, expected_db: str) -> dict[str, Any]:
    import psycopg
    from psycopg.rows import dict_row

    try:
        contract = load_contract()
        settings = connection_settings(dsn, expected_role, expected_db)
    except Exception:
        return failure("INVALID_CONTRACT_OR_EXPLICIT_TEST_TARGET")
    try:
        with psycopg.connect(**settings, autocommit=True, row_factory=dict_row) as conn:
            with conn.cursor() as cur:
                cur.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
                try:
                    snap = collect_catalog(cur, contract, expected_role, expected_db)
                    return assess(contract, snap, expected_role, expected_db)
                finally:
                    cur.execute("ROLLBACK")
    except Exception:
        # No raw exception/DSN, names, SQL, policies, or data in output.
        return failure("CATALOG_CONNECTION_OR_QUERY_FAILED")


class SafeParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        del message
        raise ValueError("invalid arguments")


def main(argv: list[str] | None = None) -> int:
    parser = SafeParser(description=__doc__)
    parser.add_argument("--expected-role", required=True)
    parser.add_argument("--expected-database", required=True)
    parser.add_argument("--synthetic-only", action="store_true", required=True)
    try:
        args = parser.parse_args(argv)
        report = run(
            os.environ.get("REGISTRAR_CART_ACL_DSN", ""),
            args.expected_role,
            args.expected_database,
        )
    except Exception:
        report = failure("INVALID_ARGUMENTS_OR_ENVIRONMENT")
    print(json.dumps(report, separators=(",", ":"), ensure_ascii=True))
    # Never treat catalogue-only output as an admission to release.
    return 1 if report["metadata"] == FAIL else 2


if __name__ == "__main__":
    sys.exit(main())

"""Repair km17 owner visibility on a disposable PostgreSQL 17.12 restore.

Run after owner mapping and all-free role provisioning, in the caller's
transaction. No grant, role change, runtime hook or production target.
"""

from app.db.capability_namespace import capability_schema_name
from psycopg import Connection, sql
from psycopg.pq import TransactionStatus

_CAP = capability_schema_name("public")
# Exact 0114 public-schema body, with just its server-specific digest parameter.
# Never execute SQL supplied by the restored database.
_BODY = r"""DECLARE pending boolean; actual_digest text; actual_count integer; visibility_ok boolean;
        BEGIN
          IF p_visit_id IS NULL OR p_visit_id <= 0 THEN
            RAISE EXCEPTION 'Invalid visit identifier';
          END IF;
          LOCK TABLE public.all_free_requests, public.all_free_request_lines,
                     public.all_free_request_events IN ACCESS SHARE MODE;
          SELECT count(*), pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.string_agg(
            pg_catalog.concat_ws('|', c.relname, p.polname, p.polcmd::text,
              p.polpermissive::text, p.polroles::text,
              COALESCE(pg_catalog.pg_get_expr(p.polqual,p.polrelid),'<null>'),
              COALESCE(pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid),'<null>')),
            E'\n' ORDER BY c.relname,p.polname), 'UTF8')), 'hex')
          INTO actual_count, actual_digest
          FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid=p.polrelid
          JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public'
            AND c.relname IN ('all_free_requests','all_free_request_lines','all_free_request_events')
            AND p.polname IN ('allfree_template_select','allfree_template_insert');
          IF actual_count <> 6 OR actual_digest IS DISTINCT FROM '__PIN__' THEN
            RAISE EXCEPTION 'All-free policy templates changed';
          END IF;
          -- FORCE RLS applies to a non-bypass owner. Verify an unconditional
          -- applicable SELECT policy and exclude restrictive policies before
          -- interpreting an absent row as permission to proceed.
          SELECT count(*)=3 AND COALESCE(bool_and(c.relrowsecurity AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive
              AND p.polcmd IN ('r','*') AND pg_catalog.pg_get_expr(p.polqual,p.polrelid)='true'
              AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) rid
                WHERE CASE WHEN rid=0 THEN true ELSE pg_catalog.pg_has_role(CURRENT_USER,rid,'MEMBER') END)
          ) AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND NOT p.polpermissive
              AND p.polcmd IN ('r','*') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) rid
                WHERE CASE WHEN rid=0 THEN true ELSE pg_catalog.pg_has_role(CURRENT_USER,rid,'MEMBER') END)
          )),false) INTO visibility_ok FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relname IN ('all_free_requests','all_free_request_lines','all_free_request_events');
          IF visibility_ok IS NOT TRUE THEN RAISE EXCEPTION 'Incomplete all-free visibility'; END IF;
          SELECT EXISTS (
            SELECT 1 FROM public.all_free_requests r
            WHERE r.visit_id = p_visit_id AND r.status = 'pending'
          ) INTO pending;
          RETURN pending;
        END;"""


def _require(ok: bool, message: str) -> None:
    if not ok:
        raise RuntimeError(message)


def _target(db: Connection) -> None:
    _require(
        db.execute(
            """SELECT current_database()='clinic_test_cart' AND session_user='synthetic_admin'
               AND inet_server_port()>40000"""
        ).fetchone() == (True,),
        "Expected dedicated restore with restricted owner and runtime",
    )
    _owner(db)


def _owner(db: Connection) -> None:
    _require(
        db.execute(
            """SELECT current_user='km17_owner'
            AND inet_server_addr()='127.0.0.1'::inet AND inet_client_addr()='127.0.0.1'::inet
            AND current_setting('cluster_name')='kosmed_recovery_1712'
            AND current_setting('server_version_num')='170012'
            AND current_setting('row_security')='on'
            AND current_setting('session_replication_role')='origin' AND NOT pg_is_in_recovery()
            AND NOT (o.rolcanlogin OR o.rolsuper OR o.rolbypassrls OR o.rolcreaterole)
            AND NOT (a.rolsuper OR a.rolbypassrls OR a.rolcreaterole)
            AND NOT pg_has_role(a.oid, o.oid, 'MEMBER')
            AND NOT EXISTS (SELECT FROM pg_roles m WHERE NOT m.rolsuper AND m.oid<>o.oid
                            AND pg_has_role(m.oid, o.oid, 'MEMBER'))
            AND (SELECT count(*)=2 FROM pg_namespace n WHERE n.nspname IN ('public', %s)
                 AND n.nspowner=o.oid AND NOT has_schema_privilege(a.oid,n.oid,'CREATE'))
            FROM pg_roles o, pg_roles a WHERE o.rolname=current_user AND a.rolname='km17_app'""",
            (_CAP,),
        ).fetchone() == (True,),
        "Expected dedicated restore with restricted owner and runtime",
    )
    _require(
        db.execute("SELECT version_num FROM public.alembic_version").fetchall()
        == [("0184_diagnostic_visit_idx",)],
        "Unexpected migration head",
    )


def _pin(db: Connection) -> None:
    # Hash the actual definitions twice. The sole tolerated difference is
    # replacing the previous pg_database_owner OID in all six role arrays.
    old, new, valid = db.execute(
        r"""WITH templates AS (
            SELECT c.relname, p.polname, p.polcmd, p.polpermissive, p.polroles,
                   c.relowner, c.relrowsecurity,
                   coalesce(pg_get_expr(p.polqual,p.polrelid),'<null>') AS qual,
                   coalesce(pg_get_expr(p.polwithcheck,p.polrelid),'<null>') AS chk
            FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
            WHERE c.relnamespace='public'::regnamespace
              AND c.relname IN ('all_free_requests','all_free_request_lines','all_free_request_events')
              AND p.polname IN ('allfree_template_select','allfree_template_insert')
        ), hashes AS (
            SELECT previous, encode(sha256(convert_to(string_agg(concat_ws('|',
                relname,polname,polcmd::text,polpermissive::text,
                CASE WHEN previous THEN ARRAY['pg_database_owner'::regrole::oid]::text
                     ELSE polroles::text END,qual,chk),E'\n' ORDER BY relname,polname),
                'UTF8')),'hex') AS digest,
                count(*)=6 AND bool_and(relowner=current_user::regrole AND relrowsecurity
                    AND polroles=ARRAY[relowner] AND polpermissive AND
                    ((polname='allfree_template_select' AND polcmd='r' AND qual='true')
                      OR (polname='allfree_template_insert' AND polcmd='a'))) AS valid
            FROM templates CROSS JOIN (VALUES (true),(false)) AS mode(previous)
            GROUP BY previous
        )
        SELECT max(digest) FILTER (WHERE previous),max(digest) FILTER (WHERE NOT previous),
               bool_and(valid) FROM hashes"""
    ).fetchone()
    _require(valid is True, "Unexpected all-free template ownership")
    row = db.execute(
        """SELECT prosrc FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
           WHERE p.oid=to_regprocedure(%s) AND p.proowner=current_user::regrole
             AND l.lanname='plpgsql' AND p.prosecdef AND NOT p.proretset
             AND p.prorettype='boolean'::regtype AND p.prokind='f'
             AND p.proconfig=ARRAY['search_path=pg_catalog','row_security=on']
             AND p.provolatile='v' AND NOT p.proisstrict AND NOT p.proleakproof
             AND has_function_privilege('km17_app', p.oid, 'EXECUTE')
             AND NOT EXISTS (
                 SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                 WHERE a.grantee<>p.proowner AND (a.grantee<>'km17_app'::regrole
                      OR a.privilege_type<>'EXECUTE' OR a.is_grantable)
             )""",
        (_CAP + ".all_free_pending_exists(integer)",),
    ).fetchone()
    _require(row is not None, "Unexpected all-free guard properties")
    installed = row[0].replace("\r\n", "\n").strip()
    expected = _BODY.replace("__PIN__", new)
    if installed != expected:
        _require(installed == _BODY.replace("__PIN__", old), "All-free template or guard drift")
        db.execute(
            sql.SQL("""CREATE OR REPLACE FUNCTION {}.all_free_pending_exists(p_visit_id integer)
                RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
                SET search_path=pg_catalog SET row_security=on AS {}""").format(
                sql.Identifier(_CAP), sql.Literal(expected)
            )
        )
    db.execute(sql.SQL("SELECT {}.all_free_pending_exists(1)").format(sql.Identifier(_CAP)))


def _cart(db: Connection, table: str) -> None:
    name = "public." + table
    _require(
        db.execute(
            """SELECT relkind='r' AND relowner=current_user::regrole AND relrowsecurity
                      AND relforcerowsecurity AND row_security_active(oid)
               FROM pg_class WHERE oid=%s::regclass""",
            (name,),
        ).fetchone() == (True,),
        "Expected forced invoice RLS",
    )
    # 0176 allows reads inside triggers only. Retarget its embedded comparison,
    # which ALTER POLICY ... TO alone does not change. Reject additional gates.
    rows = db.execute(
        """SELECT polname, polpermissive, polcmd::text, polroles=ARRAY[current_user::regrole::oid],
                  pg_get_expr(polqual,polrelid)
           FROM pg_policy WHERE polrelid=%s::regclass AND (
             polname='financial_fence_read' OR (polcmd IN ('r','*') AND EXISTS (
               SELECT FROM unnest(polroles) r WHERE CASE WHEN r=0 THEN true
                    ELSE pg_has_role(current_user,r,'MEMBER') END)))""",
        (name,),
    ).fetchall()
    previous = "((CURRENT_USER = 'pg_database_owner'::name) AND (pg_trigger_depth() > 0))"
    expected = previous.replace("pg_database_owner", "km17_owner")
    _require(
        len(rows) == 1
        and rows[0][:4] == ("financial_fence_read", True, "r", True)
        and rows[0][4] in (previous, expected),
        "Unexpected invoice owner policy",
    )
    if rows[0][4] == previous:
        db.execute(
            sql.SQL("""ALTER POLICY financial_fence_read ON public.{}
                        USING (CURRENT_USER='km17_owner' AND pg_catalog.pg_trigger_depth()>0)""")
            .format(sql.Identifier(table))
        )


def provision(db: Connection) -> None:
    """Savepoint-bounded. The caller decides whether to commit the whole profile."""
    _require(db.info.transaction_status == TransactionStatus.INTRANS, "Transaction required")
    with db.transaction():
        path, timeout = db.execute(
            "SELECT current_setting('search_path'),current_setting('lock_timeout')"
        ).fetchone()
        db.execute("SET LOCAL search_path=pg_catalog")
        db.execute("SET LOCAL lock_timeout='2s'")
        _target(db)
        _apply_locked(db)
        db.execute(
            "SELECT set_config('search_path',%s,true),set_config('lock_timeout',%s,true)",
            (path, timeout),
        )


def _apply_locked(db: Connection) -> None:
    """Shared policy changes inside an already validated owner transaction."""
    db.execute("""LOCK TABLE public.all_free_requests, public.all_free_request_lines,
               public.all_free_request_events, public.payment_invoices,
               public.payment_invoice_visits IN ACCESS EXCLUSIVE MODE""")
    _pin(db)
    for table in ("payment_invoices", "payment_invoice_visits"):
        _cart(db, table)

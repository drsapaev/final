"""Frozen 0118 financial capability definitions and trigger identity checks.

These reviewed templates are independent of database catalog contents. An
operator must drain traffic while database roles, functions, or triggers change.
"""
from __future__ import annotations

from sqlalchemy import text

_BODY_TEMPLATES = {'financial_encounter_generation_fence': '      BEGIN\n'
                                         "        IF TG_OP = 'INSERT' THEN\n"
                                         '          NEW.generation := '
                                         "pg_catalog.nextval(pg_catalog.format('%I.encounter_financial_generation_seq', "
                                         'TG_TABLE_SCHEMA)::pg_catalog.regclass);\n'
                                         '        ELSIF NEW.generation IS DISTINCT FROM OLD.generation AND '
                                         'pg_catalog.pg_trigger_depth() <= 1 THEN\n'
                                         "          RAISE EXCEPTION 'Encounter generation is server "
                                         "controlled';\n"
                                         '        END IF;\n'
                                         '        RETURN NEW;\n'
                                         '      END',
 'financial_lock_rows': '\n'
                        '          DECLARE result integer[];\n'
                        '          BEGIN\n'
                        '            IF ids IS NULL OR pg_catalog.cardinality(ids)>1000 OR EXISTS\n'
                        '              (SELECT 1 FROM pg_catalog.unnest(ids) x WHERE x IS NULL OR x<=0) '
                        'THEN\n'
                        "              RAISE EXCEPTION 'Invalid financial lock request';\n"
                        '            END IF;\n'
                        "            IF kind='visit' THEN\n"
                        '              SELECT ARRAY(SELECT id FROM \x00I.visits WHERE id=ANY(ids) ORDER BY '
                        'id FOR UPDATE NOWAIT) INTO result;\n'
                        "            ELSIF kind='encounter' THEN\n"
                        '              SELECT ARRAY(SELECT id FROM \x00I.encounters WHERE id=ANY(ids) ORDER '
                        'BY id FOR UPDATE NOWAIT) INTO result;\n'
                        "            ELSIF kind='invoice' THEN\n"
                        '              SELECT ARRAY(SELECT id FROM \x00I.payment_invoices WHERE id=ANY(ids) '
                        'ORDER BY id FOR UPDATE NOWAIT) INTO result;\n'
                        "            ELSE RAISE EXCEPTION 'Invalid financial lock kind'; END IF;\n"
                        '            RETURN result;\n'
                        '          END\n'
                        '        ',
 'financial_probe_group': '\n'
                          '          DECLARE members integer[]; lines integer[]; invoices integer[]; links '
                          'integer[];\n'
                          '                  pending integer[]; history boolean; policy_safe boolean; '
                          'triggers_safe boolean;\n'
                          '          BEGIN\n'
                          '            IF encounter_id_input IS NULL OR encounter_id_input<=0 THEN RAISE '
                          "EXCEPTION 'Invalid encounter'; END IF;\n"
                          '            LOCK TABLE \x00I.visits, \x00I.encounters, \x00I.visit_services,\n'
                          '              \x00I.payment_invoices, \x00I.payment_invoice_visits, '
                          '\x00I.payments,\n'
                          '              \x00I.payment_visits, \x00I.payment_webhooks, '
                          '\x00I.payment_transactions,\n'
                          '              \x00I.invoices, \x00I.provider_active_visit_reservations,\n'
                          '              \x00I.provider_attempt_visits, '
                          '\x00I.provider_reconciliation_events,\n'
                          '              \x00I.all_free_requests IN ACCESS SHARE MODE;\n'
                          '            -- A role-visible policy is required for every RLS table. An extra\n'
                          '            -- restrictive policy or a removed policy is a closed failure.\n'
                          '            SELECT count(*)=14 AND COALESCE(bool_and(NOT c.relrowsecurity OR (\n'
                          '              EXISTS (SELECT 1 FROM pg_catalog.pg_policy p\n'
                          '                WHERE p.polrelid=c.oid AND p.polpermissive AND p.polcmd IN '
                          "('r','*')\n"
                          '                  AND (SELECT oid FROM pg_catalog.pg_roles WHERE '
                          'rolname=CURRENT_USER)=ANY(p.polroles)\n'
                          "                  AND pg_catalog.pg_get_expr(p.polqual,p.polrelid)='true')\n"
                          '              AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p\n'
                          '                WHERE p.polrelid=c.oid AND NOT p.polpermissive AND p.polcmd IN '
                          "('r','*')\n"
                          '                  AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) '
                          'role_id\n'
                          '                    WHERE CASE WHEN role_id=0 THEN true ELSE '
                          "pg_catalog.pg_has_role(CURRENT_USER,role_id,'MEMBER') END))\n"
                          '            )),false) INTO policy_safe\n'
                          '            FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON '
                          'n.oid=c.relnamespace\n'
                          '            WHERE n.oid=(SELECT relnamespace FROM pg_catalog.pg_class\n'
                          "                         WHERE oid='\x00L.encounters'::pg_catalog.regclass)\n"
                          '              AND c.relname IN '
                          "('visits','encounters','visit_services','payment_invoices',\n"
                          '                '
                          "'payment_invoice_visits','payments','payment_visits','payment_webhooks','payment_transactions',\n"
                          '                '
                          "'invoices','provider_active_visit_reservations','provider_attempt_visits',\n"
                          "                'provider_reconciliation_events','all_free_requests');\n"
                          "            IF policy_safe IS NOT TRUE THEN RAISE EXCEPTION 'Incomplete financial "
                          "capability visibility'; END IF;\n"
                          "            SELECT count(*)=7 AND COALESCE(bool_and(t.tgenabled IN ('O','A')\n"
                          "              AND NOT t.tgisinternal AND t.tgqual IS NULL AND t.tgattr::text=''\n"
                          '              AND t.tgtype=expected.trigger_type AND '
                          'p.proname=expected.function_name\n'
                          '              AND p.proowner=(SELECT oid FROM pg_catalog.pg_roles WHERE '
                          'rolname=CURRENT_USER)\n'
                          '              AND p.prosecdef AND pg_catalog.cardinality(p.proconfig)=2\n'
                          "              AND 'search_path=pg_catalog'=ANY(p.proconfig) AND "
                          "'row_security=on'=ANY(p.proconfig)\n"
                          '              AND NOT EXISTS (SELECT 1 FROM '
                          "pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) "
                          'a\n'
                          "                WHERE a.grantee=0 AND a.privilege_type='EXECUTE')),false) INTO "
                          'triggers_safe\n'
                          '            FROM (VALUES\n'
                          '              '
                          "('encounters','trg_financial_encounter_generation',23,'financial_encounter_generation_fence'),\n"
                          '              '
                          "('visits','trg_financial_visit_membership',29,'financial_visit_membership_fence'),\n"
                          '              '
                          "('payment_invoice_visits','trg_financial_invoice_link',29,'financial_visit_reference_fence'),\n"
                          '              '
                          "('payments','trg_financial_payment',29,'financial_visit_reference_fence'),\n"
                          '              '
                          "('payment_visits','trg_financial_payment_link',29,'financial_visit_reference_fence'),\n"
                          '              '
                          "('payment_invoices','trg_financial_invoice',25,'financial_visit_reference_fence'),\n"
                          '              '
                          "('invoices','trg_financial_billing_invoice',29,'financial_visit_reference_fence')\n"
                          '            ) AS expected(table_name, trigger_name, trigger_type, function_name)\n'
                          '            JOIN pg_catalog.pg_class c ON c.relnamespace=(SELECT relnamespace '
                          'FROM pg_catalog.pg_class\n'
                          "                  WHERE oid='\x00L.encounters'::pg_catalog.regclass) AND "
                          'c.relname=expected.table_name\n'
                          '            JOIN pg_catalog.pg_trigger t ON t.tgrelid=c.oid AND '
                          't.tgname=expected.trigger_name\n'
                          '            JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid;\n'
                          '            IF triggers_safe IS NOT TRUE OR '
                          "pg_catalog.current_setting('session_replication_role')<>'origin' THEN\n"
                          "              RAISE EXCEPTION 'Financial writer fence is unavailable';\n"
                          '            END IF;\n'
                          '            SELECT ARRAY(SELECT id FROM \x00I.visits WHERE '
                          'encounter_id=encounter_id_input ORDER BY id) INTO members;\n'
                          '            SELECT ARRAY(SELECT id FROM \x00I.visit_services WHERE '
                          'visit_id=ANY(members) ORDER BY id) INTO lines;\n'
                          '            SELECT ARRAY(SELECT DISTINCT invoice_id FROM '
                          '\x00I.payment_invoice_visits WHERE visit_id=ANY(members) ORDER BY invoice_id) '
                          'INTO invoices;\n'
                          '            SELECT ARRAY(SELECT id FROM \x00I.payment_invoice_visits WHERE '
                          'invoice_id=ANY(invoices) ORDER BY id) INTO links;\n'
                          '            PERFORM id FROM \x00I.all_free_requests WHERE visit_id=ANY(members) '
                          "AND status='pending' ORDER BY id FOR UPDATE NOWAIT;\n"
                          '            SELECT ARRAY(SELECT id FROM \x00I.all_free_requests WHERE '
                          "visit_id=ANY(members) AND status='pending' ORDER BY id) INTO pending;\n"
                          '            SELECT EXISTS (SELECT 1 FROM \x00I.payments p WHERE '
                          'p.visit_id=ANY(members)\n'
                          '                OR EXISTS (SELECT 1 FROM \x00I.payment_visits pv WHERE '
                          'pv.payment_id=p.id AND pv.visit_id=ANY(members)))\n'
                          '              OR EXISTS (SELECT 1 FROM \x00I.payment_webhooks WHERE '
                          'visit_id=ANY(members))\n'
                          '              OR EXISTS (SELECT 1 FROM \x00I.payment_transactions WHERE '
                          'visit_id=ANY(members))\n'
                          '              OR EXISTS (SELECT 1 FROM \x00I.invoices WHERE '
                          'visit_id=ANY(members))\n'
                          '              OR EXISTS (SELECT 1 FROM \x00I.provider_active_visit_reservations '
                          'WHERE visit_id=ANY(members))\n'
                          '              OR EXISTS (SELECT 1 FROM \x00I.provider_attempt_visits WHERE '
                          'visit_id_snapshot=ANY(members))\n'
                          '              OR EXISTS (SELECT 1 FROM \x00I.provider_reconciliation_events r\n'
                          '                WHERE r.invoice_id_snapshot=ANY(invoices) OR '
                          "r.target_kind='unmatched') INTO history;\n"
                          '            RETURN '
                          "pg_catalog.jsonb_build_object('members',members,'lines',lines,'invoices',invoices,\n"
                          '                                                  '
                          "'links',links,'pending',pending,'history',history);\n"
                          '          END\n'
                          '        ',
 'financial_visit_membership_fence': '      DECLARE old_enc integer; new_enc integer; locked_count integer;\n'
                                     '      BEGIN\n'
                                     "        IF TG_OP = 'UPDATE' AND ROW(OLD.encounter_id, OLD.patient_id)\n"
                                     '          IS NOT DISTINCT FROM ROW(NEW.encounter_id, NEW.patient_id) '
                                     'THEN RETURN NEW; END IF;\n'
                                     "        IF TG_OP <> 'INSERT' THEN old_enc := OLD.encounter_id; END "
                                     'IF;\n'
                                     "        IF TG_OP <> 'DELETE' THEN new_enc := NEW.encounter_id; END "
                                     'IF;\n'
                                     "        EXECUTE pg_catalog.format('SELECT count(*) FROM (SELECT id "
                                     'FROM %I.encounters WHERE id IN ($1,$2) ORDER BY id FOR UPDATE NOWAIT) '
                                     "locked', TG_TABLE_SCHEMA)\n"
                                     '          INTO locked_count USING old_enc, new_enc;\n'
                                     '        IF locked_count <> (SELECT count(DISTINCT x) FROM '
                                     'pg_catalog.unnest(ARRAY[old_enc,new_enc]) x WHERE x IS NOT NULL) THEN\n'
                                     "          RAISE EXCEPTION 'Encounter membership changed';\n"
                                     '        END IF;\n'
                                     "        EXECUTE pg_catalog.format('UPDATE %I.encounters SET "
                                     "generation=pg_catalog.nextval(pg_catalog.format(''%%I.encounter_financial_generation_seq'', "
                                     "$3)::pg_catalog.regclass) WHERE id IN ($1,$2)', TG_TABLE_SCHEMA)\n"
                                     '          USING old_enc, new_enc, TG_TABLE_SCHEMA;\n'
                                     "        IF TG_OP='DELETE' THEN RETURN OLD; END IF;\n"
                                     '        RETURN NEW;\n'
                                     '      END',
 'financial_visit_reference_fence': '      DECLARE old_visit integer; new_visit integer; old_invoice '
                                    'integer; new_invoice integer;\n'
                                    '              ids integer[]; locked_count integer;\n'
                                    '      BEGIN\n'
                                    "        IF TG_TABLE_NAME = 'payment_invoices' THEN\n"
                                    "          EXECUTE pg_catalog.format('SELECT COALESCE(array_agg(DISTINCT "
                                    'visit_id ORDER BY visit_id), ARRAY[]::integer[]) FROM '
                                    "%I.payment_invoice_visits WHERE invoice_id=$1', TG_TABLE_SCHEMA)\n"
                                    '            INTO ids USING OLD.id;\n'
                                    '        ELSE\n'
                                    "          IF TG_OP <> 'INSERT' THEN old_visit := OLD.visit_id; END IF;\n"
                                    "          IF TG_OP <> 'DELETE' THEN new_visit := NEW.visit_id; END IF;\n"
                                    '          SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), '
                                    'ARRAY[]::integer[])\n'
                                    '            INTO ids FROM pg_catalog.unnest(ARRAY[old_visit,new_visit]) '
                                    'x WHERE x IS NOT NULL;\n'
                                    '        END IF;\n'
                                    "        EXECUTE pg_catalog.format('SELECT count(*) FROM (SELECT id FROM "
                                    "%I.visits WHERE id = ANY($1) ORDER BY id FOR UPDATE NOWAIT) locked', "
                                    'TG_TABLE_SCHEMA)\n'
                                    '          INTO locked_count USING ids;\n'
                                    '        IF locked_count <> pg_catalog.cardinality(ids) THEN RAISE '
                                    "EXCEPTION 'Visit reference changed'; END IF;\n"
                                    "        IF TG_TABLE_NAME = 'payment_invoice_visits' THEN\n"
                                    "          IF TG_OP <> 'INSERT' THEN old_invoice := OLD.invoice_id; END "
                                    'IF;\n'
                                    "          IF TG_OP <> 'DELETE' THEN new_invoice := NEW.invoice_id; END "
                                    'IF;\n'
                                    "          EXECUTE pg_catalog.format('SELECT count(*) FROM (SELECT id "
                                    'FROM %I.payment_invoices WHERE id IN ($1,$2) ORDER BY id FOR UPDATE '
                                    "NOWAIT) locked', TG_TABLE_SCHEMA)\n"
                                    '            INTO locked_count USING old_invoice, new_invoice;\n'
                                    '          IF locked_count <> (SELECT count(DISTINCT x) FROM '
                                    'pg_catalog.unnest(ARRAY[old_invoice,new_invoice]) x WHERE x IS NOT '
                                    'NULL) THEN\n'
                                    "            RAISE EXCEPTION 'Invoice reference changed';\n"
                                    '          END IF;\n'
                                    '        END IF;\n'
                                    "        IF TG_OP='DELETE' THEN RETURN OLD; END IF;\n"
                                    '        RETURN NEW;\n'
                                    '      END'}


def expected_financial_bodies(quoted_schema: str) -> dict[str, str]:
    if not isinstance(quoted_schema, str) or not quoted_schema or "\x00" in quoted_schema:
        raise ValueError("A quoted financial schema is required")
    escaped = quoted_schema.replace("'", "''")
    return {name: body.replace("\x00L", escaped).replace("\x00I", quoted_schema).strip()
            for name, body in _BODY_TEMPLATES.items()}


_TRIGGER_BINDINGS = {
    ("encounters", "trg_financial_encounter_generation"): (23, "financial_encounter_generation_fence"),
    ("visits", "trg_financial_visit_membership"): (29, "financial_visit_membership_fence"),
    ("payment_invoice_visits", "trg_financial_invoice_link"): (29, "financial_visit_reference_fence"),
    ("payments", "trg_financial_payment"): (29, "financial_visit_reference_fence"),
    ("payment_visits", "trg_financial_payment_link"): (29, "financial_visit_reference_fence"),
    ("payment_invoices", "trg_financial_invoice"): (25, "financial_visit_reference_fence"),
    ("invoices", "trg_financial_billing_invoice"): (29, "financial_visit_reference_fence"),
}


# A single fresh snapshot for the principal, function definitions and
# trigger bindings. FULL JOIN ON false concatenates both typed row sets
# without repeating large function bodies for triggers sharing a function.
_CATALOG = """
    , functions AS (
      SELECT 'pg_catalog.trigger'::pg_catalog.regtype::oid AS trigger_type,
        'pg_catalog.text'::pg_catalog.regtype::oid AS text_type,
        'pg_catalog.int4'::pg_catalog.regtype::oid AS int_type,
        'pg_catalog.int4[]'::pg_catalog.regtype::oid AS int_array_type,
        'pg_catalog.jsonb'::pg_catalog.regtype::oid AS json_type,
        p.oid,p.proname,p.pronargs,p.proowner,p.prosecdef,p.prokind,p.provolatile,p.proconfig,p.prosrc,
        p.prorettype,p.proargtypes[0] AS arg0,p.proargtypes[1] AS arg1,p.provariadic,p.pronargdefaults,l.lanname,
        NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl,
          pg_catalog.acldefault('f',p.proowner))) a WHERE a.grantee<>p.proowner AND NOT
          (p.proname IN ('financial_lock_rows','financial_probe_group') AND a.grantee=(SELECT backend_oid FROM principal)
           AND a.privilege_type='EXECUTE' AND NOT a.is_grantable)) AS acl_safe
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        JOIN pg_catalog.pg_language l ON l.oid=p.prolang
      WHERE n.nspname=:private AND p.proname=ANY(:names)
    ), bindings AS (
      SELECT t.tgname,t.tgtype,t.tgenabled,t.tgqual IS NULL AS no_condition,
        t.tgoldtable IS NULL AND t.tgnewtable IS NULL AS no_transition,t.tgattr::text AS columns,
        c.relname,n.nspname,p.oid AS function_oid
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
      WHERE NOT t.tgisinternal AND ((n.nspname=:schema AND t.tgname=ANY(:trigger_names)) OR p.oid IN (SELECT oid FROM functions))
    )
    SELECT principal.safe, functions.*, bindings.*
    FROM principal CROSS JOIN (functions FULL JOIN bindings ON false)
"""

_RUNTIME_CATALOG = text("""
      WITH runtime AS (
      SELECT a.oid AS backend_oid, NOT pg_catalog.has_schema_privilege(CURRENT_USER,n.oid,'CREATE')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(n.nspacl,pg_catalog.acldefault('n',n.nspowner))) a
          WHERE a.privilege_type='CREATE' AND a.grantee<>n.nspowner)
        AND NOT a.rolsuper AND NOT a.rolbypassrls AND a.rolcanlogin AND CURRENT_USER=SESSION_USER
        AND NOT a.rolcreaterole AND NOT a.rolcreatedb AND NOT a.rolreplication
        AND (schema_owner.rolsuper OR NOT schema_owner.rolcanlogin)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles member WHERE NOT member.rolsuper
          AND member.oid<>schema_owner.oid AND pg_catalog.pg_has_role(member.oid,schema_owner.oid,'MEMBER'))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles member WHERE NOT member.rolsuper
          AND member.oid<>a.oid AND pg_catalog.pg_has_role(member.oid,a.oid,'MEMBER'))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles inherited
          WHERE inherited.oid<>a.oid AND pg_catalog.pg_has_role(a.oid,inherited.oid,'MEMBER'))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles elevated
          WHERE (elevated.rolsuper OR elevated.rolbypassrls OR elevated.rolcreaterole OR elevated.rolcreatedb OR elevated.rolreplication)
            AND pg_catalog.pg_has_role(a.oid,elevated.oid,'MEMBER'))
        AND pg_catalog.lower(a.rolname) NOT IN ('anon','authenticated','public')
        AND private_ns.nspowner=n.nspowner
        AND pg_catalog.has_schema_privilege(CURRENT_USER,private_ns.oid,'USAGE')
        AND NOT pg_catalog.has_schema_privilege(CURRENT_USER,private_ns.oid,'CREATE')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(private_ns.nspacl,pg_catalog.acldefault('n',private_ns.nspowner))) x
          WHERE (x.privilege_type='CREATE' AND x.grantee<>private_ns.nspowner) OR x.grantee=0) AS safe
      FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles a ON a.rolname=CURRENT_USER
        JOIN pg_catalog.pg_roles schema_owner ON schema_owner.oid=n.nspowner
        JOIN pg_catalog.pg_namespace private_ns ON private_ns.nspname=:private
      WHERE n.nspname=:schema AND schema_owner.rolname=:expected_owner AND a.rolname=:expected_runtime
      ), capabilities AS (
      SELECT count(*)=2 AND count(DISTINCT p.proowner)=1 AND COALESCE(bool_and(p.prosecdef AND p.prokind='f'
        AND p.proowner=owner.oid AND NOT owner.rolcanlogin AND NOT owner.rolsuper
        AND NOT owner.rolbypassrls AND NOT owner.rolcreaterole AND NOT owner.rolcreatedb
        AND NOT owner.rolreplication AND p.provolatile='v'
        AND pg_catalog.cardinality(p.proconfig)=2
        AND 'search_path=pg_catalog'=ANY(p.proconfig) AND 'row_security=on'=ANY(p.proconfig)
        AND pg_catalog.has_function_privilege(CURRENT_USER,p.oid,'EXECUTE')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
          WHERE a.grantee NOT IN (p.proowner,(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=CURRENT_USER))
             OR (a.grantee<>p.proowner AND (a.privilege_type<>'EXECUTE' OR a.is_grantable)))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles candidate WHERE NOT candidate.rolsuper
          AND candidate.oid<>owner.oid AND pg_catalog.pg_has_role(candidate.oid,owner.oid,'MEMBER'))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles inherited WHERE inherited.oid<>owner.oid
          AND pg_catalog.pg_has_role(owner.oid,inherited.oid,'MEMBER'))
        AND NOT pg_catalog.pg_has_role(CURRENT_USER,owner.oid,'MEMBER')),false) AS intact
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles owner ON owner.oid=p.proowner
      WHERE p.oid IN (pg_catalog.to_regprocedure(:lock_function),pg_catalog.to_regprocedure(:probe_function))
      ), principal AS (
        SELECT runtime.backend_oid, runtime.safe AND capabilities.intact AS safe
        FROM runtime CROSS JOIN capabilities
      )
""" + _CATALOG)

_OWNER_CATALOG = text("""
    WITH principal AS (SELECT CAST(:backend AS pg_catalog.oid) AS backend_oid, true AS safe)
""" + _CATALOG)


def financial_runtime_contract_is_valid(
    db, *, schema: str, private: str, quoted_schema: str,
    expected_owner: str, expected_runtime: str, lock_function: str, probe_function: str,
) -> bool:
    """Verify runtime identity and all capabilities without caching authorization."""
    return _check_catalog(db, _RUNTIME_CATALOG, schema, private, quoted_schema, {
        "expected_owner": expected_owner, "expected_runtime": expected_runtime,
        "lock_function": lock_function, "probe_function": probe_function,
    })


def financial_contract_is_valid(db, *, schema: str, private: str, quoted_schema: str,
                                backend_oid: int, allowed_owner_oids: tuple[int, ...] | None = None) -> bool:
    """Check frozen bodies, signatures, owners, grants and trigger bindings."""
    return _check_catalog(db, _OWNER_CATALOG, schema, private, quoted_schema,
                          {"backend": backend_oid}, allowed_owner_oids)


def _check_catalog(db, statement, schema, private, quoted_schema, parameters,
                   allowed_owner_oids=None) -> bool:
    expected = expected_financial_bodies(quoted_schema)
    catalog = db.execute(statement, {
        **parameters, "schema": schema, "private": private, "names": list(expected),
        "trigger_names": [name for _, name in _TRIGGER_BINDINGS],
    }).mappings().all()
    if not catalog or any(row["safe"] is not True for row in catalog):
        return False
    rows = [row for row in catalog if row["oid"] is not None]
    triggers = [row for row in catalog if row["tgname"] is not None]
    if len(rows) != len(expected) or {row["proname"] for row in rows} != set(expected):
        return False
    owners = {row["proowner"] for row in rows}
    if len(owners) != 1 or (allowed_owner_oids is not None and not owners.issubset(set(allowed_owner_oids))):
        return False
    # PostgreSQL type OIDs are identical across all rows of this statement.
    types = rows[0]
    for row in rows:
        name = row["proname"]
        if name == "financial_lock_rows":
            args, result = [types["text_type"], types["int_array_type"]], types["int_array_type"]
        elif name == "financial_probe_group":
            args, result = [types["int_type"]], types["json_type"]
        else:
            args, result = [], types["trigger_type"]
        if (not row["prosecdef"] or row["prokind"] != "f" or row["provolatile"] != "v"
                or row["lanname"] != "plpgsql" or not row["acl_safe"]
                or row["pronargs"] != len(args) or [row["arg0"], row["arg1"]][:row["pronargs"]] != args
                or row["prorettype"] != result or row["provariadic"] != 0 or row["pronargdefaults"] != 0
                or set(row["proconfig"] or []) != {"search_path=pg_catalog", "row_security=on"}
                or not isinstance(row["prosrc"], str) or row["prosrc"].strip() != expected[name]):
            return False
    functions = {row["proname"]: row["oid"] for row in rows}
    found = {(row["relname"], row["tgname"]): row for row in triggers}
    if len(triggers) != len(_TRIGGER_BINDINGS) or set(found) != set(_TRIGGER_BINDINGS):
        return False
    for key, (expected_type, function) in _TRIGGER_BINDINGS.items():
        row = found[key]
        if (row["nspname"] != schema or row["function_oid"] != functions[function]
                or row["tgtype"] != expected_type or row["tgenabled"] not in {"O", "A"}
                or not row["no_condition"] or not row["no_transition"] or row["columns"]):
            return False
    return True


def financial_all_free_lock_role(
    db, *, schema: str, private: str, quoted_schema: str, backend_role: str | None = None,
) -> int | None:
    """Identify the isolated owner permitted to lock All Free rows via 0118."""
    profile = db.execute(text("""
      SELECT cap.oid AS capability_oid, backend.oid AS backend_oid
      FROM pg_catalog.pg_proc probe
      JOIN pg_catalog.pg_namespace private_ns ON private_ns.oid=probe.pronamespace
      JOIN pg_catalog.pg_roles cap ON cap.oid=probe.proowner
      JOIN pg_catalog.pg_roles backend
        ON backend.rolname=COALESCE(CAST(:backend AS text),CURRENT_USER::text)
      JOIN pg_catalog.pg_namespace app_ns ON app_ns.nspname=:schema
      JOIN pg_catalog.pg_class requests ON requests.relnamespace=app_ns.oid
        AND requests.relname='all_free_requests'
      WHERE private_ns.nspname=:private AND probe.proname='financial_probe_group'
        AND probe.proargtypes='23'::oidvector AND private_ns.nspowner=app_ns.nspowner
        AND requests.relrowsecurity AND cap.oid NOT IN (requests.relowner, backend.oid)
        AND NOT (cap.rolcanlogin OR cap.rolsuper OR cap.rolbypassrls OR cap.rolcreaterole
          OR cap.rolcreatedb OR cap.rolreplication)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles other WHERE other.oid<>cap.oid
          AND (pg_catalog.pg_has_role(cap.oid,other.oid,'MEMBER') OR
            (NOT other.rolsuper AND pg_catalog.pg_has_role(other.oid,cap.oid,'MEMBER'))))
        AND pg_catalog.has_function_privilege(backend.oid,probe.oid,'EXECUTE')
        AND pg_catalog.has_table_privilege(cap.oid,requests.oid,'SELECT')
        AND pg_catalog.has_column_privilege(cap.oid,requests.oid,'id','UPDATE')
        AND (SELECT count(*)=2 AND COALESCE(bool_and(policy.polpermissive
               AND policy.polroles=ARRAY[cap.oid]::oid[]
               AND pg_catalog.pg_get_expr(policy.polqual,requests.oid) IS NOT DISTINCT FROM 'true'
               AND CASE policy.polname WHEN 'financial_cap_select' THEN
                 policy.polcmd='r' AND policy.polwithcheck IS NULL
               ELSE policy.polcmd='w'
                 AND pg_catalog.pg_get_expr(policy.polwithcheck,requests.oid) IS NOT DISTINCT FROM 'false' END),false)
             FROM pg_catalog.pg_policy policy WHERE policy.polrelid=requests.oid
               AND policy.polname IN ('financial_cap_select','financial_cap_update'))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy policy
          WHERE policy.polrelid=requests.oid AND policy.polname<>'financial_cap_update'
            AND policy.polcmd IN ('a','w','d','*') AND policy.polpermissive
            AND (0=ANY(policy.polroles) OR cap.oid=ANY(policy.polroles)))
    """), {"schema": schema, "private": private, "backend": backend_role}).mappings().one_or_none()
    if profile is None or not financial_contract_is_valid(
        db, schema=schema, private=private, quoted_schema=quoted_schema,
        backend_oid=profile["backend_oid"], allowed_owner_oids=(profile["capability_oid"],),
    ):
        return None
    return profile["capability_oid"]

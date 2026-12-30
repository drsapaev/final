"""Keep deferred registrar checks complete when the table owner uses RLS."""

from alembic import op

revision = "0181_cart_rls_visibility"
down_revision = "0180_free_visit_guard"
branch_labels = None
depends_on = None


def _visibility(schema: str, *, origin: bool) -> str:
    """Only accept an explicit, unconditional owner policy on a filtered table."""
    tables = ["payment_invoices", "payment_invoice_visits"]
    if origin:
        tables.extend(["encounters", "visits"])
    names = [f"{schema}.{table}" for table in tables]
    relations = ", ".join(
        "'" + name.replace("'", "''") + "'::regclass" for name in names
    )
    return f"""
        LOCK TABLE {", ".join(names)} IN ACCESS SHARE MODE;
        IF EXISTS (
            SELECT FROM pg_class c WHERE c.oid IN ({relations})
              AND row_security_active(c.oid) AND (
                c.relowner <> current_user::regrole
                OR NOT EXISTS (
                    SELECT FROM pg_policy p WHERE p.polrelid=c.oid
                      AND p.polpermissive AND p.polcmd='r'
                      AND p.polroles=ARRAY[c.relowner]
                      AND (pg_get_expr(p.polqual,p.polrelid)='true' OR (
                           pg_trigger_depth()>0 AND p.polname='financial_fence_read'
                           AND pg_get_expr(p.polqual,p.polrelid)=format(
                               '((CURRENT_USER = %L::name) AND (pg_trigger_depth() > 0))',
                               current_user)
                      ))
                )
                OR EXISTS (
                    SELECT FROM pg_policy p WHERE p.polrelid=c.oid
                      AND NOT p.polpermissive AND p.polcmd IN ('r','*')
                      AND EXISTS (
                          SELECT FROM unnest(p.polroles) AS roles(rid)
                          WHERE CASE WHEN rid=0 THEN true
                                     ELSE pg_has_role(current_user,rid,'MEMBER') END
                      )
                )
              )
        ) THEN
            RAISE EXCEPTION 'registrar cart verification requires complete visibility'
                USING ERRCODE='42501';
        END IF;
    """


def _install(*, forward: bool) -> None:
    context = op.get_context()
    if context.dialect.name == "sqlite":
        return
    name = (
        context.opts.get("version_table_schema") or context.dialect.default_schema_name
    )
    if context.dialect.name != "postgresql" or not name:
        raise RuntimeError("Trusted PostgreSQL schema required")
    schema = context.dialect.identifier_preparer.quote_schema(name)
    literal = schema.replace("'", "''")
    tag = "$cart_visibility$"
    while tag in schema:
        tag = tag[:-1] + "x$"
    origin_visibility = _visibility(schema, origin=True) if forward else ""
    total_visibility = (
        _visibility(schema, origin=False)
        if forward
        else f"""
        IF row_security_active(TG_RELID)
           OR row_security_active('{literal}.payment_invoice_visits'::regclass) THEN
            RAISE EXCEPTION 'registrar cart totals require complete visibility';
        END IF;
    """
    )
    # Replacing the two existing functions preserves the original owner, ACL,
    # trigger identity, timing and deferral. Do not silently install missing ones.
    op.execute(
        f"""
        DO {tag}
        BEGIN
            IF (SELECT count(*) FROM pg_proc p
                JOIN pg_class t ON t.relowner=p.proowner
                WHERE t.oid='{literal}.payment_invoices'::regclass
                  AND p.oid IN ('{literal}.protect_registrar_cart_origin()'::regprocedure,
                                '{literal}.verify_registrar_cart_total()'::regprocedure)
                  AND p.prosecdef AND p.prorettype='trigger'::regtype
                  AND NOT has_function_privilege('public',p.oid,'EXECUTE')) <> 2 THEN
                RAISE EXCEPTION 'Unexpected registrar guard ownership or access';
            END IF;
        END
        {tag}
    """
    )
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION {schema}.protect_registrar_cart_origin() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
        SET row_security={'on' if forward else 'off'} AS {tag}
        DECLARE members integer[];
        BEGIN
            IF TG_OP='UPDATE' THEN
                IF ROW(OLD.registrar_encounter_id_snapshot,OLD.registrar_encounter_generation_snapshot)
                   IS DISTINCT FROM
                   ROW(NEW.registrar_encounter_id_snapshot,NEW.registrar_encounter_generation_snapshot)
                   OR (OLD.registrar_encounter_id_snapshot IS NOT NULL AND
                       ROW(OLD.id,OLD.patient_id) IS DISTINCT FROM ROW(NEW.id,NEW.patient_id)) THEN
                    RAISE EXCEPTION 'registrar cart origin is immutable';
                END IF;
                RETURN NEW;
            END IF;
            {origin_visibility}
            IF NOT EXISTS (SELECT FROM {schema}.payment_invoices WHERE id=NEW.id) THEN
                RETURN NULL;
            END IF;
            members := ARRAY(SELECT v.id FROM {schema}.visits v
                WHERE v.encounter_id=NEW.registrar_encounter_id_snapshot ORDER BY v.id);
            IF NOT EXISTS (
                SELECT FROM {schema}.encounters e
                WHERE e.id=NEW.registrar_encounter_id_snapshot AND e.patient_id=NEW.patient_id
                  AND e.generation=NEW.registrar_encounter_generation_snapshot AND e.provenance='new'
            ) OR cardinality(members)=0
              OR EXISTS (SELECT FROM {schema}.visits v WHERE v.id=ANY(members)
                         AND v.patient_id IS DISTINCT FROM NEW.patient_id)
              OR members IS DISTINCT FROM ARRAY (
                  SELECT l.visit_id FROM {schema}.payment_invoice_visits l
                  WHERE l.invoice_id=NEW.id ORDER BY l.visit_id
              ) THEN
                RAISE EXCEPTION 'registrar cart invoice membership does not match its origin';
            END IF;
            RETURN NULL;
        END {tag}
    """
    )
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION {schema}.verify_registrar_cart_total() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS {tag}
        BEGIN
            {total_visibility}
            IF EXISTS (
                SELECT FROM {schema}.payment_invoices i
                WHERE i.id=NEW.id AND (
                    i.total_amount='NaN'::numeric OR i.total_amount IS DISTINCT FROM (
                        SELECT sum(l.visit_amount) FROM {schema}.payment_invoice_visits l
                        WHERE l.invoice_id=i.id
                    )
                )
            ) THEN
                RAISE EXCEPTION 'registrar cart total does not match visit allocations'
                    USING ERRCODE='23514', CONSTRAINT='trg_registrar_cart_total_verify';
            END IF;
            RETURN NULL;
        END {tag}
    """
    )


def upgrade() -> None:
    _install(forward=True)


def downgrade() -> None:
    _install(forward=False)

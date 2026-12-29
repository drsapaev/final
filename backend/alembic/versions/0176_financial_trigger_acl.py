"""Allow the original 0118 triggers to run in a fresh PostgreSQL public schema.

On PostgreSQL 15+ pg_database_owner owns public, but the login creating the
tables owns their rows and sequence. SECURITY DEFINER does not inherit the
login's privileges. This is not provisioning for the financial runtime API.
"""

from alembic import op

revision = "0176_financial_trigger_acl"
down_revision = "0175_booking_req_source_channel"
branch_labels = None
depends_on = None

# Frozen 0112 namespace for public and stripped 0118 trigger body digests.
_PRIVATE = "clinic_internal_5fb2309029087ddd402703a4392c9faa"
_GENERATION = "da1e057fed617942ced632415f5a7ffe85ba7440a175bfa5b16fb7afb8961f66"
_MEMBERSHIP = "1a556c210d6e0194873adb4e866669bde98096bf5d72890dd13641d8013c807f"
_REFERENCE = "15efcb5244753a9b0897dc071ee072eb9e51201346945cdc82f4d70869197ee1"


def upgrade() -> None:
    context = op.get_context()
    if context.dialect.name == "sqlite":
        return
    if context.dialect.name != "postgresql":
        raise RuntimeError("Unsupported financial trigger dialect")
    schema = (
        context.opts.get("version_table_schema") or context.dialect.default_schema_name
    )
    if not schema:
        raise RuntimeError("Trusted financial trigger schema required")
    if schema != "public":
        return

    op.execute(
        f"""
    DO $acl$
    DECLARE
        bootstrap oid;
        db_owner oid;
        owners oid[];
        verified boolean;
    BEGIN
        SELECT oid INTO bootstrap FROM pg_catalog.pg_roles WHERE rolname='pg_database_owner';
        IF bootstrap IS NULL OR NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='public' AND nspowner=bootstrap
        ) THEN RETURN; END IF;

        SELECT pg_catalog.array_agg(DISTINCT p.proowner),
               count(*)=7 AND pg_catalog.bool_and((
                   t.tgtype=b.kind AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal
                   AND t.tgnargs=0 AND t.tgqual IS NULL AND t.tgattr::text=''
                   AND p.pronamespace=pg_catalog.to_regnamespace('{_PRIVATE}')
                   AND p.proname=b.fn AND p.pronargs=0 AND p.prosecdef
                   AND p.prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql')
                   AND pg_catalog.cardinality(p.proconfig)=2
                   AND p.proconfig @> ARRAY['search_path=pg_catalog','row_security=on']::text[]
                   AND pg_catalog.sha256(pg_catalog.convert_to(
                       pg_catalog.btrim(p.prosrc,E' \\t\\r\\n'),'UTF8'))=pg_catalog.decode(b.digest,'hex')
                   AND NOT EXISTS (
                       SELECT 1 FROM pg_catalog.aclexplode(
                           COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
                       WHERE a.grantee<>p.proowner
                   )
               ) IS TRUE)
          INTO owners, verified
          FROM (VALUES
              ('encounters','trg_financial_encounter_generation',23,'financial_encounter_generation_fence','{_GENERATION}'),
              ('visits','trg_financial_visit_membership',29,'financial_visit_membership_fence','{_MEMBERSHIP}'),
              ('payment_invoice_visits','trg_financial_invoice_link',29,'financial_visit_reference_fence','{_REFERENCE}'),
              ('payments','trg_financial_payment',29,'financial_visit_reference_fence','{_REFERENCE}'),
              ('payment_visits','trg_financial_payment_link',29,'financial_visit_reference_fence','{_REFERENCE}'),
              ('payment_invoices','trg_financial_invoice',25,'financial_visit_reference_fence','{_REFERENCE}'),
              ('invoices','trg_financial_billing_invoice',29,'financial_visit_reference_fence','{_REFERENCE}')
          ) b(tbl,trg,kind,fn,digest)
          JOIN pg_catalog.pg_trigger t ON t.tgrelid=pg_catalog.to_regclass('public.'||b.tbl)
              AND t.tgname=b.trg
          JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid;

        -- A provisioned installation has its own owner, policies and grants.
        IF pg_catalog.cardinality(owners)=1 AND owners[1]<>bootstrap THEN RETURN; END IF;
        IF verified IS NOT TRUE OR owners IS DISTINCT FROM ARRAY[bootstrap]
           OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
                          WHERE nspname='{_PRIVATE}' AND nspowner=bootstrap)
        THEN RAISE EXCEPTION 'Unexpected financial trigger contract'; END IF;

        SELECT datdba INTO STRICT db_owner FROM pg_catalog.pg_database
            WHERE datname=pg_catalog.current_database();
        -- Only bridge privileges already held by the sole implicit member.
        IF (SELECT count(*) FROM pg_catalog.pg_class
            WHERE relnamespace='public'::pg_catalog.regnamespace AND relowner=db_owner
              AND ((relkind='r' AND relrowsecurity AND relname IN
                   ('encounters','visits','payment_invoices','payment_invoice_visits'))
                   OR (relkind='S' AND relname='encounter_financial_generation_seq')))<>5
        THEN RAISE EXCEPTION 'Unexpected financial trigger relation owner or RLS'; END IF;

        GRANT USAGE ON SEQUENCE public.encounter_financial_generation_seq TO pg_database_owner;
        GRANT SELECT (id), UPDATE (generation) ON public.encounters TO pg_database_owner;
        GRANT SELECT (visit_id,invoice_id) ON public.payment_invoice_visits TO pg_database_owner;
        -- FOR UPDATE needs UPDATE on at least one column. Deny actual writes below.
        GRANT SELECT (id), UPDATE (id) ON public.visits, public.payment_invoices TO pg_database_owner;

        CREATE POLICY financial_fence_read ON public.encounters FOR SELECT TO pg_database_owner
          USING (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0);
        CREATE POLICY financial_fence_generation ON public.encounters FOR UPDATE TO pg_database_owner
          USING (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0)
          WITH CHECK (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0);
        CREATE POLICY financial_fence_read ON public.payment_invoice_visits FOR SELECT TO pg_database_owner
          USING (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0);
        CREATE POLICY financial_fence_read ON public.visits FOR SELECT TO pg_database_owner
          USING (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0);
        CREATE POLICY financial_fence_lock ON public.visits FOR UPDATE TO pg_database_owner
          USING (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0) WITH CHECK (false);
        CREATE POLICY financial_fence_read ON public.payment_invoices FOR SELECT TO pg_database_owner
          USING (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0);
        CREATE POLICY financial_fence_lock ON public.payment_invoices FOR UPDATE TO pg_database_owner
          USING (CURRENT_USER='pg_database_owner' AND pg_catalog.pg_trigger_depth()>0) WITH CHECK (false);
    END $acl$
    """
    )


def downgrade() -> None:
    # Never revoke possibly pre-existing grants or break active financial writers.
    if op.get_context().dialect.name == "postgresql":
        raise RuntimeError("Financial trigger privileges require an audited rollback")

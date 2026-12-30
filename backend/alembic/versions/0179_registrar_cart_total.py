"""Check the final stored allocations when a registrar cart invoice is created."""

from alembic import op

revision = "0179_registrar_cart_total"
down_revision = "0178_visit_start_patient"
branch_labels = None
depends_on = None

_TRIGGER = "trg_registrar_cart_total_verify"
_FUNCTION = "verify_registrar_cart_total"


def _target() -> str | None:
    context = op.get_context()
    if context.dialect.name == "sqlite":
        return None
    if context.dialect.name != "postgresql":
        raise RuntimeError("Unsupported registrar cart dialect")
    schema = (
        context.opts.get("version_table_schema") or context.dialect.default_schema_name
    )
    if not schema:
        raise RuntimeError("Trusted application schema required")
    return context.dialect.identifier_preparer.quote_schema(schema)


def upgrade() -> None:
    schema = _target()
    if schema is None:
        return
    delimiter = "$cart_total$"
    while delimiter in schema:
        delimiter = delimiter[:-1] + "x$"
    literal = schema.replace("'", "''")
    # Follow 0134's ownership boundary. A restricted writer need not be able to
    # read every link, but the verifier must never sum a policy-filtered subset.
    # Re-read the final invoice: an approved reduction can change it after flush.
    op.execute(
        f"""
        CREATE FUNCTION {schema}.{_FUNCTION}() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on
        AS {delimiter}
        BEGIN
            IF row_security_active(TG_RELID)
               OR row_security_active('{literal}.payment_invoice_visits'::regclass) THEN
                RAISE EXCEPTION 'registrar cart totals require complete visibility';
            END IF;
            IF EXISTS (
                SELECT FROM {schema}.payment_invoices i
                WHERE i.id = NEW.id AND (
                    i.total_amount = 'NaN'::numeric OR i.total_amount IS DISTINCT FROM (
                        SELECT sum(l.visit_amount) FROM {schema}.payment_invoice_visits l
                        WHERE l.invoice_id = i.id
                    )
                )
            ) THEN
                RAISE EXCEPTION 'registrar cart total does not match visit allocations'
                    USING ERRCODE = '23514', CONSTRAINT = '{_TRIGGER}';
            END IF;
            RETURN NULL;
        END {delimiter}
    """
    )
    op.execute(f"REVOKE EXECUTE ON FUNCTION {schema}.{_FUNCTION}() FROM PUBLIC")
    op.execute(
        f"""
        CREATE CONSTRAINT TRIGGER {_TRIGGER} AFTER INSERT ON {schema}.payment_invoices
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW.registrar_encounter_id_snapshot IS NOT NULL)
        EXECUTE FUNCTION {schema}.{_FUNCTION}()
    """
    )
    op.execute(
        f"""
        DO {delimiter} DECLARE table_owner name; BEGIN
            SELECT pg_catalog.pg_get_userbyid(relowner) INTO STRICT table_owner
            FROM pg_catalog.pg_class WHERE oid = '{literal}.payment_invoices'::regclass;
            EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO %I',
                '{literal}.{_FUNCTION}()', table_owner);
        END {delimiter}
    """
    )


def downgrade() -> None:
    schema = _target()
    if schema is not None:
        op.execute(f"DROP TRIGGER {_TRIGGER} ON {schema}.payment_invoices")
        op.execute(f"DROP FUNCTION {schema}.{_FUNCTION}()")

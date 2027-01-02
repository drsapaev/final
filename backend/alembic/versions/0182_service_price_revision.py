"""Database-owned monotonic service price versions."""

import sqlalchemy as sa

from alembic import op

revision = "0182_service_price_revision"
down_revision = "0181_cart_rls_visibility"
branch_labels = None
depends_on = None


def _storage():
    context = op.get_context()
    if context.dialect.name == "sqlite":
        return None, None
    name = context.opts.get("version_table_schema") or context.dialect.default_schema_name
    if context.dialect.name != "postgresql" or not name:
        raise RuntimeError("Trusted PostgreSQL schema required")
    return name, context.dialect.identifier_preparer.quote_schema(name)


def upgrade() -> None:
    name, schema = _storage()
    op.add_column(
        "services",
        sa.Column(
            "price_revision",
            sa.Integer(),
            sa.CheckConstraint("price_revision >= 1", name="ck_services_price_revision_positive"),
            nullable=False,
            server_default=sa.text("1"),
        ),
        schema=name,
    )
    if schema is None:
        # SQLite supports AFTER UPDATE, not assigning NEW in a BEFORE trigger.
        # This matches the counter transition for synthetic/legacy SQLite data.
        # PostgreSQL below is authoritative for rejecting direct counter edits.
        op.execute("""
        CREATE TRIGGER services_price_revision_bump
        AFTER UPDATE OF price, currency ON services FOR EACH ROW
        WHEN OLD.price IS NOT NEW.price OR OLD.currency IS NOT NEW.currency
        BEGIN
            UPDATE services SET price_revision = OLD.price_revision + 1
            WHERE id = NEW.id;
        END
        """)
        return

    op.execute(f"""
        CREATE FUNCTION {schema}.guard_service_price_revision() RETURNS trigger
        LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
        AS $price_revision$
        BEGIN
            IF TG_OP = 'INSERT' THEN
                IF NEW.price_revision IS DISTINCT FROM 1 THEN
                    RAISE EXCEPTION 'service price_revision is database-managed'
                        USING ERRCODE='23514', CONSTRAINT='trg_services_price_revision_guard';
                END IF;
            ELSE
                IF NEW.price_revision IS DISTINCT FROM OLD.price_revision THEN
                    RAISE EXCEPTION 'service price_revision is database-managed'
                        USING ERRCODE='23514', CONSTRAINT='trg_services_price_revision_guard';
                END IF;
                IF NEW.price IS DISTINCT FROM OLD.price
                    OR NEW.currency IS DISTINCT FROM OLD.currency THEN
                    NEW.price_revision := OLD.price_revision + 1;
                END IF;
            END IF;
            RETURN NEW;
        END;
        $price_revision$
    """)
    # No new application grants or SECURITY DEFINER privileges. The trigger
    # executes within the caller's existing table/RLS authorization.
    op.execute(f"REVOKE ALL ON FUNCTION {schema}.guard_service_price_revision() FROM PUBLIC")
    op.execute(f"""
        CREATE TRIGGER trg_services_price_revision_guard
        BEFORE INSERT OR UPDATE ON {schema}.services FOR EACH ROW
        EXECUTE FUNCTION {schema}.guard_service_price_revision()
    """)


def downgrade() -> None:
    name, schema = _storage()
    if schema is None:
        op.execute("DROP TRIGGER services_price_revision_bump")
    else:
        op.execute(f"DROP TRIGGER trg_services_price_revision_guard ON {schema}.services")
        op.execute(f"DROP FUNCTION {schema}.guard_service_price_revision()")
    op.drop_column("services", "price_revision", schema=name)

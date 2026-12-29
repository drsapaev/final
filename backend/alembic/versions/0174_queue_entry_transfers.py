"""Store immutable history for explicit same-day queue transfers."""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0174_queue_entry_transfers"
down_revision = "0173_visit_completion_actor"
branch_labels = None
depends_on = None


def _schema() -> str | None:
    context = op.get_context()
    if context.dialect.name == "sqlite":
        return None
    if context.dialect.name != "postgresql":
        raise RuntimeError("Unsupported queue transfer dialect")
    schema = (
        context.opts.get("version_table_schema") or context.dialect.default_schema_name
    )
    if not schema:
        raise RuntimeError(
            "Trusted application schema required for queue transfer history"
        )
    return schema


def upgrade() -> None:
    schema = _schema()
    op.create_table(
        "queue_entry_transfers",
        sa.Column("id", sa.Integer(), primary_key=True, nullable=False),
        sa.Column("entry_id", sa.Integer(), nullable=False),
        sa.Column("queue_day", sa.Date(), nullable=False),
        sa.Column("queue_tag", sa.String(length=32), nullable=True),
        sa.Column("source_queue_id", sa.Integer(), nullable=False),
        sa.Column("target_queue_id", sa.Integer(), nullable=False),
        sa.Column("source_doctor_id", sa.Integer(), nullable=False),
        sa.Column("target_doctor_id", sa.Integer(), nullable=False),
        sa.Column("source_number", sa.Integer(), nullable=False),
        sa.Column("target_number", sa.Integer(), nullable=False),
        sa.Column("actor_user_id", sa.Integer(), nullable=False),
        sa.Column("actor_role_snapshot", sa.String(length=32), nullable=False),
        sa.Column("reason_code", sa.String(length=40), nullable=False),
        sa.Column(
            "transferred_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.CheckConstraint(
            "source_queue_id <> target_queue_id",
            name="ck_queue_transfer_distinct_queues",
        ),
        sa.CheckConstraint(
            "source_doctor_id <> target_doctor_id",
            name="ck_queue_transfer_distinct_doctors",
        ),
        sa.CheckConstraint(
            "source_number > 0 AND target_number > 0",
            name="ck_queue_transfer_positive_numbers",
        ),
        schema=schema,
    )
    op.create_index(
        "ix_queue_entry_transfers_entry_id",
        "queue_entry_transfers",
        ["entry_id"],
        schema=schema,
    )
    op.create_index(
        "ix_queue_entry_transfers_queue_day",
        "queue_entry_transfers",
        ["queue_day"],
        schema=schema,
    )
    op.create_index(
        "ix_queue_entry_transfers_transferred_at",
        "queue_entry_transfers",
        ["transferred_at"],
        schema=schema,
    )
    op.create_index(
        "ix_queue_transfer_entry_created",
        "queue_entry_transfers",
        ["entry_id", "transferred_at"],
        schema=schema,
    )
    op.create_index(
        "ix_queue_transfer_source_ticket",
        "queue_entry_transfers",
        ["source_queue_id", "source_number"],
        schema=schema,
    )
    op.create_index(
        "ix_queue_transfer_target_ticket",
        "queue_entry_transfers",
        ["target_queue_id", "target_number"],
        schema=schema,
    )

    if schema is None:
        return
    quoted = op.get_context().dialect.identifier_preparer.quote_schema(schema)
    table = f"{quoted}.queue_entry_transfers"
    guard = f"{quoted}.prevent_queue_entry_transfer_modification"
    op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
    op.execute(
        f"""
        CREATE FUNCTION {guard}() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog AS $guard$
        BEGIN
            RAISE EXCEPTION 'queue_entry_transfers is immutable';
        END;
        $guard$
    """
    )
    op.execute(
        f"""
        CREATE TRIGGER queue_entry_transfers_no_mutation
        BEFORE UPDATE OR DELETE OR TRUNCATE ON {table}
        FOR EACH STATEMENT EXECUTE FUNCTION {guard}()
    """
    )


def downgrade() -> None:
    schema = _schema()
    bind = op.get_bind()
    table = "queue_entry_transfers"
    if schema is not None:
        quoted = op.get_context().dialect.identifier_preparer.quote_schema(schema)
        table = f"{quoted}.queue_entry_transfers"
        # Serialize the empty-history check with inserts until DROP completes.
        op.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE")
    if bind.execute(sa.text(f"SELECT 1 FROM {table} LIMIT 1")).first():
        raise RuntimeError("Refusing to drop immutable queue-entry transfer history")
    op.drop_table("queue_entry_transfers", schema=schema)
    if schema is not None:
        op.execute(
            f"DROP FUNCTION {quoted}.prevent_queue_entry_transfer_modification()"
        )

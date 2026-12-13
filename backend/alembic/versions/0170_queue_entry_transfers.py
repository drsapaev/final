"""Store immutable history for explicit same-day queue transfers."""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0170_queue_entry_transfers"
down_revision = "0169_booking_attempt_recovery"
branch_labels = None
depends_on = None


def upgrade() -> None:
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
    )
    op.create_index("ix_queue_entry_transfers_entry_id", "queue_entry_transfers", ["entry_id"])
    op.create_index("ix_queue_entry_transfers_queue_day", "queue_entry_transfers", ["queue_day"])
    op.create_index("ix_queue_entry_transfers_transferred_at", "queue_entry_transfers", ["transferred_at"])
    op.create_index(
        "ix_queue_transfer_entry_created", "queue_entry_transfers", ["entry_id", "transferred_at"]
    )
    op.create_index(
        "ix_queue_transfer_source_ticket", "queue_entry_transfers", ["source_queue_id", "source_number"]
    )
    op.create_index(
        "ix_queue_transfer_target_ticket", "queue_entry_transfers", ["target_queue_id", "target_number"]
    )

    if op.get_bind().dialect.name == "postgresql":
        context = op.get_context()
        schema = (
            context.opts.get("version_table_schema")
            or context.dialect.default_schema_name
        )
        if not schema:
            raise RuntimeError("Trusted application schema required for queue transfer history")
        quoted_schema = context.dialect.identifier_preparer.quote_schema(schema)
        op.execute(f"ALTER TABLE {quoted_schema}.queue_entry_transfers ENABLE ROW LEVEL SECURITY")
        op.execute(f"""
            CREATE OR REPLACE FUNCTION {quoted_schema}.prevent_queue_entry_transfer_modification()
            RETURNS trigger AS $$
            BEGIN
                RAISE EXCEPTION 'queue_entry_transfers is immutable';
            END;
            $$ LANGUAGE plpgsql;

            CREATE TRIGGER queue_entry_transfers_no_update
                BEFORE UPDATE ON queue_entry_transfers
                FOR EACH ROW EXECUTE FUNCTION {quoted_schema}.prevent_queue_entry_transfer_modification();

            CREATE TRIGGER queue_entry_transfers_no_delete
                BEFORE DELETE ON queue_entry_transfers
                FOR EACH ROW EXECUTE FUNCTION {quoted_schema}.prevent_queue_entry_transfer_modification();
        """)


def downgrade() -> None:
    bind = op.get_bind()
    if bind.execute(sa.text("SELECT 1 FROM queue_entry_transfers LIMIT 1")).first():
        raise RuntimeError("Refusing to drop immutable queue-entry transfer history")

    if bind.dialect.name == "postgresql":
        context = op.get_context()
        schema = (
            context.opts.get("version_table_schema")
            or context.dialect.default_schema_name
        )
        if not schema:
            raise RuntimeError("Trusted application schema required for queue transfer history")
        quoted_schema = context.dialect.identifier_preparer.quote_schema(schema)
        op.execute("DROP TRIGGER IF EXISTS queue_entry_transfers_no_delete ON queue_entry_transfers")
        op.execute("DROP TRIGGER IF EXISTS queue_entry_transfers_no_update ON queue_entry_transfers")
        op.execute(f"DROP FUNCTION IF EXISTS {quoted_schema}.prevent_queue_entry_transfer_modification()")

    op.drop_index("ix_queue_transfer_target_ticket", table_name="queue_entry_transfers")
    op.drop_index("ix_queue_transfer_source_ticket", table_name="queue_entry_transfers")
    op.drop_index("ix_queue_transfer_entry_created", table_name="queue_entry_transfers")
    op.drop_index("ix_queue_entry_transfers_transferred_at", table_name="queue_entry_transfers")
    op.drop_index("ix_queue_entry_transfers_queue_day", table_name="queue_entry_transfers")
    op.drop_index("ix_queue_entry_transfers_entry_id", table_name="queue_entry_transfers")
    op.drop_table("queue_entry_transfers")

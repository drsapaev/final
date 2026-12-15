"""Persist daily Email/SMS delivery counters in the database."""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0171_notification_stats"
down_revision = "0170_booking_outbox_dead_letter"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "notification_delivery_stats",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("stat_date", sa.Date(), nullable=False),
        sa.Column("channel", sa.String(length=20), nullable=False),
        sa.Column(
            "sent_count",
            sa.Integer(),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "failed_count",
            sa.Integer(),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name="pk_notification_delivery_stats"),
        sa.UniqueConstraint(
            "stat_date",
            "channel",
            name="uq_notification_delivery_stats_date_channel",
        ),
    )
    op.create_index(
        "ix_notification_delivery_stats_date",
        "notification_delivery_stats",
        ["stat_date"],
        unique=False,
    )
    op.create_index(
        "ix_notification_delivery_stats_id",
        "notification_delivery_stats",
        ["id"],
        unique=False,
    )
    op.execute(
        sa.text(
            "ALTER TABLE public.notification_delivery_stats "
            "ENABLE ROW LEVEL SECURITY"
        )
    )


def downgrade() -> None:
    op.drop_index(
        "ix_notification_delivery_stats_id",
        table_name="notification_delivery_stats",
    )
    op.drop_index(
        "ix_notification_delivery_stats_date",
        table_name="notification_delivery_stats",
    )
    op.drop_table("notification_delivery_stats")

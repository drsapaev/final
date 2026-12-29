"""Bound public-booking notification retries with a dead-letter state."""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0170_booking_outbox_dead_letter"
down_revision = "0169_booking_attempt_recovery"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "public_booking_request_notification_outbox",
        sa.Column(
            "dead_lettered_at",
            sa.DateTime(timezone=True),
            nullable=True,
        ),
    )
    op.create_index(
        "ix_public_booking_notification_outbox_dead_letter",
        "public_booking_request_notification_outbox",
        ["dead_lettered_at", "id"],
        unique=False,
        postgresql_where=sa.text("dead_lettered_at IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index(
        "ix_public_booking_notification_outbox_dead_letter",
        table_name="public_booking_request_notification_outbox",
    )
    op.drop_column(
        "public_booking_request_notification_outbox",
        "dead_lettered_at",
    )

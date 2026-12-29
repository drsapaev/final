"""Keep the morning poster closed when desk reception is later reset."""

import sqlalchemy as sa

from alembic import op

revision = "0177_morning_qr_closed_at"
down_revision = "0176_financial_trigger_acl"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "daily_queues",
        sa.Column("morning_qr_closed_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text(
            "SELECT 1 FROM daily_queues WHERE morning_qr_closed_at IS NOT NULL LIMIT 1"
        )
    ):
        raise RuntimeError("Cannot discard the recorded morning QR cutoff")
    op.drop_column("daily_queues", "morning_qr_closed_at")

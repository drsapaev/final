"""Store the trusted channel used to submit a public booking request."""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0171_booking_req_source_channel"
down_revision = "0170_queue_entry_transfers"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Existing requests intentionally remain NULL because their original
    # channel cannot be reconstructed reliably from the stored patient data.
    op.add_column(
        "public_booking_requests",
        sa.Column("source_channel", sa.String(length=32), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("public_booking_requests", "source_channel")

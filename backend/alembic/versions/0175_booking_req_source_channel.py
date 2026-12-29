"""Store the trusted channel used to submit a public booking request."""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0175_booking_req_source_channel"
down_revision = "0174_queue_entry_transfers"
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
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute("LOCK TABLE public_booking_requests IN ACCESS EXCLUSIVE MODE")
    if bind.execute(
        sa.text(
            "SELECT 1 FROM public_booking_requests WHERE source_channel IS NOT NULL LIMIT 1"
        )
    ).first():
        raise RuntimeError("Refusing to discard recorded booking sources")
    op.drop_column("public_booking_requests", "source_channel")

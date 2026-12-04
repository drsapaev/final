"""Merge the main EMR calendar and PR payment webhook migration branches."""

revision = "0167_merge_emr_calendar_payment_webhook"
down_revision = (
    "0109_emr_calendar_merge",
    "0166_payment_webhook_evidence",
)
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Join the independent revision histories without schema operations."""


def downgrade() -> None:
    """Return to the two independent revision heads."""

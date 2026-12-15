"""Join the laboratory and notification statistics Alembic histories."""

revision = "0172_merge_main_lab_heads"
down_revision = (
    "0170_merge_main_lab_heads",
    "0171_notification_stats",
)
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Join both histories without application schema or data changes."""


def downgrade() -> None:
    """Restore the two parent heads without undoing their migrations."""

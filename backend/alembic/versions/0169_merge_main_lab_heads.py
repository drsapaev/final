"""Join the laboratory and current main migration histories."""

revision = "0169_merge_main_lab_heads"
down_revision = (
    "0168_lab_release_heads_merge",
    "0168_telegram_mini_app_sessions",
)
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Join the revision graphs without application schema or data changes."""


def downgrade() -> None:
    """Restore both parent heads without undoing either history."""

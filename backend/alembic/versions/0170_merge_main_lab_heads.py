"""Join the updated main and laboratory Alembic histories."""

revision = "0170_merge_main_lab_heads"
down_revision = (
    "0168_lab_release_heads_merge",
    "0169_booking_attempt_recovery",
)
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Join the revision graphs without application schema or data changes."""


def downgrade() -> None:
    """Restore both parent heads without undoing either history."""

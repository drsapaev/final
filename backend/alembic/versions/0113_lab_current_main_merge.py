"""Join the deployed EMR/calendar and Lab migration histories."""

revision = "0113_lab_current_main_merge"
down_revision = ("0109_emr_calendar_merge", "0112_lab_universal_configuration")
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Record both applied migration histories as one head."""


def downgrade() -> None:
    """Restore the parent heads without altering either schema."""

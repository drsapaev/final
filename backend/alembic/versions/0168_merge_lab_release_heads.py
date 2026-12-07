"""Join the current main and laboratory release migration histories."""

revision = "0168_lab_release_heads_merge"
down_revision = (
    "0114_lab_draft_bind_guard",
    "0167_emr_payhook_merge",
)
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Join both revision graphs without changing the database schema."""


def downgrade() -> None:
    """Restore the two parent heads without reversing either history."""

"""Index confirmed diagnostic referrals by the billed visit."""

from alembic import op

revision = "0184_diagnostic_visit_idx"
down_revision = "0183_clinic_merge"
branch_labels = None
depends_on = None

INDEX = "ix_diagnostic_referrals_visit_id"
TABLE = "diagnostic_referrals"


def upgrade() -> None:
    op.create_index(INDEX, TABLE, ["visit_id"])


def downgrade() -> None:
    op.drop_index(INDEX, table_name=TABLE)

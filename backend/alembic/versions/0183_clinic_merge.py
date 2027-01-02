"""Join the independent diagnostic study and registrar RLS histories.

Both parents supply their own schema changes. Upgrading from either parent
must apply the other branch, without replaying or replacing either history.
"""

revision = "0183_clinic_merge"
down_revision = ("0182_repeat_study", "0181_cart_rls_visibility")
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass

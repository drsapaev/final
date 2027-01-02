"""Preserve one original diagnostic referral and allow explicit signed repeats."""

import sqlalchemy as sa

from alembic import op

revision = "0182_repeat_study"
down_revision = "0181_diagnostic_study"
branch_labels = None
depends_on = None

TABLE = "diagnostic_referrals"
ORIGINAL = "diagnostic_referrals_source_visit_id_service_id_key"
CONTEXT = ["source_visit_id", "patient_id", "source_doctor_id", "service_id"]


def upgrade() -> None:
    op.add_column(TABLE, sa.Column("repeat_of_id", sa.Integer(), nullable=True))
    op.add_column(TABLE, sa.Column("repeat_version", sa.Integer(), nullable=True))
    op.add_column(TABLE, sa.Column("repeat_reason", sa.String(500), nullable=True))
    op.add_column(TABLE, sa.Column("repeat_request_id", sa.String(36), nullable=True))
    op.create_unique_constraint("uq_study_context", TABLE, ["id", *CONTEXT])
    op.create_foreign_key(
        "fk_study_repeat", TABLE, TABLE, ["repeat_of_id", *CONTEXT], ["id", *CONTEXT]
    )
    op.create_unique_constraint("uq_study_repeat", TABLE, ["repeat_of_id"])
    op.create_unique_constraint("uq_study_request", TABLE, ["repeat_request_id"])
    op.create_check_constraint(
        "ck_study_repeat",
        TABLE,
        "(repeat_of_id IS NULL AND repeat_version IS NULL "
        "AND repeat_reason IS NULL AND repeat_request_id IS NULL) OR "
        "(repeat_of_id IS NOT NULL AND repeat_of_id < id "
        "AND repeat_version IS NOT NULL AND repeat_version > 0 "
        "AND repeat_reason IS NOT NULL AND length(trim(repeat_reason)) BETWEEN 1 AND 500 "
        "AND repeat_request_id IS NOT NULL AND length(repeat_request_id) = 36)",
    )
    # Enforce the original invariant on every pre-existing row before relaxing
    # the old, unconditional key. No row is rewritten and RLS stays enabled.
    op.create_index(
        "uq_study_original",
        TABLE,
        ["source_visit_id", "service_id"],
        unique=True,
        postgresql_where=sa.text("repeat_of_id IS NULL"),
    )
    op.drop_constraint(ORIGINAL, TABLE, type_="unique")


def downgrade() -> None:
    op.execute("LOCK TABLE diagnostic_referrals IN ACCESS EXCLUSIVE MODE")
    if (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT 1 FROM diagnostic_referrals WHERE repeat_of_id IS NOT NULL LIMIT 1"
            )
        )
        .first()
    ):
        raise RuntimeError("Downgrade would discard repeat referral history")
    op.create_unique_constraint(ORIGINAL, TABLE, ["source_visit_id", "service_id"])
    op.drop_index("uq_study_original", table_name=TABLE)
    op.drop_constraint("ck_study_repeat", TABLE, type_="check")
    op.drop_constraint("fk_study_repeat", TABLE, type_="foreignkey")
    for name in ("uq_study_request", "uq_study_repeat", "uq_study_context"):
        op.drop_constraint(name, TABLE, type_="unique")
    for name in (
        "repeat_request_id",
        "repeat_reason",
        "repeat_version",
        "repeat_of_id",
    ):
        op.drop_column(TABLE, name)

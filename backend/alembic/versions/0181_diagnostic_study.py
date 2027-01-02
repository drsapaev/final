"""Diagnostic room assignments, orders, signed versions and acknowledgements."""

import sqlalchemy as sa

from alembic import op

revision = "0181_diagnostic_study"
down_revision = "0180_free_visit_guard"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "diagnostic_assignments",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("doctor_id", sa.Integer(), nullable=False),
        sa.Column("queue_resource_id", sa.Integer(), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("updated_by", sa.Integer(), nullable=False),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["doctor_id"],
            ["doctors.id"],
        ),
        sa.ForeignKeyConstraint(
            ["queue_resource_id"],
            ["queue_resources.id"],
        ),
        sa.ForeignKeyConstraint(
            ["updated_by"],
            ["users.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("doctor_id", "queue_resource_id"),
    )
    op.execute("ALTER TABLE diagnostic_assignments ENABLE ROW LEVEL SECURITY")
    op.create_table(
        "diagnostic_referrals",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("source_visit_id", sa.Integer(), nullable=False),
        sa.Column("patient_id", sa.Integer(), nullable=False),
        sa.Column("source_doctor_id", sa.Integer(), nullable=False),
        sa.Column("service_id", sa.Integer(), nullable=False),
        sa.Column("queue_resource_id", sa.Integer(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("visit_id", sa.Integer(), nullable=True),
        sa.Column("visit_service_id", sa.Integer(), nullable=True),
        sa.Column("price", sa.Numeric(precision=12, scale=2), nullable=True),
        sa.Column("currency", sa.String(length=8), nullable=True),
        sa.Column("confirmed_by", sa.Integer(), nullable=True),
        sa.Column("confirmed_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "(visit_id IS NULL AND visit_service_id IS NULL AND confirmed_by IS NULL AND confirmed_at IS NULL AND price IS NULL AND currency IS NULL) OR (visit_id IS NOT NULL AND visit_id <> source_visit_id AND visit_service_id IS NOT NULL AND confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL AND price > 0 AND price IS NOT NULL AND currency IS NOT NULL)",
            name="ck_diagnostic_confirmation",
        ),
        sa.ForeignKeyConstraint(
            ["confirmed_by"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["queue_resource_id"],
            ["queue_resources.id"],
        ),
        sa.ForeignKeyConstraint(
            ["service_id"],
            ["services.id"],
        ),
        sa.ForeignKeyConstraint(
            ["source_doctor_id"],
            ["doctors.id"],
        ),
        sa.ForeignKeyConstraint(
            ["source_visit_id", "patient_id"],
            ["visits.id", "visits.patient_id"],
        ),
        sa.ForeignKeyConstraint(
            ["visit_id", "patient_id"],
            ["visits.id", "visits.patient_id"],
        ),
        sa.ForeignKeyConstraint(
            ["visit_service_id", "visit_id", "service_id"],
            [
                "visit_services.id",
                "visit_services.visit_id",
                "visit_services.service_id",
            ],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("source_visit_id", "service_id"),
        sa.UniqueConstraint("visit_service_id"),
    )
    op.create_index(
        op.f("ix_diagnostic_referrals_source_doctor_id"),
        "diagnostic_referrals",
        ["source_doctor_id"],
        unique=False,
    )
    op.execute("ALTER TABLE diagnostic_referrals ENABLE ROW LEVEL SECURITY")
    op.create_table(
        "diagnostic_results",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("execution_id", sa.Integer(), nullable=False),
        sa.Column("visit_service_id", sa.Integer(), nullable=False),
        sa.Column("visit_id", sa.Integer(), nullable=False),
        sa.Column("patient_id", sa.Integer(), nullable=False),
        sa.Column("service_id", sa.Integer(), nullable=False),
        sa.Column("signed_by", sa.Integer(), nullable=False),
        sa.Column(
            "signed_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("conclusion", sa.Text(), nullable=False),
        sa.CheckConstraint(
            "version > 0 AND length(trim(conclusion)) > 0", name="ck_diagnostic_result"
        ),
        sa.ForeignKeyConstraint(
            ["execution_id"],
            ["service_executions.id"],
        ),
        sa.ForeignKeyConstraint(
            ["signed_by"],
            ["doctors.id"],
        ),
        sa.ForeignKeyConstraint(
            ["visit_id", "patient_id"],
            ["visits.id", "visits.patient_id"],
        ),
        sa.ForeignKeyConstraint(
            ["visit_service_id", "visit_id", "service_id"],
            [
                "visit_services.id",
                "visit_services.visit_id",
                "visit_services.service_id",
            ],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("visit_service_id", "version"),
    )
    op.execute("ALTER TABLE diagnostic_results ENABLE ROW LEVEL SECURITY")
    op.create_table(
        "diagnostic_acknowledgements",
        sa.Column("result_id", sa.Integer(), nullable=False),
        sa.Column("acknowledged_by", sa.Integer(), nullable=False),
        sa.Column(
            "acknowledged_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["acknowledged_by"],
            ["doctors.id"],
        ),
        sa.ForeignKeyConstraint(
            ["result_id"],
            ["diagnostic_results.id"],
        ),
        sa.PrimaryKeyConstraint("result_id"),
    )
    op.execute("ALTER TABLE diagnostic_acknowledgements ENABLE ROW LEVEL SECURITY")


def downgrade() -> None:
    for table in (
        "diagnostic_acknowledgements",
        "diagnostic_results",
        "diagnostic_referrals",
        "diagnostic_assignments",
    ):
        if op.get_bind().execute(sa.text(f"SELECT 1 FROM {table} LIMIT 1")).first():
            raise RuntimeError("Downgrade would discard diagnostic records")
    op.drop_table("diagnostic_acknowledgements")
    op.drop_table("diagnostic_results")
    op.drop_table("diagnostic_referrals")
    op.drop_table("diagnostic_assignments")

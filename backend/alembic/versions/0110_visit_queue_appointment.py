"""Persist the explicitly established appointment for a doctor queue visit."""

import sqlalchemy as sa

from alembic import op

revision = "0110_visit_queue_appointment"
down_revision = "0109_emr_calendar_merge"
branch_labels = None
depends_on = None

_TABLE = "visit_queue_appointment_links"


def upgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        op.execute("SET LOCAL lock_timeout = '5s'")
    # The composite keys enforce same-patient ownership in the database.
    op.create_index(
        "ux_appointments_id_patient", "appointments", ["id", "patient_id"], unique=True
    )
    op.create_index("ux_visits_id_patient", "visits", ["id", "patient_id"], unique=True)
    op.create_table(
        _TABLE,
        sa.Column("visit_id", sa.Integer(), primary_key=True, autoincrement=False),
        sa.Column("patient_id", sa.Integer(), nullable=False),
        sa.Column("appointment_id", sa.Integer(), nullable=True),
        sa.ForeignKeyConstraint(
            ["visit_id", "patient_id"],
            ["visits.id", "visits.patient_id"],
            name="fk_queue_appointment_link_visit_patient",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["appointment_id", "patient_id"],
            ["appointments.id", "appointments.patient_id"],
            name="fk_queue_appointment_link_appointment_patient",
            ondelete="CASCADE",
        ),
        sa.UniqueConstraint(
            "appointment_id", name="uq_queue_appointment_link_appointment"
        ),
    )
    if op.get_bind().dialect.name == "postgresql":
        op.execute(
            "ALTER TABLE visit_queue_appointment_links ENABLE ROW LEVEL SECURITY"
        )


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute("SET LOCAL lock_timeout = '5s'")
        op.execute("LOCK TABLE visit_queue_appointment_links IN ACCESS EXCLUSIVE MODE")
    if bind.execute(
        sa.text("SELECT EXISTS (SELECT 1 FROM visit_queue_appointment_links)")
    ).scalar_one():
        raise RuntimeError(
            "Visit appointment link evidence must be retained; roll back application code only."
        )
    op.drop_table(_TABLE)
    op.drop_index("ux_visits_id_patient", table_name="visits")
    op.drop_index("ux_appointments_id_patient", table_name="appointments")

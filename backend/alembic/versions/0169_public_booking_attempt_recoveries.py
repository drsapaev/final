"""Persist short-lived exact public booking attempts for safe recovery."""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0169_booking_attempt_recovery"
down_revision = "0168_telegram_mini_app_sessions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "public_booking_attempt_recoveries",
        sa.Column("id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("patient_id", sa.Integer(), nullable=False),
        sa.Column("operation", sa.String(length=32), nullable=False),
        sa.Column("request_id", sa.Uuid(as_uuid=True), nullable=True),
        sa.Column("idempotency_key", sa.String(length=128), nullable=False),
        sa.Column("request_body", sa.LargeBinary(), nullable=False),
        sa.Column("request_body_sha256", sa.String(length=64), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column(
            "expires_at",
            sa.DateTime(timezone=True),
            nullable=False,
        ),
        sa.CheckConstraint(
            "operation IN ('create_request', 'confirmed_appointment', 'resubmit_request')",
            name="ck_public_booking_attempt_recovery_operation",
        ),
        sa.CheckConstraint(
            "(operation = 'resubmit_request') = (request_id IS NOT NULL)",
            name="ck_public_booking_attempt_recovery_request_id",
        ),
        sa.CheckConstraint(
            "length(request_body) BETWEEN 1 AND 16384",
            name="ck_public_booking_attempt_recovery_body_size",
        ),
        sa.CheckConstraint(
            "length(request_body_sha256) = 64",
            name="ck_public_booking_attempt_recovery_body_hash",
        ),
        sa.CheckConstraint(
            "expires_at > created_at",
            name="ck_public_booking_attempt_recovery_expiry",
        ),
        sa.ForeignKeyConstraint(["patient_id"], ["patients.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id", name="pk_public_booking_attempt_recoveries"),
        sa.UniqueConstraint(
            "patient_id", name="uq_public_booking_attempt_recoveries_patient"
        ),
    )
    op.create_index(
        "ix_public_booking_attempt_recoveries_patient_expiry",
        "public_booking_attempt_recoveries",
        ["patient_id", "expires_at"],
    )
    op.create_index(
        "ix_public_booking_attempt_recoveries_expiry",
        "public_booking_attempt_recoveries",
        ["expires_at"],
    )
    op.execute(
        sa.text(
            "ALTER TABLE public.public_booking_attempt_recoveries "
            "ENABLE ROW LEVEL SECURITY"
        )
    )


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        bind.execute(
            sa.text(
                "LOCK TABLE public.public_booking_attempt_recoveries "
                "IN ACCESS EXCLUSIVE MODE"
            )
        )
    has_attempts = bind.execute(
        sa.text("SELECT EXISTS (" "SELECT 1 FROM public_booking_attempt_recoveries" ")")
    ).scalar_one()
    if has_attempts:
        raise RuntimeError(
            "Refusing to remove pending public booking recovery attempts."
        )

    op.drop_index(
        "ix_public_booking_attempt_recoveries_expiry",
        table_name="public_booking_attempt_recoveries",
    )
    op.drop_index(
        "ix_public_booking_attempt_recoveries_patient_expiry",
        table_name="public_booking_attempt_recoveries",
    )
    op.drop_table("public_booking_attempt_recoveries")

"""Record the actual performer and covering flag for completed visits/appointments.

DOCWORKFLOW-BE-001: doctor queue call/start already admit active same-specialty
covering doctors, so completion honors the same collaboration policy and keeps
provenance for who actually completed the record. Historical rows stay NULL /
false (no backfill is possible). The SQLite path adds the nullable FK column
inline, matching 0103, because rebuilding ``visits`` would destroy its
existing consultation-completion triggers.
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0173_visit_completion_actor"
down_revision = "0172_merge_main_lab_heads"
branch_labels = None
depends_on = None


def upgrade() -> None:
    dialect = op.get_context().dialect.name
    if dialect == "sqlite":
        op.execute(
            "ALTER TABLE visits ADD COLUMN completed_by_user_id "
            "INTEGER REFERENCES users(id) ON DELETE SET NULL"
        )
        op.execute(
            "ALTER TABLE visits ADD COLUMN completed_as_covering "
            "BOOLEAN NOT NULL DEFAULT 0"
        )
        op.execute(
            "ALTER TABLE appointments ADD COLUMN completed_by_user_id "
            "INTEGER REFERENCES users(id) ON DELETE SET NULL"
        )
        op.execute(
            "ALTER TABLE appointments ADD COLUMN completed_as_covering "
            "BOOLEAN NOT NULL DEFAULT 0"
        )
        return
    if dialect != "postgresql":
        raise RuntimeError("Unsupported completion actor database")

    op.add_column(
        "visits",
        sa.Column(
            "completed_by_user_id",
            sa.Integer(),
            sa.ForeignKey(
                "users.id",
                name="fk_visits_completed_by_user",
                ondelete="SET NULL",
            ),
            nullable=True,
        ),
    )
    op.add_column(
        "visits",
        sa.Column(
            "completed_as_covering",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )
    op.add_column(
        "appointments",
        sa.Column(
            "completed_by_user_id",
            sa.Integer(),
            sa.ForeignKey(
                "users.id",
                name="fk_appointments_completed_by_user",
                ondelete="SET NULL",
            ),
            nullable=True,
        ),
    )
    op.add_column(
        "appointments",
        sa.Column(
            "completed_as_covering",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )


def downgrade() -> None:
    dialect = op.get_context().dialect.name
    if dialect not in {"sqlite", "postgresql"}:
        raise RuntimeError("Unsupported completion actor database")
    for table in ("appointments", "visits"):
        if dialect == "sqlite":
            op.execute(f"ALTER TABLE {table} DROP COLUMN completed_as_covering")
            op.execute(f"ALTER TABLE {table} DROP COLUMN completed_by_user_id")
        else:
            op.drop_constraint(
                f"fk_{table}_completed_by_user",
                table,
                type_="foreignkey",
            )
            op.drop_column(table, "completed_as_covering")
            op.drop_column(table, "completed_by_user_id")

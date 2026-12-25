"""Bind captured start appointments to the visit's patient without new storage."""

import sqlalchemy as sa

from alembic import op

revision = "0178_visit_start_patient"
down_revision = "0177_morning_qr_closed_at"
branch_labels = None
depends_on = None

APPOINTMENT_INDEX = "ux_appointments_id_patient"
PAIR_FK = "fk_visits_started_appointment_patient"
VISIT_INSERT = "trg_visit_started_appointment_patient_insert"
VISIT_UPDATE = "trg_visit_started_appointment_patient_update"
APPOINTMENT_UPDATE = "trg_appointment_started_visit_patient_update"


def _sqlite_trigger_name(name: str, schema: str | None) -> str:
    if not schema:
        return name
    return f"{op.get_context().dialect.identifier_preparer.quote_schema(schema)}.{name}"


def _sqlite_check_existing(schema: str | None) -> None:
    visits = sa.table(
        "visits",
        sa.column("started_appointment_id", sa.Integer),
        sa.column("patient_id", sa.Integer),
        schema=schema,
    )
    appointments = sa.table(
        "appointments",
        sa.column("id", sa.Integer),
        sa.column("patient_id", sa.Integer),
        schema=schema,
    )
    mismatch = (
        sa.select(sa.literal(1))
        .select_from(visits)
        .where(
            visits.c.started_appointment_id.is_not(None),
            ~sa.exists(
                sa.select(sa.literal(1)).where(
                    appointments.c.id == visits.c.started_appointment_id,
                    appointments.c.patient_id == visits.c.patient_id,
                )
            ),
        )
        .limit(1)
    )
    if op.get_bind().scalar(mismatch):
        raise RuntimeError("Started appointment patient mismatch prevents migration")


def upgrade() -> None:
    context = op.get_context()
    schema = context.opts.get("version_table_schema")
    dialect = context.dialect.name
    if dialect not in {"postgresql", "sqlite"}:
        raise RuntimeError("Unsupported dialect for started appointment guard")
    if dialect == "sqlite":
        # Triggers are additive: do not rebuild visits (other tables reference
        # it and earlier migrations installed triggers on it). Never backfill
        # an inconsistent clinical pair or silently choose a different one.
        _sqlite_check_existing(schema)
    else:
        op.execute("SET LOCAL lock_timeout = '5s'")

    op.create_index(
        APPOINTMENT_INDEX,
        "appointments",
        ["id", "patient_id"],
        unique=True,
        schema=schema,
    )
    if dialect == "postgresql":
        # Keep 0153's original FK with ON DELETE SET NULL. The deferred
        # composite constraint sees that result at commit, preserving the
        # checked marker, and also rejects changes to either parent's patient.
        # The validated FK rejects any existing mismatched row transactionally.
        op.create_foreign_key(
            PAIR_FK,
            "visits",
            "appointments",
            ["started_appointment_id", "patient_id"],
            ["id", "patient_id"],
            source_schema=schema,
            referent_schema=schema,
            deferrable=True,
            initially="DEFERRED",
        )
        return

    # SQLite migrated databases enforce the same stored identity at statement
    # boundaries instead of rebuilding the heavily referenced visits table.
    # A separately committed partial transfer is rejected on both dialects.
    for name, event in (
        (VISIT_INSERT, "INSERT"),
        (VISIT_UPDATE, "UPDATE OF started_appointment_id, patient_id"),
    ):
        op.execute(f"""
            CREATE TRIGGER {_sqlite_trigger_name(name, schema)}
            BEFORE {event} ON visits FOR EACH ROW
            WHEN NEW.started_appointment_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM appointments a
                WHERE a.id=NEW.started_appointment_id AND a.patient_id=NEW.patient_id
            )
            BEGIN SELECT RAISE(ABORT, 'started appointment patient mismatch'); END
        """)
    op.execute(f"""
        CREATE TRIGGER {_sqlite_trigger_name(APPOINTMENT_UPDATE, schema)}
        BEFORE UPDATE OF patient_id ON appointments FOR EACH ROW
        WHEN EXISTS (SELECT 1 FROM visits v
            WHERE v.started_appointment_id=OLD.id AND v.patient_id<>NEW.patient_id)
        BEGIN SELECT RAISE(ABORT, 'started appointment patient mismatch'); END
    """)


def downgrade() -> None:
    context = op.get_context()
    schema = context.opts.get("version_table_schema")
    if context.dialect.name == "postgresql":
        op.execute("SET LOCAL lock_timeout = '5s'")
        op.drop_constraint(PAIR_FK, "visits", type_="foreignkey", schema=schema)
    elif context.dialect.name == "sqlite":
        for name in (APPOINTMENT_UPDATE, VISIT_UPDATE, VISIT_INSERT):
            op.execute(f"DROP TRIGGER {_sqlite_trigger_name(name, schema)}")
    else:
        raise RuntimeError("Unsupported dialect for started appointment guard")
    op.drop_index(APPOINTMENT_INDEX, table_name="appointments", schema=schema)

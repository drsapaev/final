"""Regression on a migrated, disposable PostgreSQL 15+ default public schema."""

import os

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError

from tests._pg_admin_guard import is_local_admin_dsn


@pytest.fixture
def db():
    dsn = os.environ.get("DATABASE_URL", "")
    if not is_local_admin_dsn(dsn):
        pytest.skip("requires a local disposable PostgreSQL database")
    url = make_url(dsn)
    if not (url.database or "").startswith("clinic_test"):
        pytest.skip("requires a disposable clinic_test PostgreSQL database")
    engine = create_engine(url)
    try:
        with engine.connect() as conn:
            tx = conn.begin()
            try:
                if not conn.scalar(
                    text(
                        """
                    SELECT current_schema()='public' AND
                        pg_catalog.to_regclass('public.alembic_version') IS NOT NULL
                        AND (SELECT nspowner::regrole::text FROM pg_catalog.pg_namespace
                             WHERE nspname='public')='pg_database_owner'
                """
                    )
                ):
                    pytest.skip(
                        "requires migrated PostgreSQL with default public owner"
                    )
                conn.execute(text("SET LOCAL lock_timeout='3s'"))
                yield conn
            finally:
                tx.rollback()
    finally:
        engine.dispose()


def test_visit_invoice_and_payment_writers(db):
    patient = db.scalar(
        text(
            """
        INSERT INTO patients (first_name,last_name,created_at,is_deleted)
        VALUES ('SYNTHETIC-ACL','SYNTHETIC-ACL',now(),false) RETURNING id
    """
        )
    )
    encounter, before = db.execute(
        text(
            """
        INSERT INTO encounters (patient_id,provenance)
        VALUES (:patient,'SYNTHETIC-ACL') RETURNING id,generation
    """
        ),
        {"patient": patient},
    ).one()
    ids = {"patient": patient, "encounter": encounter}
    visit = text(
        """
        INSERT INTO visits (patient_id,status,created_at,discount_mode,approval_status,source,encounter_id)
        VALUES (:patient,'open',now(),'none','approved','desk',:encounter) RETURNING id
    """
    )
    # dev_seed initially flushes a visit without a linked encounter.
    db.execute(visit, {**ids, "encounter": None})
    ids["visit"] = db.scalar(visit, ids)
    generation = text("SELECT generation FROM encounters WHERE id=:encounter")
    after = db.scalar(generation, ids)
    assert after > before

    ids["invoice"] = db.scalar(
        text(
            """
        INSERT INTO payment_invoices (patient_id,total_amount,currency,status,payment_method,created_at)
        VALUES (:patient,10,'UZS','pending','cash',now()) RETURNING id
    """
        ),
        ids,
    )
    link = text(
        """
        INSERT INTO payment_invoice_visits (invoice_id,visit_id,visit_amount,created_at)
        VALUES (:invoice,:visit,10,now())
    """
    )
    db.execute(link, ids)
    db.execute(text("UPDATE payment_invoices SET status='paid' WHERE id=:invoice"), ids)
    db.execute(
        text(
            """
        INSERT INTO payments (visit_id,amount,currency,method,status,created_at)
        VALUES (:visit,10,'UZS','cash','paid',now())
    """
        ),
        ids,
    )
    with pytest.raises(
        DBAPIError, match="foreign key constraint|Visit reference changed"
    ):
        with db.begin_nested():
            db.execute(link, {**ids, "visit": -1})
    with pytest.raises(DBAPIError, match="Encounter generation is server controlled"):
        with db.begin_nested():
            db.execute(
                text("UPDATE encounters SET generation=1 WHERE id=:encounter"), ids
            )
    assert db.scalar(generation, ids) == after

    db.execute(text("SET LOCAL ROLE pg_database_owner"))
    assert db.scalar(text("SELECT count(id) FROM visits WHERE id=:visit"), ids) == 0
    assert (
        db.scalar(text("SELECT count(id) FROM encounters WHERE id=:encounter"), ids)
        == 0
    )


def test_no_broad_grants_or_rls_bypass(db):
    assert db.scalar(
        text(
            """
        SELECT count(*)=4 AND bool_and(relrowsecurity
            AND NOT has_table_privilege('pg_database_owner',oid,'SELECT,UPDATE,DELETE,INSERT'))
        FROM pg_catalog.pg_class WHERE relnamespace='public'::regnamespace
        AND relname IN ('visits','encounters','payment_invoices','payment_invoice_visits')
    """
        )
    )
    assert db.scalar(
        text(
            """
        SELECT has_column_privilege('pg_database_owner','encounters','generation','UPDATE')
           AND NOT has_column_privilege('pg_database_owner','encounters','patient_id','UPDATE')
           AND NOT has_column_privilege('pg_database_owner','visits','patient_id','SELECT')
           AND NOT has_column_privilege('pg_database_owner','payment_invoices','status','UPDATE')
           AND NOT has_sequence_privilege('pg_database_owner',
                  'encounter_financial_generation_seq','UPDATE')
    """
        )
    )

"""Guardrails for the disposable PostgreSQL metadata fast path."""

import os
from unittest.mock import Mock
from uuid import uuid4

import pytest
import sqlalchemy as sa
from sqlalchemy.schema import CreateSchema, DropSchema

from tests._fresh_pg_schema import create_fresh_pg_tables
from tests._pg_admin_guard import is_local_admin_dsn


@pytest.mark.parametrize("schema", ["public", "test_shared", "pg_catalog", ""])
def test_rejects_non_fixture_names_before_connecting(schema):
    engine = Mock()
    metadata = Mock()
    with pytest.raises(ValueError):
        create_fresh_pg_tables(engine, schema, metadata)
    engine.begin.assert_not_called()
    metadata.create_all.assert_not_called()


def test_rejects_explicit_table_schema_before_connecting():
    metadata = sa.MetaData()
    sa.Table("outside", metadata, sa.Column("id", sa.Integer), schema="public")
    engine = Mock()
    with pytest.raises(ValueError):
        create_fresh_pg_tables(engine, "test_cart_doc_elig_" + uuid4().hex, metadata)
    engine.begin.assert_not_called()


def test_fresh_pg_schema_full_ddl_and_no_reuse():
    if (
        os.getenv("GITHUB_ACTIONS") != "true"
        or os.getenv("GITHUB_JOB") != "backend-test-shards"
    ):
        pytest.skip("requires the disposable backend CI service")
    raw = os.getenv("DATABASE_URL", "")
    if not is_local_admin_dsn(raw):
        pytest.fail("expected local disposable PostgreSQL")
    url = sa.engine.make_url(raw)
    if url.query or url.database != "clinicdb" or url.username != "clinic":
        pytest.fail("unexpected CI database")
    schema = "test_fixture_" + uuid4().hex
    metadata = sa.MetaData()
    sa.Table("parent", metadata, sa.Column("id", sa.Integer, primary_key=True))
    sa.Table(
        "child",
        metadata,
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("parent_id", sa.ForeignKey("parent.id"), index=True),
    )
    engine = sa.create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
    created = False
    try:
        with engine.begin() as conn:
            conn.execute(CreateSchema(schema))
        created = True
        with pytest.raises(RuntimeError):
            create_fresh_pg_tables(engine, "test_other_" + uuid4().hex, metadata)

        probes = []

        @sa.event.listens_for(engine, "before_cursor_execute")
        def count_reads(conn, cursor, statement, parameters, context, executemany):
            if statement.lstrip().upper().startswith("SELECT"):
                probes.append(1)

        create_fresh_pg_tables(engine, schema, metadata)
        assert len(probes) == 1
        inspector = sa.inspect(engine)
        assert set(inspector.get_table_names(schema=schema)) == {"parent", "child"}
        index = inspector.get_indexes("child", schema=schema)[0]
        foreign_key = inspector.get_foreign_keys("child", schema=schema)[0]
        assert index["column_names"] == ["parent_id"]
        assert foreign_key["referred_table"] == "parent"
        with pytest.raises(RuntimeError):
            create_fresh_pg_tables(engine, schema, metadata)
    finally:
        try:
            if created:
                with engine.begin() as conn:
                    conn.execute(DropSchema(schema, cascade=True))
        finally:
            engine.dispose()

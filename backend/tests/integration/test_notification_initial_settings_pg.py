"""First notification-settings reads on run-owned PostgreSQL (synthetic only).

Set NOTIFICATION_INITIAL_SETTINGS_PG_ADMIN_URL explicitly to a disposable
local PostgreSQL server. Never derive it from the application DATABASE_URL.
The fixture creates and drops only its own uniquely named database.
"""

from __future__ import annotations

import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, local

import psycopg
import pytest
from psycopg import sql
from sqlalchemy import create_engine, event
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session
from sqlalchemy.pool import NullPool

from app.api.v1.endpoints.notifications import (
    get_or_create_notification_settings,
    get_or_create_user_preferences,
)
from app.models.user import User
from app.models.user_profile import (
    UserNotificationSettings,
    UserPreferences,
    UserProfile,
)
from tests._pg_admin_guard import is_local_admin_dsn


@pytest.fixture
def notification_initial_settings_pg_engine():
    admin_url = os.getenv("NOTIFICATION_INITIAL_SETTINGS_PG_ADMIN_URL", "").strip()
    if not admin_url:
        pytest.skip("NOT_RUN: explicit disposable local PostgreSQL URL is required")
    if not is_local_admin_dsn(admin_url):
        pytest.fail("Only a verified local PostgreSQL admin URL is accepted")

    # Never fall back to another database or host.
    parsed = make_url(admin_url)
    if parsed.database != "postgres":
        pytest.fail("Use the admin database of a dedicated disposable cluster")

    database = f"notif_initial_{uuid.uuid4().hex[:16]}"
    admin = None
    engine = None
    created = False
    try:
        try:
            admin = psycopg.connect(
                parsed.set(drivername="postgresql").render_as_string(hide_password=False),
                autocommit=True,
                connect_timeout=5,
            )
        except psycopg.Error:
            pytest.skip("NOT_RUN: dedicated local PostgreSQL server is unavailable")

        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(database)))
        created = True
        engine = create_engine(
            parsed.set(database=database, drivername="postgresql+psycopg"),
            poolclass=NullPool,
            connect_args={
                "connect_timeout": 5,
                "options": "-c statement_timeout=20000 -c lock_timeout=15000",
            },
        )
        with engine.begin() as conn:
            for model in (User, UserProfile, UserPreferences, UserNotificationSettings):
                model.__table__.create(conn)
            conn.execute(
                User.__table__.insert(),
                [
                    {
                        "id": user_id,
                        "username": f"synthetic-{user_id}",
                        "hashed_password": "not-a-credential",
                    }
                    for user_id in (1, 2, 3)
                ],
            )
            conn.execute(UserProfile.__table__.insert(), {"id": 1, "user_id": 1})
        yield engine
    finally:
        if engine is not None:
            engine.dispose()
        if admin is not None:
            try:
                if created:
                    admin.execute(
                        sql.SQL("DROP DATABASE {} WITH (FORCE)").format(
                            sql.Identifier(database)
                        )
                    )
            finally:
                admin.close()


@pytest.mark.parametrize(
    ("model", "get_or_create", "field", "value"),
    [
        (
            UserNotificationSettings,
            get_or_create_notification_settings,
            "email_appointment_reminder",
            False,
        ),
        (UserPreferences, get_or_create_user_preferences, "language", "uz"),
    ],
)
def test_concurrent_first_read_returns_single_record_and_preserves_other_work(
    notification_initial_settings_pg_engine, model, get_or_create, field, value
):
    engine = notification_initial_settings_pg_engine
    barrier = Barrier(2, timeout=10)
    thread_state = local()

    def after_cursor_execute(_conn, _cursor, statement, _params, _ctx, _many):
        if (
            getattr(thread_state, "armed", False)
            and statement.lstrip().upper().startswith("SELECT")
            and f"FROM {model.__tablename__}" in statement
        ):
            # Synchronize only the first actual SELECT in each session, so
            # both observe a missing row before either can create it.
            thread_state.armed = False
            barrier.wait()

    def first_read(unrelated_user_id):
        with Session(engine, autoflush=False) as db:
            unrelated = db.get(User, unrelated_user_id)
            unrelated.full_name = f"Synthetic edit {unrelated_user_id}"
            thread_state.armed = True
            result = get_or_create(db, 1)
            record_id = result.id
            # The caller owns unrelated work; conflict recovery must not
            # discard it by rolling back the whole Session.
            db.commit()
            return record_id

    event.listen(engine, "after_cursor_execute", after_cursor_execute)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(first_read, user_id) for user_id in (2, 3)]
            record_ids = [future.result(timeout=30) for future in futures]
    finally:
        event.remove(engine, "after_cursor_execute", after_cursor_execute)

    assert record_ids[0] == record_ids[1]
    with Session(engine) as db:
        matching = db.query(model).filter_by(user_id=1).all()
        assert len(matching) == 1
        assert matching[0].id == record_ids[0]
        assert matching[0].profile_id == 1
        for user_id in (2, 3):
            assert db.get(User, user_id).full_name == f"Synthetic edit {user_id}"

        # Subsequent reads must return existing non-default settings unchanged.
        setattr(matching[0], field, value)
        db.commit()
        assert get_or_create(db, 1).id == record_ids[0]
        assert getattr(get_or_create(db, 1), field) == value

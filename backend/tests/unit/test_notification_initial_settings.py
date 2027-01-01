from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy.exc import IntegrityError

from app.api.v1.endpoints.notifications import (
    _initial_settings_unique_conflict,
    get_or_create_notification_settings,
    get_or_create_user_preferences,
)
from app.models.user_profile import (
    UserNotificationSettings,
    UserPreferences,
    UserProfile,
)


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
def test_repeated_initial_settings_read_preserves_preferences(
    db_session, registrar_user, model, get_or_create, field, value
):
    profile = UserProfile(user_id=registrar_user.id)
    db_session.add(profile)
    db_session.flush()

    created = get_or_create(db_session, registrar_user.id)
    original_id = created.id
    setattr(created, field, value)
    db_session.commit()

    repeated = get_or_create(db_session, registrar_user.id)
    assert repeated.id == original_id
    assert repeated.profile_id == profile.id
    assert getattr(repeated, field) == value
    assert db_session.query(model).filter_by(user_id=registrar_user.id).count() == 1


@pytest.mark.parametrize("table", ["user_notification_settings", "user_preferences"])
@pytest.mark.parametrize("column", ["user_id", "profile_id"])
def test_only_owner_uniqueness_conflict_is_recognized(table, column):
    def pg_error(*, sqlstate="23505", table_name=table, constraint_name=None):
        original = SimpleNamespace(
            sqlstate=sqlstate,
            diag=SimpleNamespace(
                table_name=table_name,
                constraint_name=constraint_name or f"{table}_{column}_key",
            ),
        )
        return IntegrityError(None, None, original)

    assert _initial_settings_unique_conflict(pg_error(), table)
    assert not _initial_settings_unique_conflict(
        pg_error(sqlstate="23503"), table
    )
    assert not _initial_settings_unique_conflict(
        pg_error(table_name="other_table"), table
    )
    assert not _initial_settings_unique_conflict(
        pg_error(constraint_name=f"{table}_pkey"), table
    )

    def sqlite_error(message, code=2067):
        original = Exception(message)
        original.sqlite_errorcode = code
        return IntegrityError(None, None, original)

    assert _initial_settings_unique_conflict(
        sqlite_error(f"UNIQUE constraint failed: {table}.{column}"), table
    )
    assert not _initial_settings_unique_conflict(
        sqlite_error(f"UNIQUE constraint failed: {table}.id"), table
    )
    assert not _initial_settings_unique_conflict(
        sqlite_error(f"UNIQUE constraint failed: {table}.{column}", code=787), table
    )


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
@pytest.mark.parametrize("profile_matches", [True, False])
def test_stale_initial_lookup_only_recovers_matching_profile_without_outer_transaction_end(
    db_session, registrar_user, test_doctor_user, model, get_or_create, field, value,
    monkeypatch, profile_matches,
):
    from app.api.v1.endpoints import notifications

    profile = UserProfile(user_id=registrar_user.id)
    db_session.add(profile)
    db_session.flush()
    if profile_matches:
        existing = get_or_create(db_session, registrar_user.id)
    else:
        # A conflicting row with valid foreign keys but an incorrect profile
        # must not be returned as the winning initialization.
        other_profile = UserProfile(user_id=test_doctor_user.id)
        db_session.add(other_profile)
        db_session.flush()
        existing = model(user_id=registrar_user.id, profile_id=other_profile.id)
        db_session.add(existing)
        db_session.flush()
    record_id = existing.id
    existing_profile_id = existing.profile_id
    setattr(existing, field, value)
    db_session.commit()

    # Model a reader whose initial SELECT missed a competing insert. The
    # database contains that committed winner, so the attempted insert
    # really violates its unique owner key.
    if model is UserNotificationSettings:
        crud = notifications.crud_user_notification_settings
        real_lookup = crud.get_by_user_id
        missed_first = False

        def stale_lookup(db, user_id):
            nonlocal missed_first
            if not missed_first:
                missed_first = True
                return None
            return real_lookup(db, user_id)

        monkeypatch.setattr(crud, "get_by_user_id", stale_lookup)
    else:
        real_query = db_session.query
        missed_first = False

        def stale_query(*entities, **kwargs):
            nonlocal missed_first
            if entities == (UserPreferences,) and not missed_first:
                missed_first = True
                return SimpleNamespace(
                    filter=lambda *_: SimpleNamespace(first=lambda: None)
                )
            return real_query(*entities, **kwargs)

        monkeypatch.setattr(db_session, "query", stale_query)

    registrar_user.full_name = "Synthetic unrelated edit"
    db_session.flush()

    # The session fixture itself uses a connection savepoint; value retention
    # alone cannot prove that the helper did not end the outer transaction.
    commit = Mock(side_effect=AssertionError("unexpected outer commit"))
    rollback = Mock(side_effect=AssertionError("unexpected outer rollback"))
    monkeypatch.setattr(db_session, "commit", commit)
    monkeypatch.setattr(db_session, "rollback", rollback)

    if profile_matches:
        recovered = get_or_create(db_session, registrar_user.id)
        assert recovered.id == record_id
        assert recovered.profile_id == profile.id
        assert getattr(recovered, field) == value
    else:
        with pytest.raises(IntegrityError) as error:
            get_or_create(db_session, registrar_user.id)
        assert _initial_settings_unique_conflict(error.value, model.__tablename__)
        unchanged = db_session.query(model).filter_by(id=record_id).one()
        assert unchanged.profile_id == existing_profile_id != profile.id
        assert getattr(unchanged, field) == value
    commit.assert_not_called()
    rollback.assert_not_called()
    db_session.expire(registrar_user)
    assert registrar_user.full_name == "Synthetic unrelated edit"
    assert db_session.query(model).filter_by(user_id=registrar_user.id).count() == 1

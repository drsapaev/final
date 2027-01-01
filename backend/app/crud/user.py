from __future__ import annotations

from datetime import UTC, datetime, timedelta

from passlib.context import CryptContext
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.user import User

# Контекст для хеширования паролей
pwd_context = CryptContext(schemes=["argon2", "bcrypt"], deprecated="auto")


def _to_dict(u: User) -> dict:
    return {
        "id": getattr(u, "id", None),
        "username": getattr(u, "username", None),
        "full_name": getattr(u, "full_name", None),
        "email": getattr(u, "email", None),
        "is_active": getattr(u, "is_active", True),
        "is_superuser": getattr(u, "is_superuser", False),
        "hashed_password": getattr(u, "hashed_password", None),
    }


# === СИНХРОННЫЕ ВАРИАНТЫ (если где-то используются) ===
def get_user_by_username(db: Session, username: str) -> dict | None:
    stmt = select(User).where(User.username == username)
    user = db.execute(stmt).scalar_one_or_none()
    return _to_dict(user) if user else None


def get_user_by_id(db: Session, user_id: int) -> dict | None:
    stmt = select(User).where(User.id == user_id)
    user = db.execute(stmt).scalar_one_or_none()
    return _to_dict(user) if user else None


# === АСИНХРОННЫЕ ВАРИАНТЫ (для AsyncSession) ===
async def a_get_user_by_username(db: AsyncSession, username: str) -> User | None:
    res = await db.execute(select(User).where(User.username == username))
    return res.scalars().first()


async def a_get_user_by_id(db: AsyncSession, user_id: int) -> User | None:
    res = await db.execute(select(User).where(User.id == user_id))
    return res.scalars().first()


# === ФУНКЦИИ ДЛЯ МОБИЛЬНОГО API ===


def get_user_by_phone(db: Session, phone: str) -> User | None:
    """Получить пользователя по номеру телефона.

    У модели User НЕТ колонки phone — номер живёт в UserProfile.phone
    (user_profiles). Прежний фильтр User.phone поднимал AttributeError,
    и ветка сброса пароля по телефону падала 500 на каждый запрос.
    """
    from app.models.user_profile import UserProfile  # noqa: PLC0415

    stmt = (
        select(User)
        .join(UserProfile, UserProfile.user_id == User.id)
        .where(UserProfile.phone == phone)
        .limit(1)
    )
    return db.execute(stmt).scalars().first()


def get_user_by_email(db: Session, email: str) -> User | None:
    """Получить пользователя по email (используется password reset).

    users.email не имеет DB-уникальности — терпим legacy-дубликаты
    так же, как authentication-CRUD (.first()), иначе
    MultipleResultsFound ломает reset-путь для затронутых адресов.
    """
    stmt = select(User).where(User.email == email).limit(1)
    return db.execute(stmt).scalars().first()


def get_user_by_telegram_id(db: Session, telegram_id: str) -> User | None:
    """Получить пользователя по Telegram ID"""
    stmt = select(User).where(User.telegram_id == telegram_id)
    return db.execute(stmt).scalar_one_or_none()


def create_user(db: Session, user_data: dict) -> User:
    """Создать нового пользователя"""
    # Хешируем пароль если он есть
    if "password" in user_data:
        user_data["hashed_password"] = pwd_context.hash(user_data.pop("password"))

    # Устанавливаем значения по умолчанию (least privilege)
    user_data.setdefault("role", "Patient")
    user_data.setdefault("is_active", True)
    user_data.setdefault("is_superuser", False)
    user_data.setdefault("created_at", datetime.now(UTC))

    user = User(**user_data)
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def verify_password(password: str, hashed_password: str) -> bool:
    """Проверить пароль"""
    return pwd_context.verify(password, hashed_password)


def authenticate_user(db: Session, username: str, password: str) -> User | None:
    """Аутентификация пользователя"""
    user = get_user_by_username(db, username)
    if not user:
        return None

    # Если user - это словарь, получаем объект User
    if isinstance(user, dict):
        user_obj = db.execute(
            select(User).where(User.username == username)
        ).scalar_one_or_none()
        if not user_obj or not verify_password(password, user_obj.hashed_password):
            return None
        return user_obj

    if not verify_password(password, user.hashed_password):
        return None

    return user


def get_user_permissions(user: User) -> list[str]:
    """Получить разрешения пользователя"""
    permissions = []

    # Базовые разрешения для всех пользователей
    permissions.extend(["read:profile", "update:profile"])

    # Разрешения в зависимости от роли
    if user.role == "Admin":
        permissions.extend(
            [
                "read:all",
                "create:all",
                "update:all",
                "delete:all",
                "manage:users",
                "manage:appointments",
                "manage:patients",
                "view:analytics",
                "manage:settings",
            ]
        )
    elif user.role == "Doctor":
        permissions.extend(
            [
                "read:patients",
                "create:appointments",
                "update:appointments",
                "read:medical_records",
                "create:medical_records",
                "update:medical_records",
                "read:lab_results",
                "create:prescriptions",
            ]
        )
    elif user.role == "Patient":
        permissions.extend(
            [
                "read:own_appointments",
                "create:appointments",
                "read:own_medical_records",
                "read:own_lab_results",
                "read:own_payments",
            ]
        )
    elif user.role == "Registrar":
        permissions.extend(
            [
                "read:patients",
                "create:appointments",
                "update:appointments",
                "read:appointments",
                "manage:queue",
            ]
        )
    elif user.role == "Cashier":
        permissions.extend(
            [
                "read:appointments",
                "update:payments",
                "read:payments",
                "create:payments",
                "read:patients",
            ]
        )
    elif user.role == "Lab":
        permissions.extend(
            [
                "read:lab_tests",
                "create:lab_tests",
                "update:lab_tests",
                "read:lab_results",
                "create:lab_results",
                "update:lab_results",
            ]
        )

    return permissions


def create_access_token(data: dict) -> str:
    """Создать токен доступа"""
    import jwt

    to_encode = data.copy()
    expire = datetime.now(UTC) + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update({"exp": expire})
    encoded_jwt = jwt.encode(
        to_encode, settings.AUTH_SECRET, algorithm=settings.AUTH_ALGORITHM
    )
    return encoded_jwt


def search_users(db: Session, query: str, limit: int = 10) -> list[User]:
    """
    Поиск пользователей по имени, телефону или email
    """
    search_pattern = f"%{query}%"

    stmt = (
        select(User)
        .where(
            or_(
                User.full_name.ilike(search_pattern),
                User.username.ilike(search_pattern),
                User.email.ilike(search_pattern),
                # Телефон ищем в профиле: у users нет колонки phone.
                User.id.in_(
                    select(UserProfile.user_id).where(
                        UserProfile.phone.ilike(search_pattern)
                    )
                ),
            )
        )
        .limit(limit)
    )

    result = db.execute(stmt)
    return result.scalars().all()


def get(db: Session, id: int) -> User | None:
    """Получить пользователя по ID"""
    return db.query(User).filter(User.id == id).first()


# === PR-2: FCM token management wrappers ===

# Whitelisted fields that update_user is allowed to set on the User model.
# Keep this explicit to prevent mass-assignment from arbitrary API payloads.
_USER_UPDATABLE_FIELDS: set[str] = {
    "device_token",
    "device_type",
    "device_info",
    "push_notifications_enabled",
    "full_name",
    "email",
    "is_active",
}


def update_user(db: Session, *, user_id: int, user_data: dict) -> User | None:
    """Update whitelisted fields on a User row.

    PR-2: Previously the FCM endpoints called a non-existent `crud_user.update_user`
    and crashed with HTTP 500. This wrapper accepts a partial dict and only
    writes attributes that exist on the User model and are in the whitelist.
    Returns the updated User, or None if the user was not found.
    """
    user = db.get(User, user_id)
    if user is None:
        return None
    for key, value in user_data.items():
        if key in _USER_UPDATABLE_FIELDS and hasattr(User, key):
            setattr(user, key, value)
    db.commit()
    db.refresh(user)
    return user


def get_users_by_ids(db: Session, *, user_ids: list[int]) -> list[User]:
    """Return Users whose id is in user_ids. PR-2: was missing, FCM endpoints crashed."""
    if not user_ids:
        return []
    stmt = select(User).where(User.id.in_(user_ids))
    return list(db.execute(stmt).scalars().all())


def get_users_with_fcm_tokens(db: Session) -> list[User]:
    """Return all Users that have a non-empty device_token. PR-2: was missing."""
    stmt = select(User).where(User.device_token.isnot(None)).where(
        User.device_token != ""
    )
    return list(db.execute(stmt).scalars().all())


def clear_device_token_if_unchanged(
    db: Session, *, user_id: int, expected_token: str
) -> bool:
    """PR-5: atomic conditional cleanup of a dead FCM token.

    Clears the single-device registry only when it still holds
    ``expected_token`` (codex rounds 3-4: a replacement token registered
    while a failing send was in flight is never wiped, and only canonical
    UNREGISTERED verdicts reach this point). Returns True when a row was
    cleared.
    """
    updated = (
        db.query(User)
        .filter(User.id == user_id, User.device_token == expected_token)
        .update(
            {
                "device_token": None,
                "device_type": None,
                "device_info": None,
                "push_notifications_enabled": False,
            },
            synchronize_session=False,
        )
    )
    db.commit()
    return bool(updated)


# Channel switches are global. Mobile categories are an additional veto,
# so enabling a category never overrides a more granular web opt-out.
from app.models.user_profile import (
    UserNotificationSettings,
    UserPreferences,
    UserProfile,
)

_CHANNEL_DEFAULTS = {
    "push_notifications": True,
    "sms_notifications": False,
    "email_notifications": True,
}
_CATEGORY_EVENTS = {
    "appointment_reminders": "appointment_reminder",
    "lab_results_notifications": "lab_results",
}


def notification_category_enabled(
    preferences: UserPreferences | None, event_type: str
) -> bool:
    if event_type == "lab_result_sent_confirmation":
        event_type = "lab_results"
    security = getattr(preferences, "security_settings", None)
    categories = security.get("notification_categories") if isinstance(security, dict) else None
    return not isinstance(categories, dict) or categories.get(event_type) is not False


def update_notification_settings(
    db: Session, *, user_id: int, settings: dict[str, bool],
) -> None:
    """Save only the explicitly supplied mobile preferences."""
    if not settings or db.get(User, user_id) is None:
        return
    profile = db.scalar(select(UserProfile).where(UserProfile.user_id == user_id))
    if profile is None:
        profile = UserProfile(user_id=user_id)
        db.add(profile)
        db.flush()

    prefs = db.scalar(select(UserPreferences).where(UserPreferences.user_id == user_id))
    if prefs is None:
        prefs = UserPreferences(user_id=user_id, profile_id=profile.id)
        db.add(prefs)
    for key in _CHANNEL_DEFAULTS:
        if key in settings:
            setattr(prefs, key, settings[key])

    changes = {event: settings[key] for key, event in _CATEGORY_EVENTS.items() if key in settings}
    if changes:
        security = prefs.security_settings if isinstance(prefs.security_settings, dict) else {}
        categories = security.get("notification_categories")
        prefs.security_settings = {
            **security,
            "notification_categories": {
                **(categories if isinstance(categories, dict) else {}),
                **changes,
            },
        }

    if "promotions_notifications" in settings:
        notif = db.scalar(select(UserNotificationSettings).where(UserNotificationSettings.user_id == user_id))
        if notif is None:
            notif = UserNotificationSettings(
                user_id=user_id, profile_id=profile.id,
                # A first explicit mobile opt-in must also work when the
                # newsletter field causes a granular settings row to be created.
                sms_appointment_reminder=bool(
                    settings.get("sms_notifications") and settings.get("appointment_reminders")
                ),
            )
            db.add(notif)
        notif.email_newsletter = settings["promotions_notifications"]
    db.commit()


def get_notification_settings(db: Session, *, user_id: int) -> dict[str, bool]:
    """Read saved preferences without creating a profile as a side effect."""
    prefs = db.scalar(select(UserPreferences).where(UserPreferences.user_id == user_id))
    newsletter = db.scalar(
        select(UserNotificationSettings.email_newsletter).where(UserNotificationSettings.user_id == user_id)
    )
    return {
        **{key: getattr(prefs, key, default) for key, default in _CHANNEL_DEFAULTS.items()},
        **{key: notification_category_enabled(prefs, event) for key, event in _CATEGORY_EVENTS.items()},
        "promotions_notifications": bool(newsletter),
    }

"""
Сервис безопасности для подтверждений визитов
Включает rate limiting, валидацию токенов, аудит и защиту от злоупотреблений
"""

import hashlib
import logging
import secrets
import threading
from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from math import ceil
from typing import Any

from sqlalchemy import and_
from sqlalchemy.orm import Session

from app.models.visit import Visit

logger = logging.getLogger(__name__)


def _as_aware_utc(value: datetime) -> datetime:
    """Return ``value`` as a timezone-aware UTC datetime.

    SQLAlchemy ``DateTime(timezone=True)`` columns return aware datetimes on
    PostgreSQL but naive datetimes on SQLite (used by the test suite). Mixing
    naive and aware datetimes in comparisons raises ``TypeError``. Normalize
    every datetime read from the database to aware UTC before comparing with
    ``datetime.now(UTC)``.
    """
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


@dataclass
class SecurityCheckResult:
    """Результат проверки безопасности"""

    allowed: bool
    reason: str
    retry_after: int | None = None
    remaining_attempts: int | None = None


@dataclass
class RateLimitConfig:
    """Конфигурация rate limiting"""

    max_attempts: int
    window_minutes: int
    cooldown_minutes: int


RATE_LIMIT_REASON = "Слишком много попыток. Повторите позже"


class ConfirmationRateLimitStore:
    """Process-wide sliding-window limiter shared by confirmation services.

    The service is constructed per request, so counters must live at module
    scope. ``consume`` checks and records in one lock-protected step, which
    makes invalid-token attempts count against the IP budget even when no
    visit can be resolved. Each process enforces its own budget; the global
    security middleware remains the outer per-process bound.
    """

    def __init__(self) -> None:
        self._events: dict[tuple[str, str], deque[datetime]] = defaultdict(deque)
        self._blocked_until: dict[tuple[str, str], datetime] = {}
        self._lock = threading.Lock()

    def clear(self) -> None:
        """Drop every counter and cooldown (used by test isolation)."""
        with self._lock:
            self._events.clear()
            self._blocked_until.clear()

    def consume(
        self,
        scope_key: str,
        action: str,
        config: RateLimitConfig,
        now: datetime | None = None,
    ) -> SecurityCheckResult:
        """Consume one attempt, returning the gate decision for this request."""
        current = now or datetime.now(UTC)
        key = (scope_key, action)
        with self._lock:
            blocked_until = self._blocked_until.get(key)
            if blocked_until is not None:
                if blocked_until > current:
                    return SecurityCheckResult(
                        allowed=False,
                        reason=RATE_LIMIT_REASON,
                        retry_after=max(
                            1, ceil((blocked_until - current).total_seconds())
                        ),
                        remaining_attempts=0,
                    )
                self._blocked_until.pop(key, None)

            events = self._events[key]
            window_start = current - timedelta(minutes=config.window_minutes)
            while events and events[0] <= window_start:
                events.popleft()

            if len(events) >= config.max_attempts:
                self._blocked_until[key] = current + timedelta(
                    minutes=config.cooldown_minutes
                )
                return SecurityCheckResult(
                    allowed=False,
                    reason=RATE_LIMIT_REASON,
                    retry_after=max(1, config.cooldown_minutes * 60),
                    remaining_attempts=0,
                )

            events.append(current)
            return SecurityCheckResult(
                allowed=True,
                reason="Rate limit OK",
                remaining_attempts=config.max_attempts - len(events),
            )

    def record(
        self,
        scope_key: str,
        action: str,
        config: RateLimitConfig,
        now: datetime | None = None,
    ) -> None:
        """Record a non-gating counter (for example failed_confirmation)."""
        current = now or datetime.now(UTC)
        with self._lock:
            events = self._events[(scope_key, action)]
            window_start = current - timedelta(minutes=config.window_minutes)
            while events and events[0] <= window_start:
                events.popleft()
            events.append(current)


confirmation_rate_limit_store = ConfirmationRateLimitStore()


class ConfirmationSecurityService:
    """Сервис безопасности подтверждений визитов"""

    # Конфигурация rate limiting по типам действий
    RATE_LIMITS = {
        'confirmation_attempt': RateLimitConfig(
            max_attempts=5, window_minutes=15, cooldown_minutes=30
        ),
        'token_generation': RateLimitConfig(
            max_attempts=3, window_minutes=60, cooldown_minutes=60
        ),
        'failed_confirmation': RateLimitConfig(
            max_attempts=10, window_minutes=60, cooldown_minutes=120
        ),
    }

    def __init__(self, db: Session):
        self.db = db

    def validate_confirmation_request(
        self,
        token: str,
        source_ip: str | None = None,
        user_agent: str | None = None,
        channel: str = "unknown",
    ) -> SecurityCheckResult:
        """
        Валидирует запрос на подтверждение визита

        Args:
            token: Токен подтверждения
            source_ip: IP адрес источника запроса
            user_agent: User-Agent браузера/приложения
            channel: Канал подтверждения (telegram, pwa, phone)

        Returns:
            SecurityCheckResult с результатом проверки
        """
        try:
            # SECURITY: Consume the IP attempt budget before resolving
            # the token so invalid-token brute force is rate limited too.
            if source_ip:
                ip_check = self._check_rate_limit_by_ip(
                    source_ip, "confirmation_attempt"
                )
                if not ip_check.allowed:
                    self._log_security_event(
                        "rate_limit_ip",
                        {
                            "source_ip": source_ip,
                            "channel": channel,
                            "retry_after": ip_check.retry_after,
                        },
                    )
                    return ip_check

            # 1. Проверяем существование и валидность токена
            visit = self._get_visit_by_token(token)
            if not visit:
                logger.debug(
                    "Confirmation token lookup returned no visit token_hash=%s channel=%s",
                    self._hash_token(token),
                    channel,
                )
                self._log_security_event(
                    "invalid_token",
                    {
                        "token": self._hash_token(token),
                        "source_ip": source_ip,
                        "user_agent": user_agent,
                        "channel": channel,
                    },
                )
                return SecurityCheckResult(
                    allowed=False, reason="Недействительный токен подтверждения"
                )

            logger.debug(
                "Confirmation token lookup matched visit visit_id=%s status=%s has_expiration=%s",
                visit.id,
                visit.status,
                bool(visit.confirmation_expires_at),
            )

            # 2. Проверяем срок действия токена
            if (
                visit.confirmation_expires_at
                and _as_aware_utc(visit.confirmation_expires_at) < datetime.now(UTC)
            ):
                logger.debug("Confirmation token expired visit_id=%s", visit.id)
                self._log_security_event(
                    "expired_token",
                    {
                        "visit_id": visit.id,
                        "token": self._hash_token(token),
                        "expired_at": visit.confirmation_expires_at.isoformat(),
                        "source_ip": source_ip,
                        "channel": channel,
                    },
                )
                return SecurityCheckResult(
                    allowed=False, reason="Срок действия токена истек"
                )

            # 3. Проверяем статус визита
            if visit.status not in ["pending_confirmation"]:
                logger.debug(
                    "Confirmation token rejected by visit status visit_id=%s status=%s",
                    visit.id,
                    visit.status,
                )
                return SecurityCheckResult(
                    allowed=False, reason=f"Визит уже имеет статус: {visit.status}"
                )

            # 5. Проверяем rate limiting по пациенту
            patient_check = self._check_rate_limit_by_patient(
                visit.patient_id, "confirmation_attempt"
            )
            if not patient_check.allowed:
                self._log_security_event(
                    "rate_limit_patient",
                    {
                        "patient_id": visit.patient_id,
                        "visit_id": visit.id,
                        "channel": channel,
                        "retry_after": patient_check.retry_after,
                    },
                )
                return patient_check

            # 6. Проверяем подозрительную активность
            suspicious_check = self._check_suspicious_activity(
                visit, source_ip, user_agent, channel
            )
            if not suspicious_check.allowed:
                return suspicious_check

            # Все проверки пройдены
            self._log_security_event(
                "validation_passed",
                {
                    "visit_id": visit.id,
                    "patient_id": visit.patient_id,
                    "source_ip": source_ip,
                    "channel": channel,
                },
            )

            return SecurityCheckResult(
                allowed=True, reason="Запрос прошел все проверки безопасности"
            )

        except Exception as e:
            logger.error("Confirmation validation failed error_type=%s", type(e).__name__)
            return SecurityCheckResult(
                allowed=False, reason="Внутренняя ошибка системы безопасности"
            )

    def validate_token_generation_request(
        self,
        patient_id: int,
        source_ip: str | None = None,
        user_id: int | None = None,
    ) -> SecurityCheckResult:
        """
        Валидирует запрос на генерацию нового токена подтверждения
        """
        try:
            # 1. Проверяем rate limiting по пациенту
            patient_check = self._check_rate_limit_by_patient(
                patient_id, "token_generation"
            )
            if not patient_check.allowed:
                self._log_security_event(
                    "rate_limit_token_generation",
                    {
                        "patient_id": patient_id,
                        "source_ip": source_ip,
                        "user_id": user_id,
                        "retry_after": patient_check.retry_after,
                    },
                )
                return patient_check

            # 2. Проверяем rate limiting по IP
            if source_ip:
                ip_check = self._check_rate_limit_by_ip(source_ip, "token_generation")
                if not ip_check.allowed:
                    self._log_security_event(
                        "rate_limit_token_generation_ip",
                        {
                            "patient_id": patient_id,
                            "source_ip": source_ip,
                            "user_id": user_id,
                            "retry_after": ip_check.retry_after,
                        },
                    )
                    return ip_check

            return SecurityCheckResult(
                allowed=True, reason="Генерация токена разрешена"
            )

        except Exception as e:
            logger.error(f"Ошибка валидации генерации токена: {e}")
            return SecurityCheckResult(
                allowed=False, reason="Внутренняя ошибка системы безопасности"
            )

    def generate_secure_token(self, visit_id: int) -> str:
        """
        Генерирует криптографически стойкий токен подтверждения
        """
        # Используем secrets для криптографически стойкой генерации
        random_part = secrets.token_urlsafe(32)

        # Добавляем контекстную информацию для дополнительной безопасности
        context = f"{visit_id}:{datetime.now(UTC).timestamp()}"
        context_hash = hashlib.sha256(context.encode()).hexdigest()[:16]

        # Комбинируем части
        token = f"{random_part}-{context_hash}"

        self._log_security_event(
            "token_generated",
            {"visit_id": visit_id, "token_hash": self._hash_token(token)},
        )

        return token

    def record_confirmation_attempt(
        self,
        visit_id: int,
        success: bool,
        source_ip: str | None = None,
        user_agent: str | None = None,
        channel: str = "unknown",
        error_reason: str | None = None,
    ):
        """
        Записывает попытку подтверждения для аудита и rate limiting
        """
        try:
            event_type = "confirmation_success" if success else "confirmation_failed"

            event_data = {
                "visit_id": visit_id,
                "source_ip": source_ip,
                "user_agent": user_agent,
                "channel": channel,
                "success": success,
            }

            if not success and error_reason:
                event_data["error_reason"] = error_reason

            self._log_security_event(event_type, event_data)

            # The validation path already consumed the confirmation_attempt
            # budget; only failure telemetry is recorded here.
            visit = self.db.query(Visit).filter(Visit.id == visit_id).first()
            if visit:
                if not success:
                    self._update_rate_limit_counter(
                        f"patient:{visit.patient_id}", "failed_confirmation"
                    )
                    if source_ip:
                        self._update_rate_limit_counter(
                            f"ip:{source_ip}", "failed_confirmation"
                        )

        except Exception as e:
            logger.error("Confirmation attempt recording failed error_type=%s", type(e).__name__)

    def cleanup_expired_tokens(self) -> int:
        """
        Очищает истекшие токены подтверждения
        Возвращает количество очищенных записей
        """
        try:
            # Находим визиты с истекшими токенами
            expired_visits = (
                self.db.query(Visit)
                .filter(
                    and_(
                        Visit.status == "pending_confirmation",
                        Visit.confirmation_expires_at < datetime.now(UTC),
                    )
                )
                .all()
            )

            count = 0
            for visit in expired_visits:
                # Issue #06 Phase 3 (Gate D fix): delegate to
                # VisitLifecycleService with commit=False to preserve
                # batch atomicity. Original code committed ONCE at the
                # end of the loop (if count > 0: self.db.commit()).
                from app.services.visit_lifecycle_service import VisitLifecycleService

                try:
                    VisitLifecycleService(self.db).expire_confirmation(
                        visit_id=visit.id,
                        reason="token_expired_cleanup",
                        commit=False,  # CRITICAL: batch owns the transaction
                    )
                except Exception as exc:
                    logger.warning(
                        "confirmation_security: skip expire for visit_id=%s "
                        "status=%s reason=%s",
                        visit.id, visit.status, str(exc),
                    )
                    continue
                count += 1

                self._log_security_event(
                    "token_expired_cleanup",
                    {
                        "visit_id": visit.id,
                        "patient_id": visit.patient_id,
                        "original_expires_at": (
                            visit.confirmation_expires_at.isoformat()
                            if visit.confirmation_expires_at
                            else None
                        ),
                    },
                )

            if count > 0:
                self.db.commit()
                logger.info(f"Очищено {count} истекших токенов подтверждения")

            return count

        except Exception as e:
            logger.error(f"Ошибка очистки истекших токенов: {e}")
            self.db.rollback()
            return 0

    def get_security_stats(self, hours: int = 24) -> dict[str, Any]:
        """
        Получает статистику безопасности за указанный период
        """
        try:
            since = datetime.now(UTC) - timedelta(hours=hours)

            # Здесь должна быть логика получения статистики из таблицы аудита
            # Пока возвращаем заглушку
            stats = {
                "period_hours": hours,
                "since": since.isoformat(),
                "confirmation_attempts": 0,
                "successful_confirmations": 0,
                "failed_confirmations": 0,
                "rate_limit_blocks": 0,
                "suspicious_activity_blocks": 0,
                "expired_tokens_cleaned": 0,
            }

            return stats

        except Exception as e:
            logger.error(f"Ошибка получения статистики безопасности: {e}")
            return {"error": str(e)}

    # Приватные методы

    def _get_visit_by_token(self, token: str) -> Visit | None:
        """Получает визит по токену подтверждения"""
        return self.db.query(Visit).filter(Visit.confirmation_token == token).first()

    def _hash_token(self, token: str) -> str:
        """Хеширует токен для логирования (безопасность)"""
        return hashlib.sha256(token.encode()).hexdigest()[:16]

    def _check_rate_limit_by_ip(self, ip: str, action: str) -> SecurityCheckResult:
        """Consume one attempt from the sliding-window budget for this IP."""
        config = self.RATE_LIMITS[action]
        return confirmation_rate_limit_store.consume(f"ip:{ip}", action, config)

    def _check_rate_limit_by_patient(
        self, patient_id: int, action: str
    ) -> SecurityCheckResult:
        """Consume one attempt from the sliding-window budget for this patient."""
        config = self.RATE_LIMITS[action]
        return confirmation_rate_limit_store.consume(
            f"patient:{patient_id}", action, config
        )

    def _check_suspicious_activity(
        self,
        visit: Visit,
        source_ip: str | None,
        user_agent: str | None,
        channel: str,
    ) -> SecurityCheckResult:
        """Проверяет подозрительную активность"""
        try:
            # 1. Проверяем множественные попытки с разных IP
            if source_ip:
                # Логика проверки множественных IP для одного визита
                pass

            # 2. Проверяем подозрительные User-Agent
            if user_agent:
                suspicious_agents = ["bot", "crawler", "spider", "scraper"]
                if any(agent in user_agent.lower() for agent in suspicious_agents):
                    self._log_security_event(
                        "suspicious_user_agent",
                        {
                            "visit_id": visit.id,
                            "user_agent": user_agent,
                            "source_ip": source_ip,
                        },
                    )
                    return SecurityCheckResult(
                        allowed=False, reason="подозрительный User-Agent"
                    )

            # 3. Проверяем временные аномалии
            if visit.created_at:
                time_since_creation = datetime.now(UTC) - _as_aware_utc(visit.created_at)
                if (
                    time_since_creation.total_seconds() < 60
                ):  # Слишком быстро после создания
                    self._log_security_event(
                        "too_fast_confirmation",
                        {
                            "visit_id": visit.id,
                            "time_since_creation": time_since_creation.total_seconds(),
                            "source_ip": source_ip,
                        },
                    )
                    # Не блокируем подтверждение: пациент может подтвердить сразу после получения ссылки.
                    return SecurityCheckResult(
                        allowed=True, reason="Подозрительная активность не обнаружена"
                    )

            return SecurityCheckResult(
                allowed=True, reason="Подозрительная активность не обнаружена"
            )

        except Exception as e:
            logger.error(f"Ошибка проверки подозрительной активности: {e}")
            return SecurityCheckResult(
                allowed=True, reason="Ошибка проверки, разрешаем"
            )

    def _update_rate_limit_counter(self, key: str, action: str):
        """Record a non-gating counter (for example failed_confirmation)."""
        config = self.RATE_LIMITS.get(action)
        if config is None:
            logger.debug("Rate limit counter skipped for unknown action")
            return
        confirmation_rate_limit_store.record(key, action, config)

    def _log_security_event(self, event_type: str, data: dict[str, Any]):
        """Логирует событие безопасности"""
        event = {
            "timestamp": datetime.now(UTC).isoformat(),
            "event_type": event_type,
            "data": data,
        }

        # В продакшене здесь должна быть запись в специальную таблицу аудита
        logger.info(f"Security event: {event_type}", extra={"security_event": event})

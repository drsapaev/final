"""
API endpoints для системы аутентификации
"""

import json
import logging
from datetime import UTC, datetime
from typing import Any, NoReturn

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import exc as db_errors
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.api.deps import get_current_user, oauth2_scheme
from app.core.rate_limiter import limiter
from app.crud.authentication import (
    user_activity,
    user_session,
)
from app.db.session import get_db
from app.db.windows_roles import RoleBoundaryError
from app.models.user import User
from app.schemas.authentication import (
    AuthStatusResponse,
    AuthSuccessResponse,
    EmailVerificationConfirmRequest,
    LoginRequest,
    LoginResponse,
    LogoutRequest,
    LogoutResponse,
    PasswordChangeRequest,
    PasswordResetConfirmRequest,
    PasswordResetRequest,
    RefreshTokenRequest,
    RefreshTokenResponse,
    SessionListResponse,
    SessionRevokeRequest,
    UserActivityResponse,
    UserProfileResponse,
    UserProfileUpdateRequest,
    UserSessionResponse,
)
from app.schemas.clinic import ServiceUnavailableDetail
from app.services.authentication_api_service import (
    AuthenticationApiDomainError,
    AuthenticationApiService,
)
from app.services.authentication_service import (
    get_authentication_service,
)
from app.services.email_sms_enhanced import get_email_sms_enhanced_service
from app.services.email_verification_delivery import (
    VerificationConfigurationError,
    VerificationExpired,
    VerificationRateLimited,
    activate_verification,
    reserve_verification,
    verification_email,
    verification_url,
)

# AUTH-BE-002 (#4063): SSOT for the enumeration-resistant generic message —
# the same text /password-reset/initiate returns for every outcome.
from app.services.password_reset_service import (
    _EMAIL_RESET_GENERIC_MESSAGE,
    EmailResetUnavailable,
    get_password_reset_service,
    schedule_email_reset,
)
from app.services.patient_phone_scope import PatientPhoneScopeConflict
from app.services.profile_contact_security import (
    ProfileBearerInvalid,
    capture_profile_bearer,
)
from app.services.user_management_service import get_user_management_service

router = APIRouter()
logger = logging.getLogger(__name__)
_SESSION_BINDING_UNAVAILABLE = (
    "Невозможно определить отдельную сессию для отзыва. " "Выйдите со всех устройств."
)


def get_client_info(request: Request) -> tuple[str, str]:
    """Получить информацию о клиенте"""
    ip_address = request.client.host if request.client else "unknown"
    user_agent = request.headers.get("user-agent", "unknown")
    return ip_address, user_agent


def raise_authentication_internal_error(action: str, exc: Exception) -> NoReturn:
    logger.error(
        "Authentication endpoint failed action=%s error_type=%s",
        action,
        type(exc).__name__,
    )
    raise HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail="Internal server error",
    ) from exc


def _as_utc_aware(value: datetime) -> datetime:
    """AUTH-BE-001 (#4063): normalize a possibly-naive datetime to UTC-aware.

    ``UserSession.expires_at`` is ``DateTime(timezone=True)``: PostgreSQL
    (production) returns timezone-aware values while SQLite (tests/dev)
    returns naive ones. Comparing a naive ``utcnow()`` against an aware
    column raises ``TypeError`` — the exact production break documented in
    the logout-path docstring (Sentry 3E, follow-up to #3122). Normalize
    before every session-expiry comparison.
    """
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value


@router.post(
    "/login",
    response_model=LoginResponse,
    responses={
        503: {
            "model": ServiceUnavailableDetail,
            "description": "Login temporarily unavailable",
        }
    },
)
@limiter.limit("5/minute")
async def login(
    request: Request, request_data: LoginRequest, db: Session = Depends(get_db)
):
    """Вход в систему"""
    try:
        ip_address, user_agent = get_client_info(request)
        logger.debug(
            "Authentication login requested",
            extra={
                "has_client_ip": ip_address != "unknown",
                "has_user_agent": user_agent != "unknown",
                "has_device_fingerprint": bool(request_data.device_fingerprint),
                "remember_me": bool(request_data.remember_me),
            },
        )

        service = get_authentication_service()

        result = service.login_user(
            db=db,
            username=request_data.username,
            password=request_data.password,
            ip_address=ip_address,
            user_agent=user_agent,
            device_fingerprint=request_data.device_fingerprint,
            remember_me=request_data.remember_me,
        )

        logger.debug(
            "Authentication service completed",
            extra={
                "success": bool(result.get("success")),
                "requires_2fa": bool(result.get("requires_2fa")),
                "must_change_password": bool(result.get("must_change_password")),
            },
        )

        if not result["success"]:
            logger.info("Authentication login rejected")
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED, detail=result["message"]
            )

        return LoginResponse(
            access_token=(result.get("tokens") or {}).get("access_token"),
            refresh_token=(result.get("tokens") or {}).get("refresh_token"),
            token_type=(result.get("tokens") or {}).get("token_type", "bearer"),
            expires_in=(result.get("tokens") or {}).get("expires_in", 0),
            user=result["user"],
            requires_2fa=result["requires_2fa"],
            two_factor_method=result["two_factor_method"],
            pending_2fa_token=result.get("pending_2fa_token"),
            must_change_password=result.get("must_change_password", False),
            requires_2fa_setup=result.get("requires_2fa_setup", False),
            enrollment_token=result.get("enrollment_token"),
        )

    except HTTPException:
        raise
    except Exception as e:
        if isinstance(
            e,
            db_errors.OperationalError
            | db_errors.InterfaceError
            | db_errors.DisconnectionError
            | db_errors.TimeoutError
            | RoleBoundaryError,
        ) or (isinstance(e, db_errors.DBAPIError) and e.connection_invalidated):
            logger.warning("Login storage unavailable error_type=%s", type(e).__name__)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Login temporarily unavailable",
                headers={"Cache-Control": "no-store"},
            ) from None
        raise_authentication_internal_error("login", e)


@router.post("/refresh", response_model=RefreshTokenResponse)
async def refresh_access_token(
    request_data: RefreshTokenRequest, db: Session = Depends(get_db)
):
    """Обновление access токена"""
    try:
        service = get_authentication_service()
        result = service.refresh_access_token(db, request_data.refresh_token)

        if not result["success"]:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED, detail=result["message"]
            )

        return RefreshTokenResponse(
            access_token=result["access_token"],
            refresh_token=result.get("refresh_token") or request_data.refresh_token,
            token_type=result["token_type"],
            expires_in=result["expires_in"],
        )

    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("refresh_access_token", e)


def _extract_access_token_meta(
    auth_header: str | None,
) -> tuple[str | None, object | None]:
    """Decode the Bearer access token from the logout request.

    Returns (jti, expiry) for per-token revocation. The expiry is
    timezone-AWARE (fromtimestamp with tz=UTC): the blacklist service
    compares it against now(UTC), and a naive datetime raised
    "can't compare offset-naive and offset-aware datetimes", silently
    skipping the revocation (Sentry 3E, follow-up to #3122).

    Any decode failure returns (None, None) - best effort by design.
    """
    if not auth_header or not auth_header.lower().startswith("bearer "):
        return None, None
    try:
        import jwt as _jwt

        from app.core.config import settings as _settings

        payload = _jwt.decode(
            auth_header.split(" ", 1)[1],
            _settings.SECRET_KEY,
            algorithms=[_settings.ALGORITHM],
        )
    except Exception:
        return None, None

    jti = payload.get("jti")
    exp = payload.get("exp")
    if not exp:
        return jti, None
    return jti, datetime.fromtimestamp(exp, tz=UTC)


@router.post("/logout", response_model=LogoutResponse)
async def logout(
    request_data: LogoutRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Выход из системы"""
    try:
        service = get_authentication_service()

        authorization = request.headers.get("authorization", "")
        scheme, separator, access_token = authorization.partition(" ")
        if not separator or scheme.lower() != "bearer" or not access_token.strip():
            raise HTTPException(status_code=401, detail="Требуется аутентификация")
        access_token = access_token.strip()

        # Извлекаем jti + expiry из access-токена, чтобы отозвать его индивидуально.
        access_jti, access_exp = _extract_access_token_meta(
            request.headers.get("authorization")
        )

        result = service.logout_user(
            db=db,
            refresh_token=request_data.refresh_token,
            user_id=current_user.id,
            logout_all=request_data.logout_all_devices,
            access_token_jti=access_jti,
            access_token_exp=access_exp,
            access_token=access_token,
        )

        if not result["success"]:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail=result["message"]
            )

        return LogoutResponse(success=True, message=result["message"])

    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("logout", e)


@router.post(
    "/password-reset",
    response_model=AuthSuccessResponse,
    responses={
        503: {
            "model": ServiceUnavailableDetail,
            "description": "Password reset temporarily unavailable",
            "headers": {"Retry-After": {"schema": {"type": "string"}}},
        }
    },
)
@limiter.shared_limit("3/minute", scope="password_reset_initiate")
async def request_password_reset(
    request_data: PasswordResetRequest, request: Request, db: Session = Depends(get_db)
):
    """Запрос сброса пароля"""
    try:
        # Snapshot identity before queueing, but never wait for delivery.
        binding = await run_in_threadpool(
            get_password_reset_service().snapshot_email_binding, db, request_data.email
        )
        if not schedule_email_reset(request_data.email, binding):
            raise EmailResetUnavailable

        return AuthSuccessResponse(
            success=True,
            message=_EMAIL_RESET_GENERIC_MESSAGE,
            data=None,
        )

    except EmailResetUnavailable as exc:
        raise HTTPException(
            status_code=503,
            detail="Password reset temporarily unavailable",
            headers={"Retry-After": "60"},
        ) from exc
    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("request_password_reset", e)


@router.post("/password-reset/confirm", response_model=AuthSuccessResponse)
async def confirm_password_reset(
    request_data: PasswordResetConfirmRequest, db: Session = Depends(get_db)
):
    """Подтверждение сброса пароля"""
    try:
        result = get_password_reset_service().reset_password_with_token(
            db=db, token=request_data.token, new_password=request_data.new_password
        )
        if not result["success"] and result.get("error_code") == "TOKEN_NOT_FOUND":
            # In-flight legacy credentials are stored raw; the service only
            # accepts the precise format previously issued by this route.
            result = get_authentication_service().reset_password(
                db=db, token=request_data.token, new_password=request_data.new_password
            )

        if not result["success"]:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=result.get("message")
                or result.get("error")
                or "Недействительный или истекший токен",
            )

        return AuthSuccessResponse(success=True, message=result["message"])

    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("confirm_password_reset", e)


@router.post("/password-change", response_model=AuthSuccessResponse)
async def change_password(
    request: Request,
    request_data: PasswordChangeRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Смена пароля"""
    try:
        bearer_context = capture_profile_bearer(request, current_user)
        service = get_authentication_service()
        result = service.change_password(
            db=db,
            user_id=current_user.id,
            current_password=request_data.current_password,
            new_password=request_data.new_password,
            bearer_context=bearer_context,
        )

        if not result["success"]:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail=result["message"]
            )

        return AuthSuccessResponse(success=True, message=result["message"])

    except ProfileBearerInvalid as exc:
        db.rollback()
        raise HTTPException(
            status_code=401, detail="Bearer session unavailable"
        ) from exc
    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("change_password", e)


@router.post(
    "/email-verification",
    response_model=AuthSuccessResponse,
    responses={
        401: {
            "model": ServiceUnavailableDetail,
            "description": "Bearer session unavailable",
        },
        429: {
            "model": ServiceUnavailableDetail,
            "description": "Verification request limit reached",
        },
        502: {
            "model": ServiceUnavailableDetail,
            "description": "Email delivery failed",
        },
        503: {
            "model": ServiceUnavailableDetail,
            "description": "Verification unavailable",
        },
    },
)
@limiter.limit("30/hour")
async def request_email_verification(
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Запрос верификации email"""
    try:
        ip_address, user_agent = get_client_info(request)

        context = capture_profile_bearer(request, current_user)
        if not context.jti or context.expires_at is None:
            raise ProfileBearerInvalid("Bearer session unavailable")
        # Validate configuration before reserving an attempt or sending mail.
        verification_url("check")
        reservation = await run_in_threadpool(
            reserve_verification, db, context, ip_address, user_agent
        )
        html, plain = verification_email(verification_url(reservation.token))
        try:
            sent, _ = await get_email_sms_enhanced_service().send_email_enhanced(
                to_email=reservation.email,
                subject="Подтверждение email",
                html_content=html,
                text_content=plain,
            )
        except Exception as exc:
            logger.error("Email delivery failed error_type=%s", type(exc).__name__)
            raise HTTPException(
                status_code=502, detail="Не удалось отправить письмо подтверждения"
            ) from exc
        if not sent:
            raise HTTPException(
                status_code=502, detail="Не удалось отправить письмо подтверждения"
            )
        await run_in_threadpool(activate_verification, db, context, reservation)

        return AuthSuccessResponse(
            success=True,
            message="Ссылка для верификации email отправлена",
            data={"expires_at": reservation.expires_at.isoformat()},
        )

    except ProfileBearerInvalid as exc:
        db.rollback()
        raise HTTPException(
            status_code=401, detail="Bearer session unavailable"
        ) from exc
    except VerificationRateLimited as exc:
        db.rollback()
        raise HTTPException(
            status_code=429, detail="Слишком много запросов подтверждения"
        ) from exc
    except (VerificationConfigurationError, VerificationExpired) as exc:
        db.rollback()
        raise HTTPException(
            status_code=503, detail="Подтверждение email временно недоступно"
        ) from exc
    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("request_email_verification", e)


@router.post(
    "/email-verification/confirm",
    response_model=AuthSuccessResponse,
    responses={
        400: {
            "model": ServiceUnavailableDetail,
            "description": "Invalid or expired verification token",
        },
        500: {"model": ServiceUnavailableDetail, "description": "Internal error"},
    },
)
async def confirm_email_verification(
    request_data: EmailVerificationConfirmRequest, db: Session = Depends(get_db)
):
    """Подтверждение верификации email"""
    try:
        service = get_authentication_service()
        result = service.verify_email(db=db, token=request_data.token)

        if not result["success"]:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail=result["message"]
            )

        return AuthSuccessResponse(success=True, message=result["message"])

    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("confirm_email_verification", e)


@router.get("/profile", response_model=UserProfileResponse)
async def get_user_profile(
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user)
):
    """Получить профиль пользователя"""
    try:
        service = get_authentication_service()
        profile = service.get_user_profile(db, current_user.id)

        if not profile:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Профиль пользователя не найден",
            )

        return UserProfileResponse(**profile)

    except HTTPException:
        raise
    except Exception as e:
        raise_authentication_internal_error("get_user_profile", e)


@router.put("/profile", response_model=UserProfileResponse)
def update_user_profile(
    request_data: UserProfileUpdateRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Обновить профиль пользователя"""
    api_service = AuthenticationApiService(db)
    try:
        bearer_context = capture_profile_bearer(request, current_user)
        service = get_authentication_service()
        profile = api_service.update_user_profile(
            current_user=current_user,
            update_data=request_data.model_dump(exclude_unset=True),
            profile_loader=lambda user_id: service.get_user_profile(db, user_id),
            bearer_context=bearer_context,
            support_records_loader=lambda user: get_user_management_service().ensure_user_support_records(
                db, user, commit=False
            ),
        )

        return UserProfileResponse(**profile)

    except ProfileBearerInvalid as exc:
        api_service.rollback()
        raise HTTPException(
            status_code=401, detail="Bearer session unavailable"
        ) from exc
    except PatientPhoneScopeConflict as exc:
        api_service.rollback()
        raise HTTPException(status_code=409, detail=exc.detail) from exc
    except AuthenticationApiDomainError as exc:
        api_service.rollback()
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except Exception as e:
        api_service.rollback()
        raise_authentication_internal_error("update_user_profile", e)


@router.get("/sessions", response_model=SessionListResponse)
async def get_paginated_user_sessions(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Получить сессии пользователя"""
    try:
        skip = (page - 1) * per_page
        sessions = user_session.get_by_user_id(db, current_user.id)

        # Пагинация
        total = len(sessions)
        sessions = sessions[skip : skip + per_page]

        # Конвертируем в ответы (поля соответствуют модели UserSession).
        # AUTH-BE-001: aware-normalized comparison — see _as_utc_aware.
        now = datetime.now(UTC)
        session_responses = []
        for session in sessions:
            session_responses.append(
                UserSessionResponse(
                    id=session.id,
                    user_id=session.user_id,
                    created_at=session.created_at,
                    expires_at=session.expires_at,
                    is_active=(
                        not session.revoked and _as_utc_aware(session.expires_at) > now
                    ),
                    revoked=session.revoked,
                    revoked_at=getattr(session, "revoked_at", None),
                    ip_address=session.ip,  # alias
                    user_agent=session.user_agent,
                    refresh_token=None,  # не возвращаем токен в API-ответе
                    current_session=False,
                )
            )

        return SessionListResponse(
            sessions=session_responses,
            total=total,
            page=page,
            per_page=per_page,
            total_pages=(total + per_page - 1) // per_page,
        )

    except Exception as e:
        raise_authentication_internal_error("get_user_sessions", e)


@router.delete(
    "/sessions/{session_id}",
    response_model=dict[str, Any],
    responses={409: {"description": "Отзыв отдельной сессии пока недоступен"}},
)
async def delete_user_session(
    session_id: int,
    request_data: SessionRevokeRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Отозвать сессию"""
    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT, detail=_SESSION_BINDING_UNAVAILABLE
    )


@router.get("/activity", response_model=list[UserActivityResponse])
async def get_user_activity(
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Получить активность пользователя"""
    try:
        activities = user_activity.get_by_user_id(db, current_user.id, limit)

        activity_responses = []
        for activity in activities:
            activity_responses.append(
                UserActivityResponse(
                    id=activity.id,
                    activity_type=activity.activity_type,
                    description=activity.description,
                    created_at=activity.created_at,
                    ip_address=activity.ip_address,
                    metadata=(
                        json.loads(activity.extra_data) if activity.extra_data else None
                    ),
                )
            )

        return activity_responses

    except Exception as e:
        raise_authentication_internal_error("get_user_activity", e)


@router.get("/status", response_model=AuthStatusResponse)
async def get_auth_status(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    access_token: str = Depends(oauth2_scheme),
):
    """Получить статус аутентификации"""
    try:
        service = get_authentication_service()
        profile = service.get_user_profile(db, current_user.id)

        if not profile:
            return AuthStatusResponse(
                authenticated=False,
                user=None,
                session=None,
                two_factor_required=False,
                two_factor_verified=False,
            )

        # AUTH-BE-004: the second-factor state belongs to the presented
        # session, not to the account profile. The profile flag only says
        # whether 2FA is currently required; the signed claim (set at login,
        # post-2FA exchange or verify-setup) says whether this session proved it.
        token_claims = service.verify_token(access_token, "access") or {}
        session_two_factor_verified = token_claims.get("two_factor_verified") is True

        # Получаем текущую сессию (упрощенно)
        sessions = user_session.get_active_sessions(db, current_user.id)
        current_session = sessions[0] if sessions else None

        # AUTH-BE-001: aware-normalized comparison — see _as_utc_aware.
        now = datetime.now(UTC)
        return AuthStatusResponse(
            authenticated=True,
            user=UserProfileResponse(**profile),
            session=(
                UserSessionResponse(
                    id=current_session.id,
                    user_id=current_session.user_id,
                    created_at=current_session.created_at,
                    expires_at=current_session.expires_at,
                    is_active=(
                        not current_session.revoked
                        and _as_utc_aware(current_session.expires_at) > now
                    ),
                    revoked=current_session.revoked,
                    revoked_at=getattr(current_session, "revoked_at", None),
                    ip_address=current_session.ip,
                    user_agent=current_session.user_agent,
                    refresh_token=None,
                    current_session=True,
                )
                if current_session
                else None
            ),
            two_factor_required=profile.get("two_factor_enabled", False),
            two_factor_verified=session_two_factor_verified,
        )

    except Exception as e:
        raise_authentication_internal_error("get_auth_status", e)


@router.get("/health", response_model=dict[str, Any])
async def auth_health_check():
    """Проверка здоровья сервиса аутентификации"""
    return {
        "status": "ok",
        "service": "authentication",
        "features": [
            "jwt_tokens",
            "refresh_tokens",
            "password_reset",
            "email_verification",
            "user_sessions",
            "login_attempts",
            "user_activity",
            "security_events",
        ],
        "token_types": ["access", "refresh"],
        "access_token_expire_minutes": 30,
        "refresh_token_expire_days": 30,
        "password_reset_expire_hours": 1,
        "email_verification_expire_hours": 24,
    }


# ===================== УПРАВЛЕНИЕ СЕССИЯМИ =====================


@router.get(
    "/sessions/current",
    response_model=dict[str, Any],
    responses={409: {"description": "Текущая сессия не может быть определена"}},
)
async def get_current_session(
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Получить текущую сессию пользователя"""
    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT, detail=_SESSION_BINDING_UNAVAILABLE
    )


# AUTH-REAUDIT-28: удалён дублирующий GET /sessions (include_in_schema=False),
# который shadowed канонический GET /sessions выше (paginated). FastAPI
# регистрирует маршруты в порядке объявления, и второй shadowed первый.


@router.post(
    "/sessions/{session_id}/revoke",
    response_model=dict[str, Any],
    responses={409: {"description": "Отзыв отдельной сессии пока недоступен"}},
)
async def revoke_user_session(
    session_id: int,
    reason: str = Query("manual", description="Причина отзыва сессии"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Отозвать сессию"""
    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT, detail=_SESSION_BINDING_UNAVAILABLE
    )


@router.post(
    "/sessions/revoke-all",
    response_model=dict[str, Any],
    responses={409: {"description": "Сохранение текущей сессии пока недоступно"}},
)
async def revoke_all_sessions(
    request: Request,
    except_current: bool = Query(True, description="Исключить текущую сессию"),
    reason: str = Query("logout_all", description="Причина отзыва сессий"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Отозвать все сессии пользователя"""
    try:
        if except_current:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=_SESSION_BINDING_UNAVAILABLE,
            )
        authorization = request.headers.get("authorization", "")
        scheme, separator, access_token = authorization.partition(" ")
        if not separator or scheme.lower() != "bearer" or not access_token.strip():
            raise HTTPException(status_code=401, detail="Требуется аутентификация")
        result = get_authentication_service().logout_user(
            db=db,
            user_id=current_user.id,
            logout_all=True,
            access_token=access_token.strip(),
        )
        if not result["success"]:
            raise HTTPException(status_code=401, detail="Требуется аутентификация")

        return {
            "success": True,
            "message": "Выполнен выход со всех устройств",
            "revoked_count": None,
            "reason": reason,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(
            "Authentication endpoint failed action=%s error_type=%s",
            "revoke all sessions",
            type(e).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Ошибка отзыва всех сессий",
        )


@router.post("/sessions/cleanup", response_model=dict[str, Any])
async def cleanup_expired_sessions(
    current_user: User = Depends(get_current_user), db: Session = Depends(get_db)
):
    """Очистить истекшие сессии (только для администраторов)"""
    try:
        # Проверяем права администратора
        if current_user.role not in ["Admin", "SuperAdmin"]:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Недостаточно прав для выполнения операции",
            )

        auth_service = get_authentication_service()
        cleaned_count = auth_service.cleanup_expired_sessions(db)

        return {
            "success": True,
            "message": f"Очищено {cleaned_count} истекших сессий",
            "cleaned_count": cleaned_count,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(
            "Authentication endpoint failed action=%s error_type=%s",
            "cleanup expired sessions",
            type(e).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Ошибка очистки истекших сессий",
        )


@router.get("/sessions/{session_id}", response_model=dict[str, Any])
async def get_session_info(
    session_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Получить информацию о сессии"""
    try:
        auth_service = get_authentication_service()
        AuthenticationApiService(db).ensure_session_access(
            session_id=session_id,
            current_user_id=current_user.id,
            allow_admin_access=current_user.role in ["Admin", "SuperAdmin"],
        )

        session_info = auth_service.get_session_info(db, session_id)

        if not session_info:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Информация о сессии не найдена",
            )

        return {
            "success": True,
            "message": "Информация о сессии получена",
            "session": session_info,
        }

    except AuthenticationApiDomainError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except HTTPException:
        raise
    except Exception as e:
        logger.error(
            "Authentication endpoint failed action=%s error_type=%s",
            "get session info",
            type(e).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Ошибка получения информации о сессии",
        )

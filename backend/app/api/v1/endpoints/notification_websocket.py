from __future__ import annotations

import asyncio
import json
import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status

from app.api.v1.endpoints.websocket_auth import (
    authenticate_websocket_token,
    resolve_websocket_token_user,
)
from app.api.v1.endpoints.ws_token import extract_ws_token
from app.db.session import SessionLocal
from app.services.notification_platform_service import get_notification_platform_service
from app.services.notification_websocket import get_notification_ws_manager

logger = logging.getLogger(__name__)

router = APIRouter()

# NOTIFYLIVEAUTH-BE-001 (audit round 40, P1 conditional): a personal
# notification socket was authorized exactly once at handshake, so a
# principal revoked/expired/disabled AFTER acceptance kept receiving
# user-scoped broadcasts until physical disconnect. The receive loop below
# therefore re-runs the canonical WebSocket resolver every
# NOTIFICATION_WS_AUTH_RECHECK_SECONDS. The re-check reuses the handshake's
# Session, not its transaction or connection. A rejected re-check closes the
# socket with WS 1008 when any revocation source fires — mirroring the
# queue-plane session-lifetime contract (QUEUEWSSESSION-BE-001).
NOTIFICATION_WS_AUTH_RECHECK_SECONDS = 15


@router.websocket("/ws/notifications/connect")
async def websocket_notifications(
    websocket: WebSocket,
):
    """Realtime notification channel with server-owned inbox sync.

    PR-4: token is now extracted via ``extract_ws_token`` — preferred
    sources are Sec-WebSocket-Protocol subprotocol ``bearer.<jwt>`` and
    Authorization header. Query param ``?token=`` still works but emits
    a deprecation warning (it leaks in proxy logs / Referer).
    """
    db = SessionLocal()
    manager = get_notification_ws_manager()
    authenticated_user = None
    registered_user_id = None

    def release_reads() -> None:
        # The platform owns its write commits. Detach populated rows before
        # rolling back any read transaction so later access to the verified
        # principal cannot implicitly start another checkout while idle.
        db.expunge_all()
        db.rollback()

    async def send_response(payload: dict) -> None:
        release_reads()
        await websocket.send_json(payload)

    try:
        token = extract_ws_token(websocket)
        authenticated_user = await authenticate_websocket_token(token, db)
        if not authenticated_user:
            release_reads()
            await websocket.close(
                code=status.WS_1008_POLICY_VIOLATION, reason="Invalid token"
            )
            return

        platform_service = get_notification_platform_service(db)
        platform_service.before_socket_send = release_reads
        # Materialize the profile used by resolve_panel_role_for_user before
        # detaching this principal. It is also refreshed on every recheck.
        panel_role = platform_service.resolve_panel_role_for_user(authenticated_user)
        release_reads()

        # Set before connecting so a partially registered socket is also
        # cleaned up if manager.connect() raises after its registration step.
        registered_user_id = authenticated_user.id
        await manager.connect(websocket, registered_user_id)

        unread_counts = platform_service.get_unread_counts(current_user=authenticated_user)

        await send_response(
            {
                "type": "connection_established",
                "message": f"Connected as {authenticated_user.username}",
                "user_id": authenticated_user.id,
                "role": panel_role,
                "unread_count": unread_counts["total"],
                "cursor": None,
            }
        )

        loop = asyncio.get_running_loop()
        last_auth_check = [loop.time()]

        def refresh_notification_auth() -> bool:
            """NOTIFYLIVEAUTH-BE-001: re-run the canonical resolver on the
            handshake session — JWT exp, per-JTI revocation, the
            ``all_user_tokens`` sentinel and ``User.is_active`` all fire
            here; an updated principal row replaces the stale one so
            role-scoped handlers see current state."""
            nonlocal authenticated_user
            try:
                current_user = resolve_websocket_token_user(token, db)
                if current_user is None:
                    return False
                platform_service.resolve_panel_role_for_user(current_user)
                authenticated_user = current_user
                last_auth_check[0] = loop.time()
                return True
            finally:
                release_reads()

        while True:
            elapsed = loop.time() - last_auth_check[0]
            try:
                data = await asyncio.wait_for(
                    websocket.receive_text(),
                    timeout=max(
                        0.01, NOTIFICATION_WS_AUTH_RECHECK_SECONDS - elapsed
                    ),
                )
            except TimeoutError:
                data = None

            if (
                loop.time() - last_auth_check[0]
                >= NOTIFICATION_WS_AUTH_RECHECK_SECONDS
            ):
                if not refresh_notification_auth():
                    logger.info(
                        "[NotificationWS] live authorization revoked; closing socket",
                        extra={"user_id": registered_user_id},
                    )
                    await websocket.close(
                        code=status.WS_1008_POLICY_VIOLATION,
                        reason="Notification authorization expired or revoked",
                    )
                    break

            if data is None:
                continue
            try:
                payload = json.loads(data)
            except json.JSONDecodeError:
                logger.warning(
                    "[NotificationWS] ignored non-JSON client message",
                    extra={"user_id": authenticated_user.id},
                )
                continue

            message_type = str(payload.get("type") or "").lower()
            delivery_id = payload.get("delivery_id")

            if message_type == "notification_seen" and delivery_id:
                try:
                    delivery = await platform_service.mark_seen(
                        current_user=authenticated_user, delivery_id=delivery_id
                    )
                    unread_counts = platform_service.get_unread_counts(
                        current_user=authenticated_user
                    )
                    await send_response(
                        {
                            "type": "notification_seen_ack",
                            "delivery_id": delivery.delivery_id,
                            "delivery_status": delivery.delivery_status,
                            "unread_count": unread_counts["total"],
                        }
                    )
                except PermissionError:
                    await send_response(
                        {
                            "type": "notification_error",
                            "delivery_id": delivery_id,
                            "message": "Уведомление не найдено",
                        }
                    )
                continue

            if message_type == "notification_read" and delivery_id:
                try:
                    delivery = await platform_service.mark_read(
                        current_user=authenticated_user, delivery_id=delivery_id
                    )
                    unread_counts = platform_service.get_unread_counts(
                        current_user=authenticated_user
                    )
                    await send_response(
                        {
                            "type": "notification_read_ack",
                            "delivery_id": delivery.delivery_id,
                            "delivery_status": delivery.delivery_status,
                            "unread_count": unread_counts["total"],
                        }
                    )
                except PermissionError:
                    await send_response(
                        {
                            "type": "notification_error",
                            "delivery_id": delivery_id,
                            "message": "Уведомление не найдено",
                        }
                    )
                continue

            if message_type == "notification_archive" and delivery_id:
                try:
                    delivery = await platform_service.archive(
                        current_user=authenticated_user, delivery_id=delivery_id
                    )
                    unread_counts = platform_service.get_unread_counts(
                        current_user=authenticated_user
                    )
                    await send_response(
                        {
                            "type": "notification_archive_ack",
                            "delivery_id": delivery.delivery_id,
                            "delivery_status": delivery.delivery_status,
                            "unread_count": unread_counts["total"],
                        }
                    )
                except PermissionError:
                    await send_response(
                        {
                            "type": "notification_error",
                            "delivery_id": delivery_id,
                            "message": "Уведомление не найдено",
                        }
                    )
                continue

            if message_type == "notification_mark_all_read":
                count = await platform_service.mark_all_read(
                    current_user=authenticated_user,
                    role=payload.get("role"),
                    department_key=payload.get("department_key"),
                )
                unread_counts = platform_service.get_unread_counts(
                    current_user=authenticated_user
                )
                await send_response(
                    {
                        "type": "notification_mark_all_read_ack",
                        "count": count,
                        "unread_count": unread_counts["total"],
                    }
                )
                continue

            if message_type == "notification_sync":
                cursor_value = payload.get("cursor")
                try:
                    cursor_value = int(cursor_value) if cursor_value is not None else None
                except (TypeError, ValueError):
                    cursor_value = None

                # Match the canonical REST inbox/sync page size (1..200).
                # Never let untrusted WebSocket frames request unbounded
                # joined queries, and keep the connection usable on errors.
                raw_limit = payload.get("limit", 50)
                if raw_limit is None:
                    raw_limit = 50
                try:
                    if isinstance(raw_limit, bool) or not isinstance(
                        raw_limit, (int, str)
                    ):
                        raise ValueError("invalid limit type")
                    sync_limit = int(raw_limit)
                    if not 1 <= sync_limit <= 200:
                        raise ValueError("limit outside allowed range")
                except (ValueError, TypeError, OverflowError):
                    await send_response(
                        {
                            "type": "notification_error",
                            "field": "limit",
                            "message": "Параметр limit должен быть целым числом от 1 до 200",
                        }
                    )
                    continue

                sync_payload = platform_service.get_inbox(
                    current_user=authenticated_user,
                    role=payload.get("role"),
                    status=payload.get("status", "all"),
                    event_type=payload.get("event_type"),
                    severity=payload.get("severity"),
                    department_key=payload.get("department_key"),
                    search=payload.get("search"),
                    cursor=cursor_value,
                    limit=sync_limit,
                )
                await send_response(
                    {
                        "type": "notification_sync_response",
                        **sync_payload,
                    }
                )
                continue

    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.error("WebSocket notification error: %s", exc)
        try:
            release_reads()
            await websocket.close(code=status.WS_1011_INTERNAL_ERROR)
        except Exception:
            pass
    finally:
        # Normal disconnects, unexpected exceptions and cancellation must all
        # release the manager's socket/home-loop and Redis subscription state.
        # Close the DB even if the manager's disconnect path raises.
        try:
            if registered_user_id is not None:
                manager.disconnect(websocket, registered_user_id)
        finally:
            db.close()

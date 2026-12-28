"""
WebSocket сервис для табло очереди
Основа: passport.md стр. 2571-3324, detail.md стр. 1567-1789
"""

import asyncio
import json
import logging
import os
import time
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

from fastapi import WebSocket, WebSocketDisconnect

from app.api.v1.endpoints.ws_token import accept_echoing_subprotocol
from app.db.session import SessionLocal
from app.models.display_config import DisplayBoard
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.schemas.misc_endpoints import DisplayTestAck, DisplayTestResponse
from app.services.display_board_state import (
    DEFAULT_CALL_DURATION,
    MAX_CALL_DURATION,
    DisplayCallReference,
    DisplayCallStore,
    display_destination,
    utc_timestamp,
)
from app.services.display_rooms import allowed, load_rooms, scoped_message
from app.services.ws_redis_pubsub import RedisPubSubBridge

logger = logging.getLogger(__name__)

# DISPLAYPRIVACY-BE-001 residual (group-87 reconciliation): the cross-worker
# nameformat_invalidate control message is best-effort — a worker that misses
# it must not keep a stale 'full' formatter forever. Cache entries therefore
# carry their caching moment and revalidate against the registry at most
# NAME_FORMAT_CACHE_TTL_SECONDS later (bounded revalidation with a safe
# transition policy, per the audit's required remediation). Explicit
# invalidation still clears entries immediately; resolver failures are never
# cached and resolve fail-closed to 'none' (DISPLAYPRIVACY-BE-002).
NAME_FORMAT_CACHE_TTL_SECONDS = 30.0
DISPLAY_SOCKET_SEND_TIMEOUT_SECONDS = 1.0
DISPLAY_CALL_TARGET_TIMEOUT_SECONDS = 2.0
DISPLAY_CONTROL_ROLLBACK_TIMEOUT_SECONDS = 0.25
DISPLAY_TEST_TIMEOUT_SECONDS = 5


class DisplayWebSocketManager:
    """Менеджер WebSocket соединений для табло"""

    def __init__(
        self,
        pubsub: RedisPubSubBridge | None = None,
        *,
        call_store: DisplayCallStore | None = None,
    ):
        # Активные соединения по board_id
        self.connections: dict[str, set[WebSocket]] = {}
        # Последнее состояние каждого табло
        self.board_states: dict[str, dict[str, Any]] = {}
        self._pubsub = pubsub or RedisPubSubBridge(
            channel_prefix="display_ws",
            redis_url=(os.getenv("WS_REDIS_URL") or os.getenv("REDIS_URL")),
        )
        self._call_store = call_store or DisplayCallStore(
            getattr(self._pubsub, "redis_url", None)
        )
        self._device_ids: dict[WebSocket, int] = {}
        self._sent_display_tests: dict[WebSocket, dict[str, datetime]] = {}
        self._test_waiters: dict[
            str, tuple[str, int, asyncio.Future[DisplayTestResponse]]
        ] = {}
        # RQ-24.a.1: формат имени пациента борда (DisplayBoard.
        # show_patient_names: full/initials/none), кэш на board_id —
        # без чтения конфига на каждое сообщение.
        # DISPLAYPRIVACY-BE-001 (audit PR #3961): кэш ИНВАЛИДИРУЕТСЯ при
        # успешном админ-обновлении show_patient_names (локально +
        # control-сообщение другим воркерам) — раньше устаревший 'full'
        # раскрывал имена до рестарта.
        # DISPLAYPRIVACY-BE-001 residual (group-87 reconciliation): запись
        # кэша теперь несёт момент кэширования и перечитывается из реестра
        # не позднее NAME_FORMAT_CACHE_TTL_SECONDS — потерянное
        # control-сообщение больше не держит устаревший 'full' вечно
        # (bounded revalidation); сбои резолва не кэшируются и дают
        # fail-closed 'none' (DISPLAYPRIVACY-BE-002).
        self._name_format_cache: dict[str, tuple[str, float]] = {}
        # Redis pubsub-обработчики по board_id (connect/disconnect):
        # восстановлено — черновик PR #3214 заменил эту строку кэшем
        # вместо добавления, что ломало connect() (CI RED HEAD).
        self._redis_handlers: dict[str, Any] = {}

    async def connect(
        self,
        websocket: WebSocket,
        board_id: str,
        user=None,
        *,
        device_id: int | None = None,
    ) -> None:
        """Подключение нового WebSocket с опциональной аутентификацией"""
        try:
            await accept_echoing_subprotocol(websocket)

            if board_id not in self.connections:
                self.connections[board_id] = set()

            self.connections[board_id].add(websocket)
            if device_id is not None:
                self._device_ids[websocket] = device_id

            # Сохраняем информацию о пользователе для этого соединения
            if user:
                if not hasattr(websocket, "_user_info"):
                    websocket._user_info = {}
                websocket._user_info["user"] = user
                websocket._user_info["authenticated"] = True
                logger.info("Authenticated display WebSocket connected")
            elif device_id is not None:
                logger.info("Display device connected")
            else:
                logger.info("Anonymous display WebSocket connected")

            await self._ensure_redis_subscription(board_id)
            # DISPLAYPRIVACY-BE-001 (audit PR #3961): подписка control-канала
            # инвалидации кэша формата имён — до первого резолва политики
            # (кэш-запись без подписки пропустила бы control-сообщение).
            await self._ensure_nameformat_ctl_subscription()

            # Отправляем текущее состояние табло
            await self._send_current_state(websocket, board_id)

        except Exception as e:
            logger.error(f"Ошибка подключения WebSocket: {e}")

    async def disconnect(self, websocket: WebSocket, board_id: str) -> None:
        """Отключение WebSocket"""
        try:
            self._device_ids.pop(websocket, None)
            self._sent_display_tests.pop(websocket, None)
            if board_id in self.connections:
                self.connections[board_id].discard(websocket)

                if len(self.connections[board_id]) == 0:
                    del self.connections[board_id]
                    await self._remove_redis_subscription(board_id)

            logger.info("Display WebSocket disconnected")

        except Exception as e:
            logger.error(f"Ошибка отключения WebSocket: {e}")

    async def broadcast_to_board(self, board_id: str, message: dict[str, Any]) -> str:
        """Отправка сообщения всем подключенным к табло.

        DISPLAYDELIVERY-BE-001 (audit PR #3961): возвращает статус доставки
        по табло вместо молчаливого проглатывания сбоя. Возможные значения:

        - ``"delivered_local"`` — на этом воркере живой сокет получил
          сообщение и Redis publish для других воркеров прошёл;
        - ``"published_only"`` — на этом воркере нет сокетов; сообщение
          опубликовано для других воркеров (их доставка отсюда не
          подтверждается — ACK-семантики нет);
        - ``"failed"`` — локальная отправка или publish возбудили ошибку.

        Никогда не бросает исключение наружу.
        """
        # DISPLAYPRIVACY-BE-001 (audit PR #3961): гарантируем подписку
        # control-канала до доставки (единственная choke-point всех
        # broadcast-путей — кэш-записи без подписки не должны терять
        # control-сообщения инвалидации).
        await self._ensure_nameformat_ctl_subscription()
        had_local_targets = bool(self.connections.get(board_id))
        try:
            sent = await self._broadcast_to_board_local(board_id, message)
            if not isinstance(sent, int):
                sent = int(sent or 0)
        except Exception as e:
            logger.warning("Display local broadcast failed: %s", type(e).__name__)
            return "failed"
        try:
            published = await self._pubsub.publish(
                self._board_channel(board_id), message
            )
        except Exception as e:
            logger.warning("Display relay publish failed: %s", type(e).__name__)
            return "failed"
        if sent > 0:
            return "delivered_local"
        if had_local_targets and not published:
            return "failed"
        return "published_only"

    def _board_channel(self, board_id: str) -> str:
        return f"board:{board_id}"

    async def _ensure_redis_subscription(self, board_id: str) -> None:
        if board_id in self._redis_handlers:
            return

        async def _handler(payload: dict[str, Any], _board_id: str = board_id) -> None:
            await self._broadcast_to_board_local(_board_id, payload)

        # DISPLAYRELAY-BE-003 (audit PR #3961): подписка выполняется ПЕРЕД
        # кэшированием обработчика. Мост возвращает честный статус подписки;
        # сбой НЕ кэшируется — следующее подключение к тому же табло
        # повторит попытку (раньше мёртвый кэш жил вечно для живых сокетов).
        subscribed = False
        try:
            subscribed = bool(
                await self._pubsub.subscribe(self._board_channel(board_id), _handler)
            )
        except Exception as e:
            logger.error("Display Redis subscription failed: %s", type(e).__name__)
        if subscribed:
            self._redis_handlers[board_id] = _handler
        else:
            logger.warning(
                "Display Redis subscription failed; retry on next connection"
            )

    async def _remove_redis_subscription(self, board_id: str) -> None:
        handler = self._redis_handlers.pop(board_id, None)
        if handler is None:
            return
        await self._pubsub.unsubscribe(self._board_channel(board_id), handler)

    @staticmethod
    def _device_rooms(ids: set[int]) -> dict[int, list[str] | None]:
        with SessionLocal() as db:
            return load_rooms(db, ids)

    async def _broadcast_to_board_local(
        self, board_id: str, message: dict[str, Any]
    ) -> int:
        """Локальная доставка сокетам табло; возвращает число успешных
        отправок (0 — нет живых сокетов на этом воркере)."""
        if board_id not in self.connections:
            return 0

        sockets = self.connections[board_id].copy()
        # Internal relay flag only. Never replay an older call to the whole hall.
        rooms_only = message.get("_rooms_only") is True
        outgoing = message
        if rooms_only:
            outgoing = dict(message)
            del outgoing["_rooms_only"]
        is_test = message.get("type") == "display_test"
        if is_test:
            # Only the authenticated device identity is considered, including
            # on workers receiving the event through Redis.
            sockets = {
                ws for ws in sockets if self._device_ids.get(ws) == message["device_id"]
            }
            test_data = message["data"]
            expires_at = datetime.fromisoformat(test_data["expires_at"])
            now = datetime.now(UTC)
            if expires_at <= now:
                return 0
            outgoing = {"type": "display_test", "data": test_data}
        elif not rooms_only:
            self.board_states[board_id] = {
                **self.board_states.get(board_id, {}),
                **message,
                "last_update": datetime.now(UTC).isoformat(),
            }

        # Resolve the assignment at delivery, including Redis relay deliveries.
        # Snapshot the device map before awaiting so a disconnect cannot widen scope.
        targets = {ws: self._device_ids[ws] for ws in sockets if ws in self._device_ids}
        scopes = {}
        if targets and not is_test:
            scopes = await asyncio.to_thread(self._device_rooms, set(targets.values()))
        payload = json.dumps(outgoing, ensure_ascii=False)

        async def send_one(websocket: WebSocket) -> bool:
            if rooms_only and (websocket not in targets or scopes[targets[websocket]] is None):
                return False
            wire = payload
            if websocket in targets and not is_test:
                filtered = scoped_message(outgoing, scopes[targets[websocket]])
                if filtered is None:
                    return False
                if filtered is not outgoing:
                    wire = json.dumps(filtered, ensure_ascii=False)
            if is_test:
                pending = self._sent_display_tests.get(websocket, {})
                self._sent_display_tests[websocket] = {
                    **{
                        key: deadline
                        for key, deadline in pending.items()
                        if deadline > now
                    },
                    test_data["test_id"]: expires_at,
                }
            try:
                async with asyncio.timeout(DISPLAY_SOCKET_SEND_TIMEOUT_SECONDS):
                    await websocket.send_text(wire)
                return True
            except TimeoutError:
                # Do not retry an ambiguous send. A later event may use
                # the same socket if it recovered without disconnecting.
                return False
            except WebSocketDisconnect:
                pass
            except Exception as exc:
                logger.warning("Display socket send failed: %s", type(exc).__name__)
            self._device_ids.pop(websocket, None)
            self._sent_display_tests.pop(websocket, None)
            room = self.connections.get(board_id)
            if room is not None:
                room.discard(websocket)
            return False

        return sum(await asyncio.gather(*(send_one(ws) for ws in sockets)))

    def _complete_display_test(
        self, board_id: str, device_id: int, ack: DisplayTestAck
    ) -> bool:
        pending = self._test_waiters.get(str(ack.test_id))
        if pending is None:
            return False
        expected_board, expected_device, result = pending
        if (board_id, device_id) != (expected_board, expected_device) or result.done():
            return False
        result.set_result(
            DisplayTestResponse(
                test_id=ack.test_id, status=ack.status, audio_status=ack.audio_status
            )
        )
        return True

    async def acknowledge_display_test(
        self, websocket: WebSocket, board_id: str, device_id: int, ack: DisplayTestAck
    ) -> None:
        if self._device_ids.get(websocket) != device_id:
            return
        pending = self._sent_display_tests.get(websocket, {})
        deadline = pending.pop(str(ack.test_id), None)
        if deadline is None or deadline <= datetime.now(UTC):
            return
        if self._complete_display_test(board_id, device_id, ack):
            return
        try:
            await self._pubsub.publish(
                f"test_ack:{ack.test_id}",
                {
                    "board_id": board_id,
                    "device_id": device_id,
                    "ack": ack.model_dump(mode="json"),
                },
            )
        except Exception as exc:
            logger.warning(
                "Display test acknowledgment relay failed: %s", type(exc).__name__
            )

    async def test_device(
        self,
        board_id: str,
        device_id: int,
        test_type: str,
        *,
        cabinet: str = "101",
        audio_profile: dict[str, bool | str | int] | None = None,
    ) -> DisplayTestResponse:
        test_id = uuid4()
        expires_at = datetime.now(UTC) + timedelta(seconds=DISPLAY_TEST_TIMEOUT_SECONDS)
        confirmation = asyncio.get_running_loop().create_future()
        self._test_waiters[str(test_id)] = (board_id, device_id, confirmation)
        channel = f"test_ack:{test_id}"
        relay_enabled = self._pubsub.enabled
        subscribed = False

        async def receive_ack(payload: dict[str, Any]) -> None:
            self._complete_display_test(
                payload["board_id"],
                payload["device_id"],
                DisplayTestAck.model_validate(payload["ack"]),
            )

        try:
            async with asyncio.timeout(DISPLAY_TEST_TIMEOUT_SECONDS):
                if relay_enabled:
                    subscribed = await self._pubsub.subscribe(channel, receive_ack)
                message = {
                    "type": "display_test",
                    "device_id": device_id,
                    "data": {
                        "test_id": str(test_id),
                        "test_type": test_type,
                        "expires_at": utc_timestamp(expires_at),
                        **({"audio_profile": audio_profile} if audio_profile is not None else {}),
                        **(
                            {"queue_number": "T007", "cabinet": cabinet}
                            if test_type == "call"
                            else {}
                        ),
                    },
                }
                sent = await self._broadcast_to_board_local(board_id, message)
                if not sent:
                    if not relay_enabled:
                        return DisplayTestResponse(
                            test_id=test_id, status="unconfirmed"
                        )
                    if not subscribed or not await self._pubsub.publish(
                        self._board_channel(board_id), message
                    ):
                        return DisplayTestResponse(
                            test_id=test_id, status="dispatch_failed"
                        )
                return await confirmation
        except TimeoutError:
            return DisplayTestResponse(test_id=test_id, status="unconfirmed")
        except Exception as exc:
            logger.warning("Display test dispatch failed: %s", type(exc).__name__)
            return DisplayTestResponse(test_id=test_id, status="dispatch_failed")
        finally:
            self._test_waiters.pop(str(test_id), None)
            if subscribed:
                with suppress(Exception):
                    await self._pubsub.unsubscribe(channel, receive_ack)

    def build_patient_call_message(
        self,
        queue_entry: OnlineQueueEntry,
        doctor_name: str,
        cabinet: str = None,
        board_ids: list[str] | None = None,
        *,
        preserve_cabinet: bool = False,
    ) -> dict:
        """Собрать payload вызова пациента (синхронно, может обращаться к
        lazy-отношениям queue_entry — вызывать при открытой сессии).

        Codex P2 (round-14): сборка payload отделена от отправки, чтобы
        GraphQL-мутация могла собрать сообщение в worker-треде (сессия
        открыта там), а на event loop осталась только network-отправка.
        """
        queue = queue_entry.queue
        if queue is not None:
            _, queue_cabinet, specialty = display_destination(queue)
            if not preserve_cabinet:
                cabinet = queue_cabinet
        else:
            specialty = "Специалист"
        issued_at = datetime.now(UTC)
        if board_ids is None:
            board_ids = self._resolve_untargeted_board_ids()
        name_format = self._resolve_name_format(board_ids)
        return {
            "type": "patient_call",
            "data": {
                **self._call_details(
                    queue_entry, name_format, doctor_name, cabinet, specialty
                ),
                "event_id": str(uuid4()),
                "issued_at": utc_timestamp(issued_at),
                "called_at": utc_timestamp(queue_entry.called_at or issued_at),
            },
            "display_duration": DEFAULT_CALL_DURATION,
            "sound_enabled": True,
            "voice_text": f"Пациент номер {queue_entry.number}, пройдите в {cabinet or 'кабинет врача'}",
            "_preserve_cabinet": preserve_cabinet,
        }

    def _call_details(
        self,
        entry: OnlineQueueEntry,
        name_format: str,
        owner: str,
        cabinet: str | None,
        specialty: str,
    ) -> dict[str, Any]:
        return {
            "id": entry.id,
            "queue_entry_id": entry.id,
            "queue_id": entry.queue_id,
            "queue_number": entry.number,
            "patient_name": self._format_patient_name(entry.patient_name, name_format),
            "doctor_name": owner,
            "cabinet": cabinet,
            "specialty": specialty,
            "urgency": "normal",
        }

    @staticmethod
    def _call_durations(board_ids: list[str]) -> dict[str, int]:
        try:
            with SessionLocal() as db:
                settings = (
                    db.query(DisplayBoard.name, DisplayBoard.call_display_duration)
                    .filter(DisplayBoard.name.in_(board_ids))
                    .all()
                )
                return {
                    name: duration
                    for name, duration in settings
                    if isinstance(duration, int) and 5 <= duration <= MAX_CALL_DURATION
                }
        except Exception as exc:
            logger.warning("Display duration lookup failed: %s", type(exc).__name__)
            return {}

    def _resolve_untargeted_board_ids(self) -> list[str]:
        """DISPLAYRELAY-BE-001 (audit PR #3961): ``board_ids=None`` означает
        «все активные табло системы», а не «локальные сокеты ЭТОГО воркера».
        Целевой набор резолвится из реестра DisplayBoard (строки БД —
        достижимы с других воркеров через per-board Redis publish) и
        объединяется с локально подключёнными комнатами (dedup). При сбое
        реестра — честный деградационный фолбэк только на локальные комнаты
        (best effort, без крэша).

        Follow-up #4035 (P2-остаток ревью): «активные» — именно
        ``DisplayBoard.active``. Выведенная из эксплуатации (``active=False``)
        табло не входит в нетаргетированный набор ни из реестра, ни из
        локально подключённых комнат, и её политика формата имён не влияет
        на strictest-format агрегацию. Явные цели (``board_ids=[...]``) этот
        фильтр не трогает — права на явный выбор не обходятся молча.
        """
        local = [n for n in self.connections.keys() if n]
        try:
            db = SessionLocal()
            try:
                rows = (
                    db.query(DisplayBoard.name)
                    .filter(DisplayBoard.active == True)
                    .all()
                )
                names = [r[0] for r in rows]
                active_names = set(names)
            finally:
                db.close()
        except Exception as e:
            logger.error(
                "DISPLAYRELAY-BE-001: реестр табло недоступен "
                f"({e}); нетаргетированная трансляция — только локальные комнаты"
            )
            return local
        merged: list[str] = []
        seen: set[str] = set()
        for name in [*names, *(n for n in local if n in active_names)]:
            if name and name not in seen:
                seen.add(name)
                merged.append(name)
        return merged

    def _queue_update_board_ids(self) -> list[str]:
        # The department stream shares this manager. Keep its local
        # rooms and reach registered TV profiles on other workers.
        return list(
            dict.fromkeys([*self.connections, *self._resolve_untargeted_board_ids()])
        )

    def prepare_patient_call(
        self,
        queue_entry: OnlineQueueEntry,
        doctor_name: str,
        cabinet: str | None = None,
        board_ids: list[str] | None = None,
        *,
        preserve_cabinet: bool = False,
    ) -> tuple[dict, list[str]]:
        """Snapshot the message and the boards whose privacy policy shaped it.

        A missing target list selects the active board registry. An explicit
        empty target list sends to zero boards.
        """
        if board_ids is None:
            board_ids = self._resolve_untargeted_board_ids()
        message = self.build_patient_call_message(
            queue_entry,
            doctor_name,
            cabinet,
            board_ids=board_ids,
            preserve_cabinet=preserve_cabinet,
        )
        return message, board_ids

    async def broadcast_patient_call_data(
        self,
        call_message: dict,
        board_ids: list[str] = None,
    ) -> dict[str, str]:
        """Отправить ПРЕДВАРИТЕЛЬНО СОБРАННЫЙ payload вызова на табло.

        DISPLAYDELIVERY-BE-001 (audit PR #3961): возвращает статусы доставки
        по каждому табло (см. ``broadcast_to_board``); сбои логируются и
        возвращаются, не бросаются наружу.
        """
        statuses: dict[str, str] = {}
        try:
            # DISPLAYTARGET-BE-001: [] означает «явный пустой набор целей»
            # (ничего не отправлять); None — «все активные табло».
            # DISPLAYRELAY-BE-001 (audit PR #3961): «все» резолвится из
            # реестра DisplayBoard ∪ локальные комнаты, не только локальные
            # сокеты этого воркера.
            if board_ids is None:
                board_ids = self._resolve_untargeted_board_ids()

            targets = list(dict.fromkeys(board_ids))
            if not targets:
                return statuses

            data = call_message.get("data") or {}
            recoverable = "issued_at" in data
            durations = self._call_durations(targets) if recoverable else {}
            issued_at = (
                datetime.fromisoformat(data["issued_at"]) if recoverable else None
            )

            async def deliver(board_id: str) -> str | None:
                try:
                    async with asyncio.timeout(DISPLAY_CALL_TARGET_TIMEOUT_SECONDS):
                        outgoing = call_message
                        if issued_at is not None:
                            duration = durations.get(board_id, DEFAULT_CALL_DURATION)
                            expires_at = utc_timestamp(
                                issued_at + timedelta(seconds=duration)
                            )
                            ref = DisplayCallReference(
                                event_id=data["event_id"],
                                issued_at=data["issued_at"],
                                expires_at=expires_at,
                                queue_id=data["queue_id"],
                                queue_entry_id=data["queue_entry_id"],
                                called_at=data["called_at"],
                                preserve_cabinet=call_message.get("_preserve_cabinet")
                                is True,
                                cabinet=data.get("cabinet"),
                            )
                            hall = True
                            try:
                                hall, room = await self._call_store.remember(board_id, ref)
                                if not hall and not room:
                                    return None
                            except Exception as exc:
                                # A definite state-store failure does not undo the clinical commit.
                                logger.warning(
                                    "Display call state write failed: %s",
                                    type(exc).__name__,
                                )
                            outgoing = {
                                **{
                                    key: value
                                    for key, value in call_message.items()
                                    if key != "_preserve_cabinet"
                                },
                                "data": {**data, "expires_at": expires_at},
                                "display_duration": duration,
                            }
                            if not hall:
                                outgoing["_rooms_only"] = True
                        return await self.broadcast_to_board(board_id, outgoing)
                except Exception as exc:
                    # No retry: delivery may already have reached a socket.
                    logger.warning(
                        "Display call target unconfirmed: %s", type(exc).__name__
                    )
                    return "failed"

            outcomes = await asyncio.gather(
                *(deliver(board_id) for board_id in targets)
            )
            statuses = {
                board_id: outcome
                for board_id, outcome in zip(targets, outcomes, strict=True)
                if outcome is not None
            }

        except Exception as e:
            logger.warning("Display call broadcast failed: %s", type(e).__name__)
        return statuses

    async def broadcast_patient_call(
        self,
        queue_entry: OnlineQueueEntry,
        doctor_name: str,
        cabinet: str = None,
        board_ids: list[str] = None,
        *,
        preserve_cabinet: bool = False,
    ) -> dict[str, str]:
        """Трансляция вызова пациента на табло.

        DISPLAYDELIVERY-BE-001 (audit PR #3961): возвращает статусы доставки
        по каждому табло (см. ``broadcast_to_board``); сбои логируются и
        возвращаются, не бросаются наружу.
        """
        statuses: dict[str, str] = {}
        try:
            call_message, board_ids = self.prepare_patient_call(
                queue_entry,
                doctor_name,
                cabinet,
                board_ids=board_ids,
                preserve_cabinet=preserve_cabinet,
            )
            statuses = await self.broadcast_patient_call_data(
                call_message, board_ids=board_ids
            )

            logger.info(
                f"Вызов пациента #{queue_entry.number} отправлен на {len(board_ids)} табло"
            )

        except Exception as e:
            logger.error(f"Ошибка трансляции вызова пациента: {e}")
        return statuses

    async def invalidate_display_queues(self) -> None:
        """Refresh all active TV profiles, including those on other workers."""
        try:
            await asyncio.gather(
                *(
                    self.broadcast_to_board(board_id, {"type": "queue_update", "data": {}})
                    for board_id in self._resolve_untargeted_board_ids()
                )
            )
        except Exception as exc:
            logger.warning("Display queue invalidation failed: %s", type(exc).__name__)

    async def broadcast_daily_queue_state(
        self,
        daily_queue: DailyQueue,
        board_ids: list[str] = None,
        event_type: str | None = None,
    ) -> None:
        """Трансляция обновления очереди"""
        db = None
        try:
            if board_ids is None:
                board_ids = self._queue_update_board_ids()
            db = SessionLocal()

            # Получаем текущую очередь
            queue_entries = (
                db.query(OnlineQueueEntry)
                .filter(OnlineQueueEntry.queue_id == daily_queue.id)
                .order_by(OnlineQueueEntry.number)
                .all()
            )

            # Формируем данные очереди
            # RQ-24.a.1: формат имён по show_patient_names целевых табло
            name_format = self._resolve_name_format(board_ids)
            queue_data = []
            for entry in queue_entries:
                try:
                    queue_data.append(
                        {
                            # QR-FE-008: queue-scoped identity — каждая строка
                            # несёт владельца (daily_queue.id) и собственный id,
                            # чтобы табло могло влить этот per-queue сабсет в
                            # мультиочередной борд, не затирая строки других
                            # очередей (зеркало initial_state).
                            "id": entry.id,
                            "queue_id": daily_queue.id,
                            "number": entry.number,
                            "patient_name": self._format_patient_name(
                                entry.patient_name, name_format
                            ),
                            "status": entry.status,
                            "source": entry.source,
                            # DISPLAYSESSION-BE-001 (audit PR #3961):
                            # created_at nullable — легаси-строки без даты
                            # сериализуются в null, как в initial_state,
                            # вместо убийства всего обновления табло.
                            "created_at": (
                                entry.created_at.isoformat()
                                if entry.created_at
                                else None
                            ),
                            "called_at": (
                                entry.called_at.isoformat() if entry.called_at else None
                            ),
                            # A resource queue can serve several nurse stations.
                            # The board-specific reference supplies the room of
                            # its current call below.
                            **(
                                {"cabinet": None}
                                if daily_queue.queue_resource_id is not None
                                and entry.status == "called"
                                else {}
                            ),
                        }
                    )
                except Exception as row_exc:
                    # Управляемый построчный отказ: битая строка пропускается
                    # с логом, обновление остальных строк доставляется.
                    logger.error(
                        f"Пропущена строка очереди "
                        f"id={getattr(entry, 'id', '?')} при сериализации: "
                        f"{row_exc}"
                    )

            display_owner, display_cabinet, specialty_label = display_destination(
                daily_queue
            )

            update_message = {
                "type": "queue_update",
                **({"event_type": event_type} if event_type else {}),
                "data": {
                    # QR-FE-008: backend-owned snapshot scope — payload
                    # описывает ровно ОДНУ дневную очередь; потребители
                    # обязаны вливать его по queue_id, а не заменять весь
                    # мультиочередной борд.
                    "queue_id": daily_queue.id,
                    "doctor_name": display_owner,
                    "specialty": specialty_label,
                    "cabinet": display_cabinet,
                    "queue_date": daily_queue.day.isoformat(),
                    "opened_at": (
                        daily_queue.opened_at.isoformat()
                        if daily_queue.opened_at
                        else None
                    ),
                    "queue_entries": queue_data,
                    "stats": {
                        "total": len(queue_entries),
                        "waiting": len(
                            [e for e in queue_entries if e.status == "waiting"]
                        ),
                        "called": len(
                            [e for e in queue_entries if e.status == "called"]
                        ),
                        "served": len(
                            [e for e in queue_entries if e.status == "served"]
                        ),
                    },
                },
            }

            called = {entry.id: entry for entry in queue_entries if entry.status == "called"}
            # Release the completed snapshot before awaiting Redis or a slow board.
            db.close()
            db = None
            for board_id in board_ids:
                board_message = update_message
                try:
                    refs = await self._call_store.for_entries(board_id, list(called))
                except Exception as exc:
                    logger.warning(
                        "Display call state read failed: %s", type(exc).__name__
                    )
                    refs = {}
                now = datetime.now(UTC)
                cabinets = {
                    key: ref.cabinet if ref.preserve_cabinet else display_cabinet
                    for key, ref in refs.items()
                    if ref.matches(daily_queue.id, called[key], now)
                }
                if cabinets:
                    board_message = {
                        **update_message,
                        "data": {
                            **update_message["data"],
                            "queue_entries": [
                                {**row, "cabinet": cabinets[row["id"]]}
                                if row["id"] in cabinets else row
                                for row in queue_data
                            ],
                        },
                    }
                await self.broadcast_to_board(board_id, board_message)

        except Exception as e:
            logger.error(f"Ошибка трансляции обновления очереди: {e}")
        finally:
            # DISPLAYSESSION-BE-001 (audit PR #3961): сессия закрывается на
            # успехе И на сбое — раньше close() стоял в конце happy-path и
            # любой эксепшен оставлял соединение до GC.
            if db is not None:
                try:
                    db.close()
                except Exception:
                    pass

    async def broadcast_announcement(
        self,
        announcement_text: str,
        announcement_type: str = "info",
        duration: int = 60,
        board_ids: list[str] = None,
    ) -> dict[str, str]:
        """Трансляция объявления.

        DISPLAYDELIVERY-BE-001 (audit PR #3961): возвращает статусы доставки
        по каждому табло (см. ``broadcast_to_board``); сбои логируются и
        возвращаются, не бросаются наружу.
        """
        statuses: dict[str, str] = {}
        try:
            now = datetime.now(UTC)
            announcement_message = {
                "type": "announcement",
                "data": {
                    "text": announcement_text,
                    "announcement_type": announcement_type,  # info, warning, emergency
                    "created_at": utc_timestamp(now),
                    "expires_at": utc_timestamp(now + timedelta(seconds=duration)),
                },
                "display_duration": duration,
                "sound_enabled": announcement_type in ["warning", "emergency"],
                "voice_text": (
                    announcement_text if announcement_type == "emergency" else None
                ),
            }

            # DISPLAYTARGET-BE-001: [] — явный пустой набор целей;
            # None — все активные табло.
            # DISPLAYRELAY-BE-001 (audit PR #3961): «все» — реестр ∪ локальные.
            if board_ids is None:
                board_ids = self._resolve_untargeted_board_ids()

            for board_id in board_ids:
                statuses[board_id] = await self.broadcast_to_board(
                    board_id, announcement_message
                )

            logger.info(f"Объявление отправлено на {len(board_ids)} табло")

        except Exception as e:
            logger.error(f"Ошибка трансляции объявления: {e}")
        return statuses

    async def _send_current_state(self, websocket: WebSocket, board_id: str) -> None:
        """Отправка текущего состояния табло новому подключению"""
        try:
            snapshot_started_at = utc_timestamp(datetime.now(UTC))
            device_id = self._device_ids.get(websocket)
            rooms = None
            if device_id is not None:
                rooms = (await asyncio.to_thread(self._device_rooms, {device_id}))[device_id]
            # Получаем актуальные данные из базы
            db = SessionLocal()
            try:
                # Codex round-29 P2: день снапшота табло — clinic_today
                # SSOT (таймзона настроек очередей): resource-очереди
                # создаются на КЛИНИК-локальном дне, и host date.today()
                # в окне 19:00-24:00Z отдавал пустой/вчерашний снапшот
                # при (пере)подключении табло.
                from app.crud.clinic import clinic_today

                today = clinic_today(db)

                # Получаем активные очереди на сегодня
                queues = (
                    db.query(DailyQueue)
                    .filter(DailyQueue.day == today, DailyQueue.active == True)
                    .order_by(DailyQueue.id)
                    .all()
                )

                groups = []
                called_ids = []
                for queue in queues:
                    # Codex P2 (round-14): resource-ось — владелец из
                    # реестра (display_name), не «Врач #None» при NULL
                    # specialist; label считается на очередь, не на запись
                    entries = (
                        db.query(OnlineQueueEntry)
                        .filter(
                            OnlineQueueEntry.queue_id == queue.id,
                            OnlineQueueEntry.status.in_(["waiting", "called"]),
                        )
                        .order_by(OnlineQueueEntry.number)
                        .all()
                    )

                    groups.append((queue, display_destination(queue), entries))
                    called_ids.extend(entry.id for entry in entries if entry.status == "called")
            finally:
                db.close()

            # Resolve scoped calls against today's destinations, including
            # explicitly pinned calls and moves since the original broadcast.
            call_state_available = True
            refs = {}
            latest = None
            watermarks = {}
            current_order = None
            try:
                # Keep every called row's destination independent of the card.
                if rooms is None or rooms:
                    refs = await self._call_store.for_entries(board_id, called_ids)
                if rooms is None:
                    latest = await self._call_store.latest(board_id)
                elif rooms and refs:
                    # A screen may show several rooms. Do not fall back to an
                    # older card when the latest call leaves the active rows.
                    # Include original rooms so a move cannot revive a call
                    # already superseded at the time of broadcast.
                    origins = {ref.cabinet.strip() for ref in refs.values() if ref.cabinet}
                    watermarks = await self._call_store.room_watermarks(
                        board_id, origins.union(rooms)
                    )
                    current_order = max(
                        (watermarks[room].order for room in rooms if room in watermarks),
                        default=None,
                    )
            except Exception as exc:
                logger.warning("Display call state read failed: %s", type(exc).__name__)
                call_state_available = False

            queue_entries = []
            current_call = None
            name_format = self._resolve_name_format([board_id], use_cache=False)
            for queue, (owner_label, cabinet, specialty), entries in groups:
                for entry in entries:
                    ref = refs.get(entry.id)
                    is_current = ref is not None and ref.matches(
                        queue.id, entry, datetime.now(UTC)
                    )
                    entry_cabinet = cabinet
                    if (
                        queue.queue_resource_id is not None
                        and entry.status == "called"
                    ):
                        entry_cabinet = None
                    if is_current:
                        entry_cabinet = (
                            ref.cabinet if ref.preserve_cabinet else cabinet
                        )
                        if not allowed(entry_cabinet, rooms):
                            continue
                        is_latest = (
                            ref == latest
                            if rooms is None
                            else not ref.cabinet or watermarks.get(ref.cabinet.strip()) == ref
                        )
                        if call_state_available and is_latest and (
                            current_order is None or ref.order >= current_order
                        ):
                            current_order = ref.order
                            current_call = {
                                **self._call_details(
                                    entry,
                                    name_format,
                                    owner_label,
                                    entry_cabinet,
                                    specialty,
                                ),
                                "event_id": ref.event_id,
                                "issued_at": ref.issued_at,
                                "called_at": ref.called_at,
                                "expires_at": ref.expires_at,
                            }
                    if not allowed(entry_cabinet, rooms):
                        continue
                    queue_entries.append(
                        {
                            "id": entry.id,
                            # QR-FE-008: очередь-владелец каждой строки
                            # снапшота — зеркало scoped-обновлений.
                            "queue_id": queue.id,
                            "number": entry.number,
                            "patient_name": self._format_patient_name(
                                entry.patient_name or "Пациент", name_format
                            ),
                            "status": entry.status,
                            "source": entry.source,
                            "specialist_id": queue.specialist_id,
                            "specialist_name": owner_label,
                            "doctor_name": owner_label,
                            "cabinet": entry_cabinet,
                            "specialty": specialty,
                            "created_at": (
                                entry.created_at.isoformat()
                                if entry.created_at
                                else None
                            ),
                            "called_at": (
                                entry.called_at.isoformat()
                                if entry.called_at
                                else None
                            ),
                        }
                    )

            current_state = {
                "type": "initial_state",
                "data": {
                    "queue_entries": queue_entries,
                    "current_call": current_call,
                    "call_state_available": call_state_available,
                    "announcements": self.board_states.get(board_id, {}).get(
                        "announcements", []
                    ),
                    "last_update": snapshot_started_at,
                    "server_time": utc_timestamp(datetime.now(UTC)),
                    "board_id": board_id,
                    "total_entries": len(queue_entries),
                    "waiting_entries": len(
                        [e for e in queue_entries if e["status"] == "waiting"]
                    ),
                },
            }

            await websocket.send_text(json.dumps(current_state, ensure_ascii=False))
            logger.info("Sent display state entries=%s", len(queue_entries))

        except Exception as e:
            logger.error(f"Ошибка отправки текущего состояния: {e}")
            # Отправляем пустое состояние в случае ошибки
            try:
                empty_state = {
                    "type": "initial_state",
                    "data": {
                        "queue_entries": [],
                        "current_call": None,
                        "announcements": [],
                        "last_update": datetime.now(UTC).isoformat(),
                        "board_id": board_id,
                        "error": "Ошибка загрузки данных",
                    },
                }
                await websocket.send_text(json.dumps(empty_state, ensure_ascii=False))
            except Exception:
                pass

    def _resolve_name_format(
        self, board_ids: list[str] | None, *, use_cache: bool = True
    ) -> str:
        """Строгий формат имён среди целевых табло (PHI: none ⊂ initials ⊂ full).

        DISPLAYPRIVACY-BE-002 (audit PR #3961): fail-closed masking. Любая
        неудача резолва политики приватности — ошибка БД/сессии, неизвестное
        табло (нет строки), невалидное сохранённое значение, отсутствие
        целевых табло — резолвится в ``'none'`` (маскировать имя), НИКОГДА не
        деградирует в ``'initials'``/``'full'``. Результаты неудач НЕ
        кэшируются: временный сбой не должен маскировать (или раскрывать)
        табло навсегда; кэшируются только реальные строки с валидными
        значениями (обновление кэша — после рестарта).
        """
        formats: list[str] = []
        try:
            ids = board_ids if board_ids else list(self.connections.keys())
            if not ids:
                # Fail-closed: нет целевых табло — маскируем (было 'initials').
                return "none"
            cache = getattr(self, "_name_format_cache", None)
            if cache is None:
                # Минимальные инстансы (тесты строят менеджер через
                # __new__ в обход __init__) — кэш инициализируется лениво.
                cache = {}
                self._name_format_cache = cache
            db = SessionLocal()
            try:
                for b in ids:
                    entry = cache.get(b)
                    cached = None
                    if use_cache and entry is not None:
                        # Legacy shape: callers/tests that write plain strings
                        # directly into the cache are treated as freshly
                        # cached entries — the TTL contract applies from that
                        # moment on (the entry normalizes to (value, moment)
                        # on its next write).
                        if isinstance(entry, str):
                            fmt, cached_at = entry, time.monotonic()
                        else:
                            fmt, cached_at = entry
                        # TTL-bounded revalidation: a lost nameformat_invalidate
                        # control message can hold a stale entry only until the
                        # TTL elapses, then the registry row is re-read.
                        if (
                            time.monotonic() - cached_at
                            <= NAME_FORMAT_CACHE_TTL_SECONDS
                        ):
                            cached = fmt
                    if cached is None:
                        row = (
                            db.query(DisplayBoard)
                            .filter(DisplayBoard.name == b)
                            .first()
                        )
                        if row is not None and row.show_patient_names in (
                            "full",
                            "initials",
                            "none",
                        ):
                            cached = row.show_patient_names
                            cache[b] = (cached, time.monotonic())
                        else:
                            # Fail-closed: неизвестное табло или невалидное
                            # значение маскирует имя; НЕ кэшируем — строка
                            # может появиться/стать валидной позже.
                            cached = "none"
                    formats.append(cached)
            finally:
                db.close()
        except Exception:
            # Fail-closed: любой сбой резолва (БД недоступна, минимальный
            # инстанс без соединений) маскирует имя — 'none', не 'initials'.
            # Не кэшируем: после восстановления политики резолвятся заново.
            return "none"
        if any(f == "none" for f in formats):
            return "none"
        if any(f == "initials" for f in formats):
            return "initials"
        return "full"

    # DISPLAYPRIVACY-BE-001 (audit PR #3961): control-канал инвалидации
    # кэша формата имён. Кэш per-процессен; админ-PUT и следующий
    # call/announcement POST могут попасть на разные uvicorn-воркеры,
    # поэтому локального сброса недостаточно — публикация control-сообщения
    # заставляет остальные воркеры сбросить устаревшую запись.
    NAMEFORMAT_CTL_CHANNEL = "nameformat_ctl"

    def invalidate_name_format_cache(self, board_name: str | None = None) -> None:
        """Сбросить кэш формата имён: локально — синхронно и немедленно,
        на других воркерах — best-effort control-сообщением (без ACK;
        сбой публикации только логируется). Вызывается из успешного
        админ-обновления ``DisplayBoard.show_patient_names``
        (``board_name=None`` — консервативная очистка всего кэша).
        """
        try:
            cache = getattr(self, "_name_format_cache", None)
            if isinstance(cache, dict):
                if board_name is None:
                    cache.clear()
                else:
                    cache.pop(board_name, None)
        except Exception as e:
            logger.warning(
                "DISPLAYPRIVACY-BE-001: локальная инвалидация кэша формата "
                f"имён не удалась: {e}"
            )
        dispatch_async(self._publish_nameformat_invalidation(board_name))

    async def _publish_nameformat_invalidation(self, board_name: str | None) -> None:
        """Best-effort публикация control-сообщения инвалидации.

        ``publish_ephemeral``: одноразовый клиент без общего listener/lock —
        безопасно вызывается из sync-контекста админ-PUT через
        ``dispatch_async`` (в тредпуле нет running loop).
        """
        try:
            await asyncio.wait_for(
                self._pubsub.publish_ephemeral(
                    self.NAMEFORMAT_CTL_CHANNEL,
                    {
                        "type": "nameformat_invalidate",
                        "board_name": board_name,
                        "source_ts": datetime.now(UTC).isoformat(),
                    },
                ),
                timeout=3.0,
            )
        except Exception as e:
            logger.warning(
                "DISPLAYPRIVACY-BE-001: control-publish инвалидации формата "
                f"имён не удался (best-effort): {e}"
            )

    async def _ensure_nameformat_ctl_subscription(self) -> None:
        """Подписать этот воркер на control-канал инвалидации (идемпотентно).

        Вызывается до первого резолва политики на каждом пути
        (connect / broadcast_to_board): воркер с кэш-записями обязан быть
        подписан, иначе control-сообщение будет пропущено и устаревший
        ``full`` доживёт до рестарта.

        Follow-up #4035 (P1-остаток ревью): неудавшаяся подписка НЕ кэширует
        успех и явно отменяет регистрацию обработчика в мосте (мост мог
        добавить обработчик до проверки готовности Redis и не откатить её
        сам). Иначе повтор с тем же обработчиком видит ``was_added=False``,
        пропускает реальный Redis SUBSCRIBE и возвращает ``True`` — воркер
        навсегда кэширует ``_nameformat_ctl_ok=True`` без реальной подписки
        и после даунгрейда ``full→none`` продолжает показывать полные имена.
        """
        if getattr(self, "_nameformat_ctl_ok", False):
            return
        lock = getattr(self, "_nameformat_ctl_lock", None)
        if lock is None:
            lock = self._nameformat_ctl_lock = asyncio.Lock()
        async with lock:
            if getattr(self, "_nameformat_ctl_ok", False):
                return
            handler = getattr(self, "_nameformat_ctl_handler", None)
            if handler is None:
                handler = self._handle_nameformat_ctl
                self._nameformat_ctl_handler = handler
            ok = False
            try:
                ok = bool(
                    await self._pubsub.subscribe(self.NAMEFORMAT_CTL_CHANNEL, handler)
                )
            except Exception as exc:
                logger.warning(
                    "Display privacy control subscribe failed: %s", type(exc).__name__
                )
            finally:
                if not ok:
                    # subscribe() can register the handler before its first
                    # network await. Roll it back before a waiter may retry.
                    try:
                        async with asyncio.timeout(
                            DISPLAY_CONTROL_ROLLBACK_TIMEOUT_SECONDS
                        ):
                            await self._pubsub.unsubscribe(
                                self.NAMEFORMAT_CTL_CHANNEL, handler
                            )
                    except Exception as exc:
                        logger.warning(
                            "Display privacy control rollback failed: %s",
                            type(exc).__name__,
                        )
            self._nameformat_ctl_ok = ok

    async def _handle_nameformat_ctl(self, payload: dict) -> None:
        """Обработчик control-сообщений инвалидации кэша формата имён."""
        try:
            if (
                not isinstance(payload, dict)
                or payload.get("type") != "nameformat_invalidate"
            ):
                return
            cache = getattr(self, "_name_format_cache", None)
            if not isinstance(cache, dict):
                return
            name = payload.get("board_name")
            if name is None:
                cache.clear()
            else:
                cache.pop(name, None)
            logger.info(
                "DISPLAYPRIVACY-BE-001: кэш формата имён инвалидирован по "
                f"control-сообщению (board={name or '*'})"
            )
        except Exception as e:
            logger.error(
                "DISPLAYPRIVACY-BE-001: обработка control-сообщения формата "
                f"имён не удалась: {e}"
            )

    def _format_patient_name(
        self, full_name: str, format_type: str = "initials"
    ) -> str:
        """Форматирование имени пациента для табло"""
        if not full_name:
            return "Пациент"

        try:
            if format_type == "full":
                return full_name
            elif format_type == "initials":
                parts = full_name.split()
                if len(parts) >= 2:
                    return f"{parts[0]} {parts[1][0]}."
                if parts:
                    # DISPLAYNAME-BE-001 (audit PR #3961): однотоковое имя
                    # не раскрывается дословно — маска первой буквой.
                    return f"{parts[0][:1]}."
                return "Пациент"
            elif format_type == "none":
                return "Пациент"
            else:
                return full_name

        except Exception:
            return "Пациент"

    def get_board_connections_count(self, board_id: str) -> int:
        """Получить количество подключений к табло"""
        return len(self.connections.get(board_id, set()))

    def get_all_boards_status(self) -> dict[str, dict[str, Any]]:
        """Статус табло с живыми ЛОКАЛЬНЫМИ соединениями этого воркера.

        DISPLAYSTATUS-BE-001 (audit PR #3961): в multi-Uvicorn-топологии
        это только соединения ЭТОГО процесса — отсутствие табло здесь не
        означает «офлайн системно»: реальный TV может быть подключён к
        другому воркеру. Эндпоинт обязан помечать такой статус как
        неопределённый (online_scope=worker_local).
        """
        status = {}
        for board_id, connections in self.connections.items():
            status[board_id] = {
                "connections": len(connections),
                "last_update": self.board_states.get(board_id, {}).get("last_update"),
                "active": len(connections) > 0,
            }
        return status

    async def broadcast_queue_update(self, queue_entry, event_type: str) -> None:
        """Трансляция обновления очереди"""
        try:
            queue = queue_entry.queue
            if queue is None:
                return
            if event_type != "queue.created":
                await self.broadcast_daily_queue_state(queue, event_type=event_type)
                return

            board_ids = self._queue_update_board_ids()
            name_format = self._resolve_name_format(board_ids)
            owner, cabinet, specialty = display_destination(queue)
            message = {
                "type": "queue_update",
                "event_type": event_type,
                "data": {
                    "queue_entry_id": queue_entry.id,
                    "number": queue_entry.number,
                    "patient_name": self._format_patient_name(
                        queue_entry.patient_name, name_format
                    ),
                    "status": queue_entry.status,
                    "source": queue_entry.source,
                    "created_at": (
                        queue_entry.created_at.isoformat()
                        if queue_entry.created_at
                        else None
                    ),
                    "called_at": (
                        queue_entry.called_at.isoformat()
                        if queue_entry.called_at
                        else None
                    ),
                    "specialist_id": queue.specialist_id,
                    "department": f"specialist_{queue.specialist_id}",
                    "queue_id": queue.id,
                    "doctor_name": owner,
                    "cabinet": cabinet,
                    "specialty": specialty,
                },
                "timestamp": datetime.now(UTC).isoformat(),
            }

            # Отправляем на все табло
            for board_id in board_ids:
                await self.broadcast_to_board(board_id, message)

            logger.info(
                f"Трансляция обновления очереди: {event_type} для пациента №{queue_entry.number}"
            )

        except Exception as e:
            logger.error(f"Ошибка трансляции обновления очереди: {e}")

    async def broadcast_queue_event(
        self, department: str, event_type: str, data: dict[str, Any]
    ) -> None:
        """
        Отправляет события очереди всем подключенным табло отделения

        Args:
            department: Отделение (cardiology, dermatology, etc.)
            event_type: Тип события (queue.created, queue.called, queue.completed, queue.cancelled)
            data: Данные события
        """
        board_id = f"dept_{department}"

        message = {
            "type": "queue_event",
            "event": event_type,
            "department": department,
            "timestamp": datetime.now(UTC).isoformat(),
            "data": data,
        }

        await self.broadcast_to_board(board_id, message)
        logger.info(f"Broadcasted {event_type} event to department {department}")


display_manager = DisplayWebSocketManager()


def get_display_manager() -> DisplayWebSocketManager:
    """Получить экземпляр менеджера табло"""
    return display_manager


async def broadcast_display_queue_state_for_entry(entry_id: int) -> None:
    """Refresh displays from committed state without retaining the request session."""
    db = None
    try:
        db = SessionLocal()
        entry = (
            db.query(OnlineQueueEntry).filter(OnlineQueueEntry.id == entry_id).first()
        )
        if entry is not None and entry.queue is not None:
            await get_display_manager().broadcast_daily_queue_state(
                entry.queue, event_type="queue.updated"
            )
    except Exception as exc:
        # Notification failures must not turn a committed clinical action
        # into a failed request or leak patient data in the log.
        logger.warning("Display queue refresh failed: %s", type(exc).__name__)
    finally:
        if db is not None:
            with suppress(Exception):
                db.close()


def schedule_display_queue_refresh(background_tasks: Any, entry_id: int) -> None:
    """Schedule a best-effort refresh on the server event loop after response."""
    if background_tasks is None:
        return
    try:
        background_tasks.add_task(broadcast_display_queue_state_for_entry, entry_id)
    except Exception as exc:
        logger.warning(
            "Display queue refresh could not be scheduled: %s", type(exc).__name__
        )


def dispatch_async(coro) -> None:
    """
    Safely dispatch an async coroutine from sync or async contexts.
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(coro)
    else:
        loop.create_task(coro)

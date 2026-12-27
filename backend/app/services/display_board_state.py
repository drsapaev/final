"""Short-lived references to invitations addressed to a display profile."""

import json
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta

from redis.asyncio import Redis

from app.models.online_queue import DailyQueue

DEFAULT_CALL_DURATION = 30
MAX_CALL_DURATION = 300


def utc_timestamp(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat(timespec="microseconds")


def display_destination(queue: DailyQueue) -> tuple[str, str | None, str]:
    """Resolve an invitation and its queue row from the same daily assignment."""
    cabinet = getattr(queue, "cabinet_number", None)
    if getattr(queue, "queue_resource_id", None) is not None:
        resource = queue.queue_resource
        return (
            resource.display_name if resource else "Ресурс очереди",
            cabinet or (resource.default_cabinet if resource else None),
            queue.queue_tag or "Специалист",
        )

    doctor = queue.specialist
    return (
        doctor.user.full_name if doctor and doctor.user else "Врач",
        cabinet or (doctor.cabinet if doctor else None),
        doctor.specialty if doctor else "Специалист",
    )


@dataclass(frozen=True, slots=True)
class DisplayCallReference:
    event_id: str
    issued_at: str
    expires_at: str
    queue_id: int
    queue_entry_id: int
    called_at: str
    preserve_cabinet: bool = False
    cabinet: str | None = None

    @property
    def order(self) -> tuple[str, str]:
        return self.issued_at, self.event_id

    def has_expired(self, now: datetime) -> bool:
        return datetime.fromisoformat(self.expires_at) <= now

    def matches(self, queue_id: int, entry, now: datetime) -> bool:
        return (
            self.queue_id == queue_id
            and self.queue_entry_id == entry.id
            and entry.status == "called"
            and entry.called_at is not None
            and utc_timestamp(entry.called_at) == self.called_at
            and not self.has_expired(now)
        )


_REMEMBER_CALL = """
local previous = redis.call('GET', KEYS[1])
local incoming = cjson.decode(ARGV[1])
if previous then
    local saved = cjson.decode(previous)
    local same_instant_and_call =
        saved.issued_at == incoming.issued_at and
        saved.queue_id == incoming.queue_id and
        saved.queue_entry_id == incoming.queue_entry_id and
        saved.called_at == incoming.called_at
    if same_instant_and_call or saved.issued_at > incoming.issued_at or
        (saved.issued_at == incoming.issued_at and saved.event_id >= incoming.event_id) then
        return 0
    end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
"""


class DisplayCallStore:
    def __init__(self, redis_url: str | None):
        self._redis = (
            Redis.from_url(redis_url, socket_connect_timeout=1, socket_timeout=1)
            if redis_url
            else None
        )
        self._local: dict[str, DisplayCallReference] = {}

    @staticmethod
    def _key(board_name: str) -> str:
        return f"display_ws:latest_call:{board_name}"

    @staticmethod
    def _entry_key(board_name: str, entry_id: int) -> str:
        return "display_ws:entry_call:" + json.dumps([board_name, entry_id])

    @staticmethod
    def _room_key(board_name: str, cabinet: str) -> str:
        return "display_ws:room_call:" + json.dumps([board_name, cabinet.strip()])

    async def remember(
        self, board_name: str, call: DisplayCallReference
    ) -> tuple[bool, bool]:
        """Return independent hall and room delivery decisions.

        Index recovery by stable entry identity so a daily assignment can move.
        Commit all ordered writes in one Redis transaction across workers.
        """
        keys = [self._key(board_name), self._entry_key(board_name, call.queue_entry_id)]
        if call.cabinet:
            keys.append(self._room_key(board_name, call.cabinet))
        now = datetime.now(UTC)
        if call.has_expired(now):
            return False, False

        # Keep the ordering watermark for the maximum presentation window.
        # A delayed older event with a longer duration cannot replace it.
        retain_until = datetime.fromisoformat(call.issued_at) + timedelta(
            seconds=MAX_CALL_DURATION
        )
        ttl_ms = max(1, int((retain_until - now).total_seconds() * 1000))
        if self._redis is not None:
            payload = json.dumps(asdict(call))
            async with self._redis.pipeline(transaction=True) as pipe:
                for key in keys:
                    pipe.eval(_REMEMBER_CALL, 1, key, payload, ttl_ms)
                accepted = await pipe.execute()
        else:
            self._expire_local(now)
            accepted = [self._remember_local(key, call) for key in keys]

        hall, entry, *room = accepted
        return bool(hall), bool(entry and room and room[0])

    def _expire_local(self, now: datetime) -> None:
        for name, saved in tuple(self._local.items()):
            if (
                datetime.fromisoformat(saved.issued_at)
                + timedelta(seconds=MAX_CALL_DURATION)
                <= now
            ):
                self._local.pop(name)

    def _remember_local(self, key: str, call: DisplayCallReference) -> bool:
        previous = self._local.get(key)
        if previous is not None:
            # Distinct random UUIDs cannot order replays of the same call
            # generated in the same clock tick. Keep the displayed event.
            same_instant_and_call = (
                previous.issued_at == call.issued_at
                and previous.queue_id == call.queue_id
                and previous.queue_entry_id == call.queue_entry_id
                and previous.called_at == call.called_at
            )
            if same_instant_and_call or previous.order >= call.order:
                return False
        self._local[key] = call
        return True

    async def latest(self, board_name: str) -> DisplayCallReference | None:
        key = self._key(board_name)
        if self._redis is not None:
            value = await self._redis.get(key)
            return DisplayCallReference(**json.loads(value)) if value else None
        return self._local.get(key)

    async def _read_many(self, keys: list[str]) -> list[DisplayCallReference]:
        if not keys:
            return []
        if self._redis is not None:
            values = await self._redis.mget(keys)
            return [DisplayCallReference(**json.loads(value)) for value in values if value]
        return [self._local[key] for key in keys if key in self._local]

    async def for_entries(
        self, board_name: str, entry_ids: list[int]
    ) -> dict[int, DisplayCallReference]:
        keys = [self._entry_key(board_name, entry_id) for entry_id in entry_ids]
        calls = await self._read_many(keys)
        return {call.queue_entry_id: call for call in calls}

    async def room_watermarks(
        self, board_name: str, rooms: set[str]
    ) -> dict[str, DisplayCallReference]:
        # A completed or expired invitation still supersedes earlier cards.
        calls = await self._read_many([self._room_key(board_name, room) for room in rooms])
        return {call.cabinet.strip(): call for call in calls if call.cabinet}

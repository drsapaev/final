import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.orm import sessionmaker

from app.services.display_rooms import scoped_message


def test_restricted_monitor_receives_only_its_own_calls():
    rooms = ["207"]
    call = {"type": "patient_call", "data": {"cabinet": "207"}}
    assert scoped_message(call, rooms) == call
    for cabinet in ("20", "207A", None, "101"):
        other = {"type": "patient_call", "data": {"cabinet": cabinet}}
        assert scoped_message(other, rooms) is None
        assert scoped_message(other, None) == other
    update = {
        "type": "queue_update",
        "data": {"cabinet": "101", "queue_entries": [{"id": 1}]},
    }
    assert scoped_message(update, rooms) == {"type": "queue_update", "data": {}}
    assert scoped_message({"type": "queue_event", "data": {}}, rooms) is None


@pytest.mark.asyncio
async def test_two_monitors_same_profile_isolate_live_and_recovered_calls(
    db_session, monkeypatch
):
    from app.crud.clinic import clinic_today
    from app.models.clinic import Doctor
    from app.models.display_config import DisplayBoard
    from app.models.online_queue import DailyQueue, OnlineQueueEntry
    from app.services import display_websocket
    from app.services.display_board_state import DisplayCallStore
    from app.services.display_rooms import save_rooms
    from tests.unit.test_display_ws_queue_scope import _FakePubSubBridge, _FakeWebSocket

    db = db_session
    name = "SYNTHETIC-hall"
    db.add(DisplayBoard(name=name, display_name=name, show_patient_names="none"))
    monkeypatch.setattr(
        display_websocket, "SessionLocal", sessionmaker(bind=db.get_bind())
    )
    manager = display_websocket.DisplayWebSocketManager(
        pubsub=_FakePubSubBridge(), call_store=DisplayCallStore(None)
    )
    sockets = [_FakeWebSocket(), _FakeWebSocket()]
    rooms = ["207", "208"]
    manager.connections[name] = set(sockets)
    entries = []
    for index, room in enumerate(rooms):
        device_id = index + 1
        manager._device_ids[sockets[index]] = device_id
        save_rooms(db, device_id, [room], None)
        doctor = Doctor(specialty="SYNTHETIC", cabinet=room)
        db.add(doctor)
        db.flush()
        queue = DailyQueue(specialist_id=doctor.id, day=clinic_today(db), active=True)
        db.add(queue)
        db.flush()
        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=index + 1,
            status="called",
            source="desk",
            called_at=datetime.now(UTC),
        )
        db.add(entry)
        entries.append(entry)
    db.commit()

    for entry in entries:
        await manager.broadcast_patient_call(entry, "SYNTHETIC", board_ids=[name])
    for socket, room in zip(sockets, rooms, strict=True):
        assert [event["data"]["cabinet"] for event in socket.messages] == [room]
        await manager._send_current_state(socket, name)
        data = socket.messages[-1]["data"]
        assert data["current_call"]["cabinet"] == room
        assert [row["cabinet"] for row in data["queue_entries"]] == [room]
        assert data["total_entries"] == 1
    save_rooms(db, 1, ["208"], None)
    db.commit()
    await manager._send_current_state(sockets[0], name)
    assert sockets[0].messages[-1]["data"]["current_call"]["cabinet"] == "208"


@pytest.mark.asyncio
async def test_targeted_diagnostic_uses_configured_room_and_requires_ack(monkeypatch):
    import asyncio

    from app.schemas.misc_endpoints import DisplayTestAck
    from app.services.display_websocket import DisplayWebSocketManager

    manager = DisplayWebSocketManager()
    first, other = AsyncMock(), AsyncMock()
    manager.connections["hall"] = {first, other}
    manager._device_ids = {first: 1, other: 2}
    event = asyncio.Event()
    first.send_text.side_effect = lambda _: event.set()
    task = asyncio.create_task(manager.test_device("hall", 1, "call", cabinet="207"))
    await asyncio.wait_for(event.wait(), timeout=1)
    data = json.loads(first.send_text.await_args.args[0])["data"]
    assert data["cabinet"] == "207" and data["queue_number"] == "T007"
    other.send_text.assert_not_awaited()
    ack = DisplayTestAck(
        test_id=data["test_id"], status="displayed", audio_status="disabled"
    )
    await manager.acknowledge_display_test(other, "hall", 2, ack)
    assert not task.done()
    await manager.acknowledge_display_test(first, "hall", 1, ack)
    assert (await task).status == "displayed"

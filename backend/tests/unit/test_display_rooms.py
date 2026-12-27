import json
import os
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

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


@pytest.fixture
def paired_monitors(db_session, monkeypatch):
    from app.crud.clinic import clinic_today
    from app.models.clinic import Doctor
    from app.models.display_config import DisplayBoard
    from app.models.online_queue import DailyQueue, OnlineQueueEntry
    from app.services import display_websocket
    from app.services.display_board_state import DisplayCallStore
    from app.services.display_rooms import save_rooms
    from tests.unit.test_display_ws_queue_scope import _FakePubSubBridge, _FakeWebSocket

    db = db_session
    name = f"SYNTHETIC-hall-{uuid4()}"
    db.add(DisplayBoard(name=name, display_name=name, show_patient_names="none"))
    monkeypatch.setattr(
        display_websocket, "SessionLocal", sessionmaker(bind=db.get_bind())
    )
    manager = display_websocket.DisplayWebSocketManager(
        pubsub=_FakePubSubBridge(), call_store=DisplayCallStore(os.getenv("TEST_DISPLAY_REDIS_URL"))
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

    return db, manager, name, entries, sockets


@pytest.mark.asyncio
async def test_two_monitors_same_profile_isolate_live_and_recovered_calls(paired_monitors):
    from app.services.display_rooms import save_rooms

    db, manager, name, entries, sockets = paired_monitors
    rooms = ["207", "208"]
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


@pytest.mark.asyncio
async def test_delayed_call_reaches_its_room_once_without_replacing_hall(paired_monitors):
    from app.services.display_websocket import DisplayWebSocketManager
    from tests.unit.test_display_ws_queue_scope import _FakePubSubBridge, _FakeWebSocket

    _, manager, name, entries, sockets = paired_monitors
    hall = _FakeWebSocket()
    manager.connections[name].add(hall)
    # A second worker serves another 207 screen and a paired all-room screen.
    remote = DisplayWebSocketManager(pubsub=_FakePubSubBridge())
    remote_room, remote_hall = _FakeWebSocket(), _FakeWebSocket()
    remote.connections[name] = {remote_room, remote_hall}
    remote._device_ids = {remote_room: 1, remote_hall: 3}

    async def relay(channel, payload):
        assert channel == manager._board_channel(name)
        await remote._broadcast_to_board_local(name, json.loads(json.dumps(payload)))
        return True

    manager._pubsub.publish = relay
    first, second = [
        manager.build_patient_call_message(entry, "SYNTHETIC", board_ids=[name])
        for entry in entries
    ]
    first["data"]["issued_at"] = (
        datetime.fromisoformat(second["data"]["issued_at"]) - timedelta(seconds=1)
    ).isoformat(timespec="microseconds")
    for event in (second, first, first, second):
        await manager.broadcast_patient_call_data(event, [name])

    assert remote_room.messages == sockets[0].messages
    assert remote_hall.messages == hall.messages
    assert "_rooms_only" not in remote_room.messages[0]
    for socket, room in zip([*sockets, hall], ["207", "208", "208"], strict=True):
        assert [m["data"]["cabinet"] for m in socket.messages] == [room]
        await manager._send_current_state(socket, name)
        assert socket.messages[-1]["data"]["current_call"]["cabinet"] == room


@pytest.mark.asyncio
@pytest.mark.parametrize("delayed", [False, True])
@pytest.mark.parametrize("newer_room", ["207", "208"])
async def test_scoped_card_never_returns_to_a_superseded_call(
    paired_monitors, delayed, newer_room
):
    from app.services.display_rooms import save_rooms

    db, manager, name, entries, sockets = paired_monitors
    save_rooms(db, 2, ["207", "208"], None)
    db.commit()
    first, second = [
        manager.build_patient_call_message(
            entry, "SYNTHETIC", room, [name], preserve_cabinet=True
        )
        for entry, room in zip(entries, ["207", newer_room], strict=True)
    ]
    first["data"]["issued_at"] = (
        datetime.fromisoformat(second["data"]["issued_at"]) - timedelta(seconds=1)
    ).isoformat(timespec="microseconds")
    for event in ((second, first) if delayed else (first, second)):
        await manager.broadcast_patient_call_data(event, [name])

    if delayed and newer_room == "207":
        for socket in sockets:
            assert [m["data"]["event_id"] for m in socket.messages] == [
                second["data"]["event_id"]
            ]
    await manager._send_current_state(sockets[1], name)
    current = sockets[1].messages[-1]["data"]["current_call"]
    assert current["event_id"] == second["data"]["event_id"]

    # The newer invitation leaves the list, but still orders the large card.
    entries[1].status = "in_progress"
    db.commit()
    for socket in sockets:
        await manager._send_current_state(socket, name)
        state = socket.messages[-1]["data"]
        assert state["call_state_available"]
        assert [row["cabinet"] for row in state["queue_entries"]] == ["207"]
        if socket is sockets[0] and newer_room != "207":
            assert state["current_call"]["event_id"] == first["data"]["event_id"]
        else:
            assert state["current_call"] is None


@pytest.mark.asyncio
async def test_room_move_does_not_revive_superseded_ticket(paired_monitors):
    db, manager, name, entries, sockets = paired_monitors
    entries[1].queue.cabinet_number = "207"
    db.commit()
    first, second = [
        manager.build_patient_call_message(entry, "SYNTHETIC", board_ids=[name])
        for entry in entries
    ]
    first["data"]["issued_at"] = (
        datetime.fromisoformat(second["data"]["issued_at"]) - timedelta(seconds=1)
    ).isoformat(timespec="microseconds")
    await manager.broadcast_patient_call_data(first, [name])
    await manager.broadcast_patient_call_data(second, [name])
    entries[1].status = "in_progress"
    entries[0].queue.cabinet_number = "208"
    db.commit()
    await manager._send_current_state(sockets[1], name)
    state = sockets[1].messages[-1]["data"]
    assert [row["cabinet"] for row in state["queue_entries"]] == ["208"]
    assert state["current_call"] is None


@pytest.mark.asyncio
async def test_room_order_read_failure_hides_card_until_retry(
    paired_monitors, monkeypatch
):
    _, manager, name, entries, sockets = paired_monitors
    await manager.broadcast_patient_call(entries[0], "SYNTHETIC", board_ids=[name])
    socket = sockets[0]
    live = socket.messages[-1]["data"]
    with monkeypatch.context() as patch:
        patch.setattr(
            manager._call_store, "room_watermarks", AsyncMock(side_effect=TimeoutError)
        )
        await manager._send_current_state(socket, name)
    unavailable = socket.messages[-1]["data"]
    assert unavailable["call_state_available"] is False
    assert unavailable["current_call"] is None
    assert [row["cabinet"] for row in unavailable["queue_entries"]] == ["207"]

    await manager._send_current_state(socket, name)
    restored = socket.messages[-1]["data"]
    assert restored["call_state_available"] is True
    assert restored["current_call"]["event_id"] == live["event_id"]
    assert restored["current_call"]["expires_at"] == live["expires_at"]


@pytest.mark.asyncio
@pytest.mark.parametrize("pinned", [False, True])
async def test_recovery_after_room_move_respects_explicit_destination(paired_monitors, pinned):
    db, manager, name, entries, sockets = paired_monitors
    await manager.broadcast_patient_call(
        entries[0], "SYNTHETIC", "207", board_ids=[name], preserve_cabinet=pinned
    )
    live = sockets[0].messages[-1]["data"]
    entries[0].queue.cabinet_number = "208"
    entries[1].queue.cabinet_number = "209"
    db.commit()
    # Another queue now owns the latest hall event.
    await manager.broadcast_patient_call(entries[1], "SYNTHETIC", board_ids=[name])
    for socket, room in zip(sockets, ["207", "208"], strict=True):
        await manager._send_current_state(socket, name)
        state = socket.messages[-1]["data"]
        if room == ("207" if pinned else "208"):
            assert state["current_call"]["cabinet"] == room
            assert state["current_call"]["event_id"] == live["event_id"]
            assert state["current_call"]["expires_at"] == live["expires_at"]
            assert [row["cabinet"] for row in state["queue_entries"]] == [room]
        else:
            assert state["current_call"] is None
            assert state["queue_entries"] == []

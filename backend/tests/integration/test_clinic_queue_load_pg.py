"""Run scripts/test_clinic_launch_postgres.ps1 -QueueLoad on local Docker.

ASGI application workload, not a network benchmark. Distinct staff logins, real
transactions and a fresh, initially nonexistent doctor queue. No seeded tickets.
"""

import asyncio
import secrets
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from datetime import datetime
from functools import partial
from math import ceil
from threading import Barrier
from time import perf_counter
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.core.security import get_password_hash
from app.main import app
from app.models.notification import NotificationDelivery, NotificationEvent
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.payment import Payment
from app.models.payment_invoice import PaymentInvoice
from app.models.user import User
from app.models.visit import Visit
from app.services.notification_platform_service import NotificationPlatformService
from tests.integration.clinic_launch_lab import provision_lab
from tests.integration.clinic_launch_payment import pay_cart, provision_payment
from tests.integration.clinic_launch_postgres import launch_database
from tests.integration.test_clinic_launch_postgres import (
    CART,
    SPECIALTY,
    _staff_client,
    seed,
)

BOARD = f"/api/v1/doctor/{SPECIALTY}/queue/today"
DESKS = 4
WAVES = 6


def _parallel(pool, jobs):
    start = Barrier(len(jobs), timeout=30)

    def run(job):
        start.wait()
        return job()

    workers = [pool.submit(run, job) for job in jobs]
    return [job.result(timeout=90) for job in workers]


def _prepare(send, desk, index, service, doctor, day):
    patient = send(
        desk,
        "POST",
        "/api/v1/patients/",
        {
            "first_name": "Synthetic",
            "last_name": f"SYNTHETIC-Queue-{index}",
            "birth_date": "1990-08-10",
            "sex": "F",
        },
        key=str(uuid4()),
    )["id"]
    items = [{"service_id": service, "quantity": 1}]
    quote = send(desk, "POST", CART + "/quote", {"items": items})
    body = {
        "patient_id": patient,
        "today_only": True,
        "quote_token": quote["quote_token"],
        "visits": [
            {
                "visit_date": day,
                "services": items,
                "doctor_id": doctor,
                "department": SPECIALTY,
            }
        ],
    }
    return body, str(uuid4())


def _reserve(send, desk, request):
    body, key = request
    start = perf_counter()
    cart = send(desk, "POST", CART, body, key=key)
    elapsed = perf_counter() - start
    assert send(desk, "POST", CART, body, key=key) == cart
    return body["patient_id"], cart, elapsed


def _snapshot(send, doctor):
    start = perf_counter()
    board = send(doctor, "GET", BOARD)
    elapsed = perf_counter() - start
    entries = board["entries"]
    waiting = [row for row in entries if row["status"] == "waiting"]
    assert (
        len(entries)
        == len({row["number"] for row in entries})
        == board["stats"]["total"]
    )
    assert len(waiting) == board["stats"]["waiting"]
    # All tickets are ordinary desk tickets with the same priority. The
    # candidate must use the actual enqueue time, not a guessed print order.
    first = min(
        waiting,
        key=lambda row: (
            datetime.fromisoformat(row["queue_time"] or row["created_at"]),
            row["id"],
        ),
        default=None,
    )
    assert board["next_call_entry_id"] == (first and first["id"])
    return board, elapsed


def _verify(owner, reservations, doctor, user):
    expected = {}
    for patient, cart, _ in reservations:
        (visit,) = cart["visit_ids"]
        (ticket,) = cart["queue_numbers"][str(visit)]
        expected[visit] = patient, ticket["queue_id"], ticket["number"]
    count = WAVES * DESKS
    assert len(expected) == len({row[0] for row in expected.values()}) == count
    with Session(owner) as db:
        queue = db.query(DailyQueue).filter_by(specialist_id=doctor).one()
        assert queue.active and queue.queue_resource_id is None
        rows = db.query(OnlineQueueEntry).all()
        assert len(rows) == count
        assert {
            r.visit_id: (r.patient_id, r.queue_id, r.number) for r in rows
        } == expected
        assert {r.number for r in rows} == set(range(1, count + 1))
        assert all(
            r.queue_id == queue.id
            and r.queue_time
            and r.status == "served"
            and r.called_by_user_id == r.served_by_user_id == user
            for r in rows
        )
        visits = db.query(Visit).all()
        assert len(visits) == count and all(v.status == "completed" for v in visits)
        payments = db.query(Payment).all()
        assert (
            len(payments) == count and {p.visit_id for p in payments} == expected.keys()
        )
        assert sum(p.amount for p in payments) == count * 50000
        assert db.query(PaymentInvoice).filter_by(status="paid").count() == count
        deliveries = (
            db.query(
                NotificationEvent.entity_id,
                NotificationDelivery.recipient_id,
                NotificationDelivery.sequence_id,
            )
            .join(
                NotificationDelivery,
                NotificationDelivery.event_id == NotificationEvent.id,
            )
            .filter(NotificationEvent.event_type == "patient_registered")
            .all()
        )
        recipients = {
            u.id for u in db.query(User).filter(User.role.in_(("Admin", "Registrar")))
        }
        assert len(deliveries) == count * len(recipients)
        assert {(patient, user_id) for patient, user_id, _ in deliveries} == {
            (str(patient), user_id)
            for patient, _, _ in expected.values()
            for user_id in recipients
        }
        cursors = {(user_id, seq) for _, user_id, seq in deliveries}
        print(
            "LOAD inbox", len(deliveries), "deliveries,", len(cursors), "unique cursors"
        )
        assert len(cursors) == len(deliveries)
    print(
        "VERIFIED",
        count,
        "unique paid visits, one queue, consecutive served tickets,",
        count * 50000,
        "UZS",
    )


def _race_inbox_delivery(runtime, pool, recipient_ids):
    def deliver(key, recipients):
        with Session(runtime) as db:
            users = [db.get(User, user_id) for user_id in recipients]
            rows = asyncio.run(
                NotificationPlatformService(db).record_delivery_for_users(
                    users=users,
                    event_type="queue_update",
                    source_module="queue",
                    title="SYNTHETIC-queue",
                    message="SYNTHETIC-delivery",
                    entity_type="queue",
                    entity_id=key,
                )
            )
            assert [row.recipient_id for row in rows] == recipients
            return [(row.id, row.sequence_id) for row in rows]

    first, other, retry = _parallel(
        pool,
        [
            partial(deliver, "SYNTHETIC-A", recipient_ids),
            partial(deliver, "SYNTHETIC-B", recipient_ids[::-1]),
            partial(deliver, "SYNTHETIC-A", recipient_ids[::-1]),
        ],
    )
    assert first == retry[::-1]
    assert all(a[1] != b[1] for a, b in zip(first, other[::-1], strict=True))
    print("VERIFIED reversed recipient order and concurrent redelivery")


def _rehearse(owner, runtime, stack, pool):
    with Session(owner, expire_on_commit=False) as db:
        passwords, factors, people, doctors, services, _, day = seed(db)
        desks = [people["desk"]]
        for i in range(1, DESKS):
            password = secrets.token_urlsafe(24)
            user = User(
                username=f"synthetic_desk{i}",
                full_name=f"SYNTHETIC-Desk-{i}",
                email=f"desk{i}@example.invalid",
                hashed_password=get_password_hash(password),
                role="Registrar",
                is_active=True,
                is_superuser=False,
            )
            db.add(user)
            db.flush()
            passwords[user.id] = password
            desks.append(user)
        db.commit()
    service = services[SPECIALTY].id
    doctor = doctors[SPECIALTY].id
    physician = people["doctor"]

    # One ASGI lifespan and event loop. A bare TestClient would close its
    # loop after each request, stranding the shared async Redis connections.
    # Workstations still have separate cookie jars and signed-in actors.
    host = stack.enter_context(TestClient(app))

    def station():
        client = stack.enter_context(closing(TestClient(app)))
        client.portal = host.portal
        client.app_state.update(host.app_state)
        return _staff_client(client, passwords, factors)

    desks = [(station(), user) for user in desks]
    initial, read, collect = station(), station(), station()
    # Repeat login revokes the first login. Only the new workstation makes
    # subsequent requests, including two simultaneous clicks on Call.
    assert not _snapshot(initial, physician)[0]["entries"]
    assert not _snapshot(read, physician)[0]["entries"]
    connections = []

    @event.listens_for(runtime, "begin")
    def track(connection):
        connection.exec_driver_sql("SET LOCAL statement_timeout = '30s'")
        connection.exec_driver_sql("SET LOCAL lock_timeout = '15s'")
        connections.append(runtime.pool.checkedout())

    def pay(batch):
        for _, cart, _ in batch:
            pay_cart(collect, people["cash"], cart)

    all_rows = []
    batch = []
    reads = []
    try:
        for wave in range(WAVES):
            requests = _parallel(
                pool,
                [
                    partial(
                        _prepare, send, user, wave * DESKS + i, service, doctor, day
                    )
                    for i, (send, user) in enumerate(desks)
                ],
            )
            # Fresh reservations, a board read, and payment of the previous wave.
            jobs = [
                partial(_reserve, send, user, request)
                for (send, user), request in zip(desks, requests, strict=True)
            ]
            results = _parallel(
                pool, [*jobs, partial(_snapshot, read, physician), partial(pay, batch)]
            )
            batch = results[:DESKS]
            board, elapsed = results[DESKS]
            assert len(all_rows) <= len(board["entries"]) <= len(all_rows) + DESKS
            all_rows.extend(batch)
            reads.append(elapsed)
        pay(batch)
        assert max(connections) >= 2
        _race_inbox_delivery(runtime, pool, [user.id for _, user in desks])
        for i in range(len(all_rows)):
            board, elapsed = _snapshot(read, physician)
            reads.append(elapsed)
            assert board["stats"]["waiting"] == len(all_rows) - i
            path = f"/api/v1/doctor/queue/{board['next_call_entry_id']}"
            if not i:
                # Two concurrent clicks request the same ticket. Only one transition wins.
                replies = _parallel(
                    pool,
                    [
                        partial(
                            read, physician, "POST", path + "/call", expected=(200, 400)
                        )
                        for _ in range(2)
                    ],
                )
                assert (
                    sum("текущий: called" in r.get("detail", "") for r in replies) == 1
                )
            else:
                read(physician, "POST", path + "/call")
            read(physician, "POST", path + "/start-visit")
            read(physician, "POST", path + "/complete", {})
        final, _ = _snapshot(read, physician)
        assert not final["can_call_next"] and final["stats"]["served"] == len(all_rows)
    finally:
        event.remove(runtime, "begin", track)
    _verify(owner, all_rows, doctor, physician.id)
    print(
        "LOAD",
        DESKS,
        "registrars,",
        WAVES,
        "waves, peak checked-out PG connections",
        max(connections),
    )
    for label, times in (("cart", [row[2] for row in all_rows]), ("board", reads)):
        ordered = sorted(times)
        print(
            "LOAD",
            label,
            len(ordered),
            "p50/p95/max_ms",
            *[
                round(ordered[ceil(len(ordered) * q) - 1] * 1000)
                for q in (0.5, 0.95, 1)
            ],
        )


@pytest.mark.integration
def test_clinic_queue_load_pg(monkeypatch, caplog):
    with launch_database(monkeypatch) as (owner, runtime):
        provision_payment(owner, "public", runtime)
        # Use the launch fixture's normal inbox and profile permissions for
        # the registration notifications running after the HTTP response.
        provision_lab(owner, "public", runtime)
        with ExitStack() as stack:
            with ThreadPoolExecutor(max_workers=DESKS + 2) as pool:
                _rehearse(owner, runtime, stack, pool)
    failures = sum(
        record.getMessage().startswith(
            ("Display call state write failed", "Display relay publish failed")
        )
        for record in caplog.records
    )
    assert failures == 0
    print("VERIFIED display call store and relay failure logs", failures)

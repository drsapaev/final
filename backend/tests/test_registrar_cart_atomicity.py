"""
Fix C: атомарность корзины регистратора и идемпотентность повторной отправки.

Оригинальный дефект: crud create_visit() делал db.commit() внутри, а
/registrar/cart вызывал его в цикле. Сбой на позднем визите, invoice или
очереди оставлял уже закоммиченные визиты в БД — db.rollback() в except
был бессилен против внутренних коммитов.

Fix: create_visit(commit=False) со стороны cart endpoint — единственный
commit делает сам endpoint после визитов, invoice, invoice-visit связей
и назначения очереди.

Проверки идемпотентности (IdempotencyMiddleware, PR-6): повторная отправка
с тем же Idempotency-Key возвращает кэшированный ответ и не создаёт вторую
корзину; новый ключ — новая операция.

Эти тесты прогоняются на SQLite-харнессе conftest. Отдельной disposable
PostgreSQL в среде выполнения нет — транзакционные гарантии под реальным
PostgreSQL отдельно НЕ проверялись и здесь не заявляются.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from app.api.v1.endpoints.registrar_wizard import _cart as cart_module
from app.crud.clinic import clinic_today
from app.models.all_free_request import AllFreeRequest
from app.models.clinic import ClinicSettings
from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.payment import Payment
from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit
from app.models.service import Service
from app.models.visit import Visit, VisitService
from tests.conftest import mint_access_token
from tests.integration.doctor_schedule_fixtures import mock_invitations  # noqa: F401
from tests.integration.test_all_free_registrar_workflow import (
    migrated_visit_confirmation_context,  # noqa: F401
)

pytestmark = [pytest.mark.integration]


def _cart_payload(*, patient_id: int, visits: list[dict]) -> dict:
    return {
        "patient_id": patient_id,
        "discount_mode": "none",
        "payment_method": "cash",
        "visits": visits,
    }


def _visit(service_id: int, *, doctor_id: int | None = None) -> dict:
    return {
        "doctor_id": doctor_id,
        "visit_date": date.today().isoformat(),
        "department": "general",
        "services": [{"service_id": service_id, "quantity": 1}],
    }


def _auth_headers(admin_user) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_access_token(admin_user)}"}


def _counts(db: Session, patient_id: int) -> tuple[int, int, int]:
    visits = db.query(Visit).filter(Visit.patient_id == patient_id).count()
    invoices = (
        db.query(PaymentInvoice).filter(PaymentInvoice.patient_id == patient_id).count()
    )
    invoice_visits = (
        db.query(PaymentInvoiceVisit)
        .join(PaymentInvoice, PaymentInvoice.id == PaymentInvoiceVisit.invoice_id)
        .filter(PaymentInvoice.patient_id == patient_id)
        .count()
    )
    return visits, invoices, invoice_visits


def test_multi_visit_cart_is_atomic_and_complete(
    client: TestClient, db_session: Session, admin_user, test_patient
):
    """Успешная корзина из двух визитов создаёт visits + invoice + связи."""
    service_a = Service(
        code="FIXC-A",
        name="Fix C Service A",
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    service_b = Service(
        code="FIXC-B",
        name="Fix C Service B",
        price=50000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add_all([service_a, service_b])
    db_session.commit()
    db_session.refresh(service_a)
    db_session.refresh(service_b)

    before = _counts(db_session, test_patient.id)

    response = client.post(
        "/api/v1/registrar/cart",
        headers=_auth_headers(admin_user),
        json=_cart_payload(
            patient_id=test_patient.id,
            visits=[
                _visit(service_a.id),
                _visit(service_b.id),
            ],
        ),
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["success"] is True
    assert len(payload["visit_ids"]) == 2

    visits, invoices, invoice_visits = _counts(db_session, test_patient.id)
    assert visits == before[0] + 2
    assert invoices == before[1] + 1
    assert invoice_visits == before[2] + 2

    # Итоговая сумма инвойса = 100000 + 50000 (количество × цена)
    invoice = (
        db_session.query(PaymentInvoice)
        .filter(PaymentInvoice.patient_id == test_patient.id)
        .order_by(PaymentInvoice.id.desc())
        .first()
    )
    assert invoice is not None
    assert invoice.total_amount == 150000


def test_second_visit_failure_leaves_no_partial_records(
    client: TestClient, db_session: Session, admin_user, test_patient
):
    """Сбой второго визита (несуществующая услуга) — в БД нет частичных записей."""
    service = Service(
        code="FIXC-C",
        name="Fix C Service C",
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)

    before = _counts(db_session, test_patient.id)

    response = client.post(
        "/api/v1/registrar/cart",
        headers=_auth_headers(admin_user),
        json=_cart_payload(
            patient_id=test_patient.id,
            visits=[
                _visit(service.id),  # первый визит валиден
                _visit(999999999),  # второй визит — услуга не найдена (404)
            ],
        ),
    )

    assert response.status_code == 404

    visits, invoices, invoice_visits = _counts(db_session, test_patient.id)
    assert visits == before[0], "первый визит НЕ должен остаться в БД"
    assert invoices == before[1], "invoice не должен создаваться при сбое"
    assert invoice_visits == before[2]


def test_invoice_failure_leaves_no_partial_records(
    client: TestClient,
    db_session: Session,
    admin_user,
    test_patient,
    monkeypatch,
):
    """Сбой создания invoice — визиты откатываются (транзакция одна)."""
    service = Service(
        code="FIXC-D",
        name="Fix C Service D",
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)

    before = _counts(db_session, test_patient.id)

    def _boom(*args, **kwargs):
        raise RuntimeError("simulated invoice persistence failure")

    monkeypatch.setattr(cart_module, "PaymentInvoice", _boom)

    response = client.post(
        "/api/v1/registrar/cart",
        headers=_auth_headers(admin_user),
        json=_cart_payload(
            patient_id=test_patient.id,
            visits=[_visit(service.id)],
        ),
    )

    assert response.status_code == 500

    visits, invoices, invoice_visits = _counts(db_session, test_patient.id)
    assert visits == before[0], "визиты не должны остаться при сбое invoice"
    assert invoices == before[1]
    assert invoice_visits == before[2]


def test_queue_failure_leaves_no_partial_records(
    client: TestClient,
    db_session: Session,
    admin_user,
    test_patient,
    monkeypatch,
):
    """Сбой назначения очереди — вся корзина откатывается."""
    service = Service(
        code="FIXC-E",
        name="Fix C Service E",
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)

    before = _counts(db_session, test_patient.id)

    class _BrokenQueueService:
        def __init__(self, _db):
            pass

        def assign_same_day_queue_numbers(self, *_args, **_kwargs):
            raise RuntimeError("simulated queue assignment failure")

    monkeypatch.setattr(
        cart_module, "RegistrarWizardQueueAssignmentService", _BrokenQueueService
    )

    response = client.post(
        "/api/v1/registrar/cart",
        headers=_auth_headers(admin_user),
        json=_cart_payload(
            patient_id=test_patient.id,
            visits=[_visit(service.id)],
        ),
    )

    assert response.status_code == 500

    visits, invoices, invoice_visits = _counts(db_session, test_patient.id)
    assert visits == before[0], "визиты не должны остаться при сбое очереди"
    assert invoices == before[1]
    assert invoice_visits == before[2]


def test_idempotency_same_key_returns_cached_response_no_second_cart(
    client: TestClient, db_session: Session, admin_user, test_patient
):
    """Повторная отправка с тем же Idempotency-Key не создаёт вторую корзину."""
    service = Service(
        code="FIXC-F",
        name="Fix C Service F",
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)

    payload = _cart_payload(patient_id=test_patient.id, visits=[_visit(service.id)])
    headers = _auth_headers(admin_user) | {"Idempotency-Key": "fix-c-test-key-1"}

    first = client.post("/api/v1/registrar/cart", headers=headers, json=payload)
    assert first.status_code == 200, first.text
    first_invoice_id = first.json()["invoice_id"]

    # «Потерянный ответ»: клиент повторяет ту же отправку с тем же ключом
    second = client.post("/api/v1/registrar/cart", headers=headers, json=payload)
    assert second.status_code == 200
    assert (
        second.json()["invoice_id"] == first_invoice_id
    ), "повтор с тем же ключом должен вернуть кэшированный ответ"

    _, invoices, _ = _counts(db_session, test_patient.id)
    assert invoices == 1, "две отправки с одним ключом создали вторую корзину"


def _today_queue_service(db: Session) -> tuple[QueueResource, Service]:
    tag = "synthetic_add_today"
    resource = QueueResource(code=tag, queue_tag=tag, display_name="SYNTHETIC queue")
    service = Service(
        code="SYNTHETIC-ADD-TODAY",
        name="SYNTHETIC add-on service",
        queue_tag=tag,
        price=Decimal("25000"),
        currency="UZS",
        requires_doctor=False,
        is_consultation=False,
        active=True,
    )
    db.add_all((resource, service))
    db.flush()
    return resource, service


def test_add_service_today_replays_one_ticket_and_preserves_paid_qr(
    client, db_session, registrar_auth_headers, registrar_user, test_patient, test_visit
):
    today = clinic_today(db_session)
    yesterday = today - timedelta(days=1)
    resource, service = _today_queue_service(db_session)
    test_visit.visit_date = yesterday
    test_visit.status = "closed"
    old_queue = DailyQueue(
        day=yesterday, queue_tag=resource.queue_tag, queue_resource_id=resource.id
    )
    db_session.add(old_queue)
    db_session.flush()
    old_entry = OnlineQueueEntry(
        queue_id=old_queue.id,
        number=17,
        queue_time=datetime.combine(yesterday, datetime.min.time(), tzinfo=UTC),
        patient_id=test_patient.id,
        patient_name="SYNTHETIC-4317",
        visit_id=test_visit.id,
        source="online",
        status="waiting",
        total_amount=75000,
    )
    payment = Payment(
        visit_id=test_visit.id,
        amount=Decimal("75000"),
        currency="UZS",
        method="cash",
        status="paid",
        receipt_no="SYNTHETIC-4317",
    )
    db_session.add_all((old_entry, payment))
    db_session.commit()

    def stored_row(model, row_id):
        return dict(
            db_session.execute(
                select(model.__table__).where(model.id == row_id),
            )
            .mappings()
            .one()
        )

    old_id, payment_id, patient_id = old_entry.id, payment.id, test_patient.id
    previous_ticket = stored_row(OnlineQueueEntry, old_id)
    previous_payment = stored_row(Payment, payment_id)
    previous_counts = _counts(db_session, patient_id)
    body = _cart_payload(
        patient_id=patient_id,
        visits=[_visit(service.id) | {"visit_date": today.isoformat()}],
    ) | {"today_only": True}
    headers = registrar_auth_headers | {"Idempotency-Key": str(uuid4())}

    first, retry = [
        client.post("/api/v1/registrar/cart", headers=headers, json=body)
        for _ in range(2)
    ]

    assert first.status_code == 200, first.text
    assert retry.status_code == 200, retry.text
    assert retry.json() == first.json()
    db_session.expire_all()
    reads = (
        db_session.query(PatientAccessAuditLog)
        .filter_by(
            subject_patient_id=patient_id,
            actor_staff_user_id=registrar_user.id,
            actor_type="staff",
            resource_type="registrar_cart",
            resource_id=str(first.json()["invoice_id"]),
            action="view",
        )
        .all()
    )
    assert len(reads) == 2
    assert sum((read.extra_data or {}).get("replay") is True for read in reads) == 1
    [new_ticket] = db_session.scalars(
        select(OnlineQueueEntry).where(
            OnlineQueueEntry.patient_id == patient_id,
            OnlineQueueEntry.id != old_id,
        )
    ).all()
    assert new_ticket.queue.day == today
    assert new_ticket.number > 0
    assert stored_row(OnlineQueueEntry, old_id) == previous_ticket
    assert stored_row(Payment, payment_id) == previous_payment
    assert db_session.query(Payment).count() == 1
    assert _counts(db_session, patient_id) == tuple(
        count + 1 for count in previous_counts
    )


@pytest.mark.parametrize("case", ["missing_key", "previous_day", "no_ticket"])
def test_add_service_today_refuses_without_partial_writes(
    client,
    db_session,
    registrar_auth_headers,
    test_patient,
    monkeypatch,
    case,
):
    today = clinic_today(db_session)
    _, service = _today_queue_service(db_session)
    db_session.commit()
    target_day = today - timedelta(days=1) if case == "previous_day" else today
    body = _cart_payload(
        patient_id=test_patient.id,
        visits=[_visit(service.id) | {"visit_date": target_day.isoformat()}],
    ) | {"today_only": True}
    headers = dict(registrar_auth_headers)
    if case != "missing_key":
        headers["Idempotency-Key"] = str(uuid4())
    if case == "no_ticket":
        monkeypatch.setattr(
            cart_module.RegistrarWizardQueueAssignmentService,
            "assign_same_day_queue_numbers",
            lambda self, *_args, **_kwargs: {},
        )
    before = _counts(db_session, test_patient.id)

    response = client.post("/api/v1/registrar/cart", headers=headers, json=body)

    assert response.status_code == (
        400 if case == "missing_key" else 409
    ), response.text
    assert _counts(db_session, test_patient.id) == before
    assert db_session.query(OnlineQueueEntry).count() == 0


def test_idempotency_key_survives_token_refresh_same_user(
    client: TestClient, db_session: Session, admin_user, test_patient
):
    """A retry after refresh uses the same user's idempotency namespace."""
    service = Service(
        code="FIXR11-NS",
        name="R11 Namespace Service",
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)

    payload = _cart_payload(patient_id=test_patient.id, visits=[_visit(service.id)])
    key = "r11-namespace-refresh-key"

    # Попытка 1 — токен входа с неизменяемым user id:
    from app.services.authentication_service import authentication_service

    login_token = authentication_service.create_access_token(
        {"sub": str(admin_user.id), "auth_epoch": admin_user.auth_epoch}
    )
    first = client.post(
        "/api/v1/registrar/cart",
        headers={"Authorization": f"Bearer {login_token}", "Idempotency-Key": key},
        json=payload,
    )
    assert first.status_code == 200, first.text
    first_invoice_id = first.json()["invoice_id"]

    # Попытка 2 — «потерянный ответ», ретрай ПОСЛЕ refresh: токен формы
    # REFRESH (sub=user.id + username claim), тот же ключ и payload.
    second = client.post(
        "/api/v1/registrar/cart",
        headers=_auth_headers(admin_user) | {"Idempotency-Key": key},
        json=payload,
    )
    assert second.status_code == 200, second.text
    assert second.json()["invoice_id"] == first_invoice_id, (
        "ретрай после refresh-ротации токена должен вернуть закоммиченный ответ "
        "(один namespace на пользователя), а не создать вторую корзину"
    )

    _, invoices, _ = _counts(db_session, test_patient.id)
    assert invoices == 1, "дрейф namespace после refresh создал вторую корзину"


@pytest.mark.parametrize(
    "change", ["inactive_patient", "changed_invoice", "changed_link"]
)
def test_idempotency_will_not_replay_a_cart_with_stale_evidence(
    client,
    db_session,
    admin_user,
    test_patient,
    change,
):
    service = Service(
        code=f"SYNTHETIC-REPLAY-{change}",
        name="Synthetic cart service",
        price=100,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add(service)
    db_session.commit()
    payload = _cart_payload(patient_id=test_patient.id, visits=[_visit(service.id)])
    headers = _auth_headers(admin_user) | {
        "Idempotency-Key": f"synthetic-cart-proof-{change}"
    }
    path = "/api/v1/registrar/cart"

    first = client.post(path, headers=headers, json=payload)
    assert first.status_code == 200, first.text
    invoice_id = first.json()["invoice_id"]
    if change == "inactive_patient":
        test_patient.is_deleted = True
    elif change == "changed_invoice":
        db_session.get(PaymentInvoice, invoice_id).total_amount += Decimal("1.00")
    else:
        db_session.query(PaymentInvoiceVisit).filter_by(invoice_id=invoice_id).delete()
    db_session.commit()
    counts = _counts(db_session, test_patient.id)

    replay = client.post(path, headers=headers, json=payload)
    assert replay.status_code == 409, replay.text
    assert replay.json()["code"] == "idempotency_reconciliation_required"
    assert "invoice_id" not in replay.json()
    [initial_read] = (
        db_session.query(PatientAccessAuditLog)
        .filter_by(resource_type="registrar_cart", resource_id=str(invoice_id))
        .all()
    )
    assert not (initial_read.extra_data or {}).get("replay")
    assert _counts(db_session, test_patient.id) == counts


def test_idempotency_replays_the_registrar_pending_all_free_request(
    client,
    db_session,
    registrar_auth_headers,
    admin_auth_headers,
    test_patient,
    test_doctor,
    test_service,
    mock_invitations,
):
    appointment = _visit(test_service.id, doctor_id=test_doctor.id)
    appointment.update(
        department="cardiology",
        visit_time="13:20",
        visit_date=(clinic_today(db_session) + timedelta(days=1)).isoformat(),
    )
    payload = _cart_payload(patient_id=test_patient.id, visits=[appointment])
    payload.update(discount_mode="all_free", all_free=True)
    headers = registrar_auth_headers | {
        "Idempotency-Key": "synthetic-all-free-cart-replay"
    }
    path = "/api/v1/registrar/cart"
    first = client.post(path, headers=headers, json=payload)
    assert first.status_code == 200, first.text
    [visit_id] = first.json()["visit_ids"]
    application = db_session.query(AllFreeRequest).filter_by(visit_id=visit_id).one()
    assert application.status == "pending"
    counts = _counts(db_session, test_patient.id)

    replay = client.post(path, headers=headers, json=payload)
    assert replay.status_code == 200, replay.text
    assert replay.json() == first.json()
    assert _counts(db_session, test_patient.id) == counts

    decision = client.post(
        "/api/v1/admin/all-free-approve",
        headers=admin_auth_headers,
        json={
            "visit_id": visit_id,
            "action": "reject",
            "rejection_reason": "Synthetic decision",
        },
    )
    assert decision.status_code == 200, decision.text
    stale = client.post(path, headers=headers, json=payload)
    assert stale.status_code == 409
    assert stale.json()["code"] == "idempotency_reconciliation_required"
    assert _counts(db_session, test_patient.id) == counts


def test_idempotency_new_key_creates_new_operation(
    client: TestClient, db_session: Session, admin_user, test_patient
):
    """Новый Idempotency-Key — новая операция (создаётся новая корзина)."""
    service = Service(
        code="FIXC-G",
        name="Fix C Service G",
        price=100000.00,
        duration_minutes=30,
        active=True,
        requires_doctor=False,
        is_consultation=False,
    )
    db_session.add(service)
    db_session.commit()
    db_session.refresh(service)

    payload = _cart_payload(patient_id=test_patient.id, visits=[_visit(service.id)])
    base_headers = _auth_headers(admin_user)

    first = client.post(
        "/api/v1/registrar/cart",
        headers=base_headers | {"Idempotency-Key": "fix-c-test-key-2"},
        json=payload,
    )
    assert first.status_code == 200

    second = client.post(
        "/api/v1/registrar/cart",
        headers=base_headers | {"Idempotency-Key": "fix-c-test-key-3"},
        json=payload,
    )
    assert second.status_code == 200
    assert second.json()["invoice_id"] != first.json()["invoice_id"]

    _, invoices, _ = _counts(db_session, test_patient.id)
    assert invoices == 2, "новый ключ должен создавать новую корзину"


@pytest.mark.parametrize("unit_price", ["25000.00", "0.00"])
def test_cart_response_carries_scoped_price_for_issued_queue(
    client: TestClient, db_session: Session, admin_user, test_patient, unit_price: str
):
    tag = "synthetic_cart_ticket"
    resource = QueueResource(code=tag, queue_tag=tag, display_name="SYNTHETIC ticket")
    service = Service(
        code="SYNTHETIC-TICKET",
        service_code="SYNTHETIC-TICKET",
        name="SYNTHETIC ticket service",
        queue_tag=tag,
        price=Decimal(unit_price),
        requires_doctor=False,
        is_consultation=False,
        active=True,
    )
    db_session.add_all([resource, service])
    db_session.commit()

    visit = _visit(service.id)
    visit["visit_date"] = clinic_today(db_session).isoformat()
    visit["services"][0]["quantity"] = 2
    response = client.post(
        "/api/v1/registrar/cart",
        headers=_auth_headers(admin_user),
        json=_cart_payload(patient_id=test_patient.id, visits=[visit]),
    )
    assert response.status_code == 200
    payload = response.json()
    visit_id = payload["visit_ids"][0]
    [assignment] = payload["queue_numbers"][str(visit_id)]
    assert assignment["queue_tag"] == tag
    assert assignment["number"] > 0
    assert Decimal(assignment["service_price"]) == Decimal(unit_price) * 2


def test_quoted_cart_locks_catalog_once_and_batches_issued_prices(
    client: TestClient, db_session: Session, admin_user, test_patient
):
    services = []
    for index, price in enumerate((Decimal("15"), Decimal("0"))):
        tag = f"synthetic_ticket_{index}"
        service = Service(
            code=f"SYNTH-BATCH-{index}",
            service_code=f"SYNTH-BATCH-{index}",
            name=f"SYNTHETIC ticket {index}",
            queue_tag=tag,
            duration_minutes=(15, 481)[index],
            price=price,
            requires_doctor=False,
            is_consultation=False,
            active=True,
        )
        db_session.add_all([
            QueueResource(code=tag, queue_tag=tag, display_name=f"SYNTHETIC {index}"),
            service,
        ])
        services.append(service)
    db_session.commit()

    day = clinic_today(db_session).isoformat()
    visits = [{**_visit(service.id), "visit_date": day} for service in services]
    headers = _auth_headers(admin_user)
    quote = client.post(
        "/api/v1/registrar/cart/quote",
        headers=headers,
        json={"items": [visit["services"][0] for visit in visits]},
    )
    assert quote.status_code == 200
    payload = _cart_payload(patient_id=test_patient.id, visits=visits)
    payload["quote_token"] = quote.json()["quote_token"]
    statements = []

    def observe(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(" ".join(statement.split()))

    engine = db_session.get_bind()
    event.listen(engine, "before_cursor_execute", observe)
    try:
        response = client.post("/api/v1/registrar/cart", headers=headers, json=payload)
    finally:
        event.remove(engine, "before_cursor_execute", observe)
    assert response.status_code == 200
    result = response.json()
    assert len(result["visit_ids"]) == 2
    for index, visit_id in enumerate(result["visit_ids"]):
        [ticket] = result["queue_numbers"][str(visit_id)]
        assert ticket["queue_tag"] == services[index].queue_tag
        assert Decimal(ticket["service_price"]) == services[index].price

    assert sum("ORDER BY services.id" in sql for sql in statements) == 1
    # Durations use the same locked catalog as prices, including the limit
    # on out-of-range durations. No individual service re-read per line.
    assert not any(
        "FROM services WHERE services.id =" in sql and "services.active IS" in sql
        for sql in statements
    )
    assert [
        line.duration_minutes_snapshot
        for line in db_session.query(VisitService)
        .filter(VisitService.visit_id.in_(result["visit_ids"]))
        .order_by(VisitService.id)
    ] == [15, None]
    issued_reads = [
        sql for sql in statements
        if "FROM queue_entries" in sql and "queue_entries.services" in sql
        and "queue_entries.number) IN" in sql
    ]
    assert len(issued_reads) == 1


def test_ticket_price_stays_unknown_when_a_visit_cannot_be_priced_by_one_queue():
    line = VisitService(name="SYNTHETIC service", price=Decimal("25000"), qty=2)
    scoped = {"queue_id": 12, "queue_tag": "cardiology_common", "number": 1}
    second = {"queue_id": 13, "queue_tag": "ecg", "number": 1}
    price = cart_module._single_queue_ticket_price
    assert (
        price([scoped, second], [(line, "cardiology_common")], Decimal("50000")) is None
    )
    assert price([scoped], [(line, "ecg")], Decimal("50000")) is None
    assert price([scoped], [(line, None)], Decimal("50000")) is None
    assert price([scoped], [(line, "cardiology_common")], Decimal("60000")) is None


def test_initial_mixed_ecg_procedures_lab_tickets_use_separate_prices(
    client: TestClient, db_session: Session, admin_user, test_patient
):
    # A synthetic copy of the shape (three departments), with deliberately
    # different prices and one genuinely free line.
    test_patient.birth_date = date(1988, 12, 27)
    test_patient.address = "SYNTHETIC lab address"
    # The free service exercises ticket pricing independently of patient metadata.
    services = []
    tags = {
        "ecg": Decimal("41500"),
        "procedures": Decimal("27500"),
        "lab": Decimal("0"),
    }
    for tag, amount in tags.items():
        db_session.add(
            QueueResource(code=tag, queue_tag=tag, display_name=f"SYNTHETIC {tag}")
        )
        service = Service(
            code=f"SYNTH-{tag}",
            service_code=f"SYNTH-{tag}",
            name=f"SYNTHETIC {tag}",
            queue_tag=tag,
            price=amount,
            requires_doctor=False,
            is_consultation=False,
            active=True,
        )
        db_session.add(service)
        services.append(service)
    db_session.commit()
    day = clinic_today(db_session)
    visit = {
        "doctor_id": None,
        "visit_date": day.isoformat(),
        "department": "lab",
        "services": [{"service_id": service.id, "quantity": 2} for service in services],
    }
    headers = _auth_headers(admin_user)
    response = client.post(
        "/api/v1/registrar/cart",
        headers=headers,
        json=_cart_payload(patient_id=test_patient.id, visits=[visit]),
    )
    assert response.status_code == 200
    payload = response.json()
    [visit_id] = payload["visit_ids"]
    assignments = payload["queue_numbers"][str(visit_id)]
    assert {
        item["queue_tag"]: Decimal(item["service_price"]) for item in assignments
    } == {tag: price * 2 for tag, price in tags.items()}
    assert sum(Decimal(item["service_price"]) for item in assignments) == Decimal(
        payload["total_amount"]
    )
    rows = client.get(
        "/api/v1/registrar/queues/today", headers=headers, params={"date_str": day}
    )
    assert rows.status_code == 200
    lab_assignment = next(item for item in assignments if item["queue_tag"] == "lab")
    lab_row = next(
        row
        for bucket in rows.json()["queues"]
        for row in bucket["entries"]
        if row.get("daily_queue_id") == lab_assignment["queue_id"]
        and row.get("visit_id") == visit_id
    )
    assert lab_row.get("patient_birth_year") == 1988
    assert lab_row.get("address") == "SYNTHETIC lab address"


@pytest.mark.usefixtures("migrated_visit_confirmation_context")
@pytest.mark.parametrize("auto_approve", [False, True])
def test_same_day_all_free_ticket_follows_final_invoice(
    client, db_session, admin_user, test_patient, auto_approve, monkeypatch
):
    from unittest.mock import AsyncMock

    notify = AsyncMock(return_value=True)
    monkeypatch.setattr(
        cart_module.notification_sender_service,
        "send_all_free_request_notification",
        notify,
    )
    setting = (
        db_session.query(ClinicSettings)
        .filter_by(key="all_free_auto_approve")
        .one_or_none()
    )
    if setting is None:
        db_session.add(
            ClinicSettings(
                key="all_free_auto_approve", value=auto_approve, category="benefits"
            )
        )
    else:
        setting.value = auto_approve
    tag = "ecg"
    db_session.add(QueueResource(code=tag, queue_tag=tag, display_name="SYNTHETIC ECG"))
    service = Service(
        code="SYNTHETIC-ALL-FREE-TICKET",
        service_code="SYNTHETIC-ALL-FREE-TICKET",
        name="SYNTHETIC all free ticket",
        queue_tag=tag,
        price=Decimal("25000"),
        requires_doctor=False,
        is_consultation=False,
        active=True,
    )
    db_session.add(service)
    db_session.commit()
    visit = _visit(service.id)
    visit["visit_date"] = clinic_today(db_session).isoformat()
    visit["services"][0]["quantity"] = 2
    payload = _cart_payload(patient_id=test_patient.id, visits=[visit])
    payload.update(discount_mode="all_free", all_free=True)
    headers = _auth_headers(admin_user) | {
        "Idempotency-Key": f"synthetic-current-ticket-all-free-{auto_approve}"
    }
    response = client.post("/api/v1/registrar/cart", headers=headers, json=payload)
    assert response.status_code == 200, response.text
    result = response.json()
    [visit_id] = result["visit_ids"]
    allocation = (
        db_session.query(PaymentInvoiceVisit.visit_amount)
        .filter_by(invoice_id=result["invoice_id"], visit_id=visit_id)
        .scalar()
    )
    request = db_session.query(AllFreeRequest).filter_by(visit_id=visit_id).one()
    assert request.baseline_total == Decimal("50000")
    assert result["print_tickets"] == []
    if auto_approve:
        assert request.status == "approved"
        [ticket] = result["queue_numbers"][str(visit_id)]
        assert Decimal(ticket["service_price"]) == allocation == Decimal("0")
    else:
        assert request.status == "pending"
        assert not result["queue_numbers"].get(str(visit_id))
        assert allocation == Decimal("50000")
    counts = _counts(db_session, test_patient.id)
    replay = client.post("/api/v1/registrar/cart", headers=headers, json=payload)
    assert replay.status_code == 200, replay.text
    assert replay.json() == result
    assert _counts(db_session, test_patient.id) == counts

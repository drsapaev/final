from __future__ import annotations

from datetime import UTC, datetime, timedelta

from app.crud.message import message as message_crud
from app.models.message import Message
from app.schemas.message import MessageCreate


def test_create_persists_patient_id(db_session, test_patient, test_doctor_user):
    created = message_crud.create(
        db_session,
        sender_id=test_patient.id,
        obj_in=MessageCreate(
            recipient_id=test_doctor_user.id,
            content="Проверка patient_id",
            patient_id=test_patient.id,
        ),
    )

    persisted = db_session.query(Message).filter(Message.id == created.id).first()

    assert persisted is not None
    assert persisted.patient_id == test_patient.id
    assert persisted.sender_id == test_patient.id
    assert persisted.recipient_id == test_doctor_user.id


def test_conversations_group_both_directions_and_keep_previews_private(
    db_session, registrar_user, cardio_user, admin_user
):
    owner, first, second = registrar_user.id, cardio_user.id, admin_user.id
    start = datetime.now(UTC) - timedelta(minutes=5)
    db_session.add_all(
        [
            Message(
                sender_id=first,
                recipient_id=owner,
                content="SYNTHETIC-old",
                created_at=start,
            ),
            Message(
                sender_id=second,
                recipient_id=owner,
                message_type="image",
                created_at=start + timedelta(minutes=1),
            ),
            Message(
                sender_id=owner,
                recipient_id=first,
                content="SYNTHETIC-new",
                created_at=start + timedelta(minutes=2),
            ),
            Message(
                sender_id=second,
                recipient_id=first,
                content="SYNTHETIC-unrelated",
                created_at=start + timedelta(minutes=3),
            ),
        ]
    )
    db_session.flush()

    rows = message_crud.get_conversations_list(db_session, user_id=owner)

    assert [row["user_id"] for row in rows] == [first, second]
    assert [row["unread_count"] for row in rows] == [1, 1]
    assert rows[0]["last_message"] == "Сообщение (13 символов)"
    assert rows[1]["last_message"] == "🖼 Изображение"
    assert (
        message_crud.get_conversations_list(db_session, user_id=owner, skip=1, limit=1)
        == rows[1:]
    )

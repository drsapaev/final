from __future__ import annotations

from copy import deepcopy
from datetime import UTC, date, datetime, timedelta
from uuid import uuid4

from sqlalchemy import event

from app.models.derma_examination import DermaExamination
from app.models.derma_history import DermaHistoryEntry
from app.models.derma_procedure import DermaProcedure
from app.models.emr_v2 import EMRRecord
from app.models.visit import Visit
from app.services.derma_history_projection import resync_derma_history_for_visits

READ_MODEL_ORDER = (
    DermaHistoryEntry.entry_date.desc(),
    DermaHistoryEntry.created_at.desc(),
    DermaHistoryEntry.source.asc(),
    DermaHistoryEntry.record_id.desc(),
    DermaHistoryEntry.position.asc(),
)


def _suffix() -> str:
    return uuid4().hex[:10]


def _derma_emr_data(*, procedures: int = 2, with_exam: bool = True) -> dict:
    specialty_data: dict = {}
    if with_exam:
        specialty_data.update(
            {
                "skin_type": "combination",
                "skin_condition": "Чувствительная кожа",
                "treatment_plan": "Мягкий уход",
            }
        )
    if procedures:
        specialty_data["cosmetic_procedures"] = [
            {
                "procedure_date": date.today().isoformat(),
                "procedure_type": f"Процедура {index}",
                "area_treated": "Щёки",
            }
            for index in range(procedures)
        ]
    return {
        "specialty": "dermatology",
        "diagnosis": {"main": "Розацеа", "secondary": []},
        "specialty_data": specialty_data,
    }


def _entries(db_session, **filters) -> list[DermaHistoryEntry]:
    query = db_session.query(DermaHistoryEntry)
    for column, value in filters.items():
        query = query.filter(getattr(DermaHistoryEntry, column) == value)
    return query.order_by(*READ_MODEL_ORDER).all()


def _add_emr(db_session, *, visit, data, created_by, created_at=None):
    emr = EMRRecord(
        patient_id=visit.patient_id,
        visit_id=visit.id,
        version=1,
        status="draft",
        created_by=created_by,
        created_at=created_at or datetime.now(UTC),
        data=data,
    )
    db_session.add(emr)
    db_session.commit()
    db_session.refresh(emr)
    return emr


def _add_visit(db_session, *, patient, doctor, visit_date=None):
    visit = Visit(
        patient_id=patient.id,
        doctor_id=doctor.id,
        visit_date=visit_date or date.today(),
        status="open",
        source="desk",
        department="dermatology",
    )
    db_session.add(visit)
    db_session.commit()
    db_session.refresh(visit)
    return visit


class TestDermaHistoryReadModelProjection:
    """Issue #3506, шаг 1: производная таблица обслуживается автоматически.

    Ключевой инвариант: любая ORM-запись источников (ЭМК, legacy, визит) —
    независимо от пути (сервис, cutover, прямой db_session.add в тестах) —
    поддерживает derma_history_entries в той же транзакции.
    """

    def test_emr_flush_projects_entries(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today() - timedelta(days=5),
        )
        emr = _add_emr(
            db_session,
            visit=visit,
            data=_derma_emr_data(procedures=2, with_exam=True),
            created_by=admin_user.id,
        )

        exams = _entries(db_session, kind="examination", source="emr")
        procs = _entries(db_session, kind="procedure", source="emr")
        assert len(exams) == 1
        assert len(procs) == 2

        exam_entry = exams[0]
        assert exam_entry.record_id == emr.id
        assert exam_entry.position == 0
        assert exam_entry.patient_id == test_patient.id
        assert exam_entry.visit_id == visit.id
        assert exam_entry.doctor_id == test_doctor.id
        assert exam_entry.entry_date == date.today() - timedelta(days=5)
        assert exam_entry.payload["id"] == f"emr-{emr.id}"
        assert exam_entry.payload["source"] == "emr"
        assert exam_entry.payload["skin_type"] == "combination"
        assert exam_entry.payload["diagnosis"] == "Розацеа"
        # DERMAHIST-BE-002: draft provenance travels with the projected row.
        assert exam_entry.payload["emr_status"] == "draft"
        assert exam_entry.payload["is_signed"] is False
        assert exam_entry.payload["signed_at"] is None
        assert [p.payload["emr_status"] for p in procs] == ["draft", "draft"]

        # порядок внутри записи = порядок массива (position asc)
        assert [e.position for e in procs] == [0, 1]
        assert [e.payload["procedure_type"] for e in procs] == [
            "Процедура 0",
            "Процедура 1",
        ]

    def test_signed_provenance_and_stale_payload_enrichment(
        self, client, db_session, auth_headers, test_patient, test_doctor, admin_user
    ):
        """DERMAHIST-BE-002: история несёт провенанс подписи ЭМК.

        Свежая проекция пишет emr_status/is_signed/signed_at сразу, а
        строки, сохранённые до контракта (payload без ключей провенанса),
        обогащаются на чтении из живой ЭМК: черновик не может выглядеть
        подписанным, а подписанная запись — черновиком.
        """
        visit = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        emr = _add_emr(
            db_session,
            visit=visit,
            data=_derma_emr_data(procedures=1, with_exam=True),
            created_by=admin_user.id,
        )
        exam_id = f"emr-{emr.id}"
        proc_id = f"emr-{emr.id}-0"

        def read_history(path: str) -> dict:
            response = client.get(
                f"{path}?patient_id={test_patient.id}&page=1&size=50",
                headers=auth_headers,
            )
            assert response.status_code == 200
            return {item["id"]: item for item in response.json()["items"]}

        exams = read_history("/api/v1/derma/examinations")
        procs = read_history("/api/v1/derma/procedures")
        assert exams[exam_id]["emr_status"] == "draft"
        assert exams[exam_id]["is_signed"] is False
        assert exams[exam_id]["signed_at"] is None
        assert procs[proc_id]["is_signed"] is False

        # Pre-upgrade rows: the stored payload has no provenance keys.
        for kind in ("examination", "procedure"):
            for entry in _entries(
                db_session, kind=kind, source="emr", record_id=emr.id
            ):
                payload = dict(entry.payload)
                for key in ("emr_status", "is_signed", "signed_at"):
                    payload.pop(key, None)
                entry.payload = payload
        db_session.commit()

        stale = read_history("/api/v1/derma/examinations")
        assert stale[exam_id]["emr_status"] == "draft"
        assert stale[exam_id]["is_signed"] is False
        assert stale[exam_id]["signed_at"] is None

        signed_at = datetime.now(UTC).replace(microsecond=0)
        emr.status = "signed"
        emr.signed_at = signed_at
        db_session.commit()

        signed = read_history("/api/v1/derma/examinations")
        signed_procs = read_history("/api/v1/derma/procedures")
        assert signed[exam_id]["emr_status"] == "signed"
        assert signed[exam_id]["is_signed"] is True
        # SQLite can omit the UTC suffix when it reads the timestamp back.
        returned = datetime.fromisoformat(signed[exam_id]["signed_at"])
        assert returned.replace(tzinfo=None) == signed_at.replace(tzinfo=None)
        assert signed_procs[proc_id]["emr_status"] == "signed"
        assert signed_procs[proc_id]["is_signed"] is True

        # A stored "signed" payload never overrides a live draft source:
        # the read-time overlay is authoritative in both directions.
        forged_visit = _add_visit(
            db_session, patient=test_patient, doctor=test_doctor
        )
        forged_emr = _add_emr(
            db_session,
            visit=forged_visit,
            data=_derma_emr_data(procedures=0, with_exam=True),
            created_by=admin_user.id,
        )
        forged_id = f"emr-{forged_emr.id}"
        (forged_entry,) = _entries(
            db_session, kind="examination", source="emr", record_id=forged_emr.id
        )
        forged_entry.payload = {
            **forged_entry.payload,
            "emr_status": "signed",
            "is_signed": True,
            "signed_at": signed_at.isoformat(),
        }
        db_session.commit()

        corrected = read_history("/api/v1/derma/examinations")
        assert corrected[forged_id]["emr_status"] == "draft"
        assert corrected[forged_id]["is_signed"] is False
        assert corrected[forged_id]["signed_at"] is None

    def test_non_derma_and_empty_emr_project_nothing(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        visit_cardio = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        _add_emr(
            db_session,
            visit=visit_cardio,
            data={
                "specialty": "cardiology",
                "diagnosis": {"main": "Гипертония"},
                "specialty_data": {"skin_type": "combination"},
            },
            created_by=admin_user.id,
        )
        visit_empty = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        _add_emr(
            db_session,
            visit=visit_empty,
            data={
                "specialty": "dermatology",
                "specialty_data": {},  # пустой каркас — не история
            },
            created_by=admin_user.id,
        )
        assert _entries(db_session) == []

    def test_emr_update_replaces_entries_without_duplicates(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        visit = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        emr = _add_emr(
            db_session,
            visit=visit,
            data=_derma_emr_data(procedures=1, with_exam=True),
            created_by=admin_user.id,
        )
        assert len(_entries(db_session, kind="procedure", source="emr")) == 1

        emr.data = _derma_emr_data(procedures=3, with_exam=True)
        db_session.commit()

        assert len(_entries(db_session, kind="examination", source="emr")) == 1
        procs = _entries(db_session, kind="procedure", source="emr")
        assert len(procs) == 3
        assert [e.position for e in procs] == [0, 1, 2]
        # уникальная идентичность (kind, source, record_id, position) держится
        identities = {
            (e.kind, e.source, e.record_id, e.position)
            for e in procs + _entries(db_session)
        }
        assert len(identities) == 4

    def test_emr_deactivation_removes_entries(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        visit = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        emr = _add_emr(
            db_session,
            visit=visit,
            data=_derma_emr_data(),
            created_by=admin_user.id,
        )
        assert _entries(db_session, record_id=emr.id, source="emr")

        emr.is_active = False
        db_session.commit()
        assert _entries(db_session, record_id=emr.id, source="emr") == []

    def test_legacy_rows_project_and_delete(
        self, db_session, test_patient, test_doctor
    ):
        exam = DermaExamination(
            patient_id=test_patient.id,
            visit_id=None,
            doctor_id=test_doctor.id,
            examination_date=date.today() - timedelta(days=10),
            skin_type="dry",
            skin_condition="Шелушение",
        )
        proc = DermaProcedure(
            patient_id=test_patient.id,
            visit_id=None,
            doctor_id=test_doctor.id,
            procedure_date=date.today() - timedelta(days=9),
            procedure_type="Чистка",
        )
        db_session.add_all([exam, proc])
        db_session.commit()
        db_session.refresh(exam)
        db_session.refresh(proc)

        exam_entries = _entries(db_session, kind="examination", source="legacy")
        proc_entries = _entries(db_session, kind="procedure", source="legacy")
        assert len(exam_entries) == 1
        assert len(proc_entries) == 1
        assert exam_entries[0].record_id == exam.id
        assert exam_entries[0].payload["id"] == exam.id
        assert exam_entries[0].payload["source"] == "legacy"
        assert proc_entries[0].record_id == proc.id

        db_session.delete(proc)
        db_session.commit()
        assert _entries(db_session, kind="procedure", source="legacy") == []
        assert len(_entries(db_session, kind="examination", source="legacy")) == 1

    def test_visit_date_change_reprojects_entries(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today(),
        )
        _add_emr(
            db_session,
            visit=visit,
            data=_derma_emr_data(procedures=0, with_exam=True),
            created_by=admin_user.id,
        )
        assert _entries(db_session, kind="examination")[0].entry_date == date.today()

        visit.visit_date = date.today() + timedelta(days=30)
        db_session.commit()
        assert _entries(db_session, kind="examination")[
            0
        ].entry_date == date.today() + timedelta(days=30)

    def test_scoped_resync_restores_historical_localization(
        self, client, db_session, auth_headers, test_patient, test_doctor, admin_user
    ):
        target_visit = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        other_visit = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        emrs = []
        for visit, description in (
            (target_visit, "Участок осмотра A"),
            (other_visit, "Участок осмотра B"),
        ):
            data = _derma_emr_data(procedures=1)
            data["specialty_data"]["localization"] = {"description": description}
            emrs.append(
                _add_emr(db_session, visit=visit, data=data, created_by=admin_user.id)
            )
        target, other = emrs
        target_key = f"emr-{target.id}"
        other_key = f"emr-{other.id}"
        original = (deepcopy(target.data), target.status, target.version, target.updated_at)
        legacy = DermaExamination(
            patient_id=test_patient.id,
            doctor_id=test_doctor.id,
            examination_date=date.today() - timedelta(days=10),
            skin_type="dry",
        )
        db_session.add(legacy)
        db_session.commit()
        legacy_id = legacy.id

        def read_history():
            response = client.get(
                "/api/v1/derma/examinations",
                params={"patient_id": test_patient.id, "page": 1, "size": 50},
                headers=auth_headers,
            )
            assert response.status_code == 200
            rows = response.json()["items"]
            assert len(rows) == 3
            return {row["id"]: row for row in rows}

        fresh = read_history()
        assert fresh[target_key]["localization"] == "Участок осмотра A"
        assert fresh[other_key]["localization"] == "Участок осмотра B"
        assert fresh[legacy_id]["source"] == "legacy"
        assert fresh[legacy_id]["localization"] is None

        # Simulate stored pre-upgrade payloads while keeping their source EMRs.
        for record in emrs:
            (entry,) = _entries(
                db_session, kind="examination", source="emr", record_id=record.id
            )
            old_payload = dict(entry.payload)
            del old_payload["localization"]
            entry.payload = old_payload
        db_session.commit()

        stale = read_history()
        assert stale[target_key]["localization"] is None
        assert stale[other_key]["localization"] is None
        counts = {"visits": 1, "emr_records": 1, "entries": 2}
        assert resync_derma_history_for_visits(db_session, [target_visit.id]) == counts
        db_session.rollback()
        assert read_history() == stale

        assert resync_derma_history_for_visits(db_session, [target_visit.id]) == counts
        db_session.commit()
        restored = read_history()
        # SQLite can omit the UTC suffix when it reads the timestamp back.
        before_created = datetime.fromisoformat(fresh[target_key]["created_at"])
        after_created = datetime.fromisoformat(restored[target_key]["created_at"])
        assert before_created.replace(tzinfo=before_created.tzinfo or UTC) == (
            after_created.replace(tzinfo=after_created.tzinfo or UTC)
        )
        assert restored == {
            **stale,
            target_key: {
                **fresh[target_key],
                "created_at": restored[target_key]["created_at"],
            },
        }

        assert resync_derma_history_for_visits(db_session, [target_visit.id]) == counts
        db_session.commit()
        assert read_history() == restored
        db_session.refresh(target)
        assert (target.data, target.status, target.version, target.updated_at) == original

    def test_read_model_order_matches_endpoint(
        self, client, db_session, auth_headers, test_patient, test_doctor, admin_user
    ):
        """Паритет-пин контракта порядка (основа переключения PR 2).

        Выборка read model с каноническим ORDER BY обязана совпадать с
        фактическим порядком живого эндпоинта (in-memory мерж #3494):
        newest-first, при равенстве (date, created_at) EMR раньше legacy,
        внутри источника — порядок выборки, позиции числовые.
        """
        same_day = date.today() - timedelta(days=3)
        same_created = datetime.now(UTC) - timedelta(days=3)

        visit_emr = _add_visit(
            db_session, patient=test_patient, doctor=test_doctor, visit_date=same_day
        )
        emr = _add_emr(
            db_session,
            visit=visit_emr,
            data=_derma_emr_data(procedures=2, with_exam=True),
            created_by=admin_user.id,
            created_at=same_created,
        )
        legacy_same_day = DermaExamination(
            patient_id=test_patient.id,
            doctor_id=test_doctor.id,
            examination_date=same_day,
            skin_type="oily",
            created_at=same_created.replace(tzinfo=None),
        )
        legacy_older = DermaExamination(
            patient_id=test_patient.id,
            doctor_id=test_doctor.id,
            examination_date=date.today() - timedelta(days=30),
            skin_type="dry",
        )
        db_session.add_all([legacy_same_day, legacy_older])
        db_session.commit()

        for kind, path in (
            ("examination", "/api/v1/derma/examinations"),
            ("procedure", "/api/v1/derma/procedures"),
        ):
            response = client.get(
                f"{path}?patient_id={test_patient.id}&page=1&size=50",
                headers=auth_headers,
            )
            assert response.status_code == 200
            endpoint_ids = [item["id"] for item in response.json()["items"]]
            read_model_ids = [
                entry.payload["id"] for entry in _entries(db_session, kind=kind)
            ]
            assert read_model_ids == endpoint_ids

        # тай-брейк равенства дат: EMR раньше legacy
        exam_ids = [
            entry.payload["id"] for entry in _entries(db_session, kind="examination")
        ]
        assert exam_ids.index(f"emr-{emr.id}") < exam_ids.index(legacy_same_day.id)
        # процедуры записи идут в порядке массива
        proc_ids = [
            entry.payload["id"] for entry in _entries(db_session, kind="procedure")
        ]
        assert proc_ids == [f"emr-{emr.id}-0", f"emr-{emr.id}-1"]

    def test_505_records_project_completely(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Перенос регрессионного пина полноты #3494 на read model."""
        records_count = 505
        visits = [
            Visit(
                patient_id=test_patient.id,
                doctor_id=test_doctor.id,
                visit_date=date.today() - timedelta(days=offset),
                status="open",
                source="desk",
                department="dermatology",
            )
            for offset in range(records_count)
        ]
        db_session.add_all(visits)
        db_session.flush()
        emr_rows = [
            EMRRecord(
                patient_id=test_patient.id,
                visit_id=visit.id,
                version=1,
                status="draft",
                created_by=admin_user.id,
                data={
                    "specialty": "dermatology",
                    "diagnosis": {"main": "Розацеа"},
                    "specialty_data": {
                        "skin_type": "combination",
                        "cosmetic_procedures": [
                            {
                                "procedure_date": (
                                    date.today() - timedelta(days=offset)
                                ).isoformat(),
                                "procedure_type": f"Процедура {offset}",
                            }
                        ],
                    },
                },
            )
            for offset, visit in enumerate(visits)
        ]
        db_session.add_all(emr_rows)
        db_session.commit()

        exams = _entries(db_session, kind="examination", source="emr")
        procs = _entries(db_session, kind="procedure", source="emr")
        assert len(exams) == records_count
        assert len(procs) == records_count
        # newest first, старейшие записи доступны (бывший cap 500 превышен)
        assert exams[0].entry_date == date.today()
        assert exams[-1].entry_date == date.today() - timedelta(days=504)
        assert procs[-1].payload["procedure_type"] == "Процедура 504"

    def test_endpoint_statement_count_is_constant_across_pages(
        self, client, db_session, auth_headers, test_patient, test_doctor, admin_user
    ):
        """Issue #3506, шаг 2: пин постоянства ЧИСЛА SQL-выражений на страницу.

        Бывший in-memory путь читал ВСЕ строки обоих источников на каждый
        запрос страницы (P2 ретро-ревью #3494). Read model обслуживает
        страницу фиксированным числом SQL-выражений (COUNT + срез) —
        счётчик выражений на соединении одинаков для каждой страницы.

        ВАЖНО (review follow-up, owner fact-check a6cbef): этот пин — про
        ЧИСЛО ВЫРАЖЕНИЙ, не про объём чтения индексных записей/страниц.
        COUNT сканирует индексный диапазон скоупинга, OFFSET проходит
        (page-1)*size+size записей — фактический объём чтения растёт с
        глубиной страницы линейно. Инструмент замера —
        scripts/bench_derma_history_read_model.py (свитч глубины + PG
        EXPLAIN (ANALYZE, BUFFERS) протокол); строгий инвариант без роста
        требует keyset-пагинации — задокументированный follow-up.
        """
        from sqlalchemy import event as sa_event

        records_count = 45  # 3 страницы по size=20
        visits = [
            Visit(
                patient_id=test_patient.id,
                doctor_id=test_doctor.id,
                visit_date=date.today() - timedelta(days=offset),
                status="open",
                source="desk",
                department="dermatology",
            )
            for offset in range(records_count)
        ]
        db_session.add_all(visits)
        db_session.flush()
        db_session.add_all(
            [
                EMRRecord(
                    patient_id=test_patient.id,
                    visit_id=visit.id,
                    version=1,
                    status="draft",
                    created_by=admin_user.id,
                    data={
                        "specialty": "dermatology",
                        "diagnosis": {"main": "Розацеа"},
                        "specialty_data": {"skin_type": "combination"},
                    },
                )
                for visit in visits
            ]
        )
        db_session.commit()

        connection = db_session.get_bind()

        def _counted_get(page: int) -> tuple[int, int]:
            counter = {"n": 0}

            def _count(*_args, **_kwargs) -> None:
                counter["n"] += 1

            sa_event.listen(connection, "before_cursor_execute", _count)
            try:
                response = client.get(
                    f"/api/v1/derma/examinations?patient_id={test_patient.id}"
                    f"&page={page}&size=20",
                    headers=auth_headers,
                )
            finally:
                sa_event.remove(connection, "before_cursor_execute", _count)
            assert response.status_code == 200
            return counter["n"], response.json()["total"]

        # прогрев: разовая загрузка пользователя в сессию (не относится к
        # глубине истории) не должна попадать в замер
        warm = client.get(
            f"/api/v1/derma/examinations?patient_id={test_patient.id}"
            "&page=1&size=20",
            headers=auth_headers,
        )
        assert warm.status_code == 200

        counts = []
        for page in (1, 2, 3):
            statements, total = _counted_get(page)
            assert total == records_count
            counts.append(statements)
        assert counts[0] == counts[1] == counts[2], counts


class TestAfterFlushJointState:
    """Review follow-up (owner fact-check раунда a6cbef): совместный flush.

    SQLAlchemy допускает Core DML в after_flush, но предупреждает об
    ORM-загрузках внутри события: внутреннее состояние сессии ещё не
    приведено (identity map в flux). Эти пины покрывают совместные
    flush'ы Visit + EMRRecord — пути, где листенер обязан видеть
    согласованное состояние обоих источников.
    """

    def test_approval_flush_does_not_read_emr(self, db_session, test_patient, test_doctor, admin_user):
        visit = _add_visit(db_session, patient=test_patient, doctor=test_doctor)
        _add_emr(
            db_session, visit=visit, data=_derma_emr_data(), created_by=admin_user.id,
        )
        clinical_reads = []

        def record_select(conn, cursor, statement, parameters, context, executemany):
            normalized = statement.lstrip().lower()
            if normalized.startswith("select") and "emr_records" in normalized:
                clinical_reads.append(True)

        connection = db_session.connection()
        event.listen(connection, "before_cursor_execute", record_select)
        try:
            visit.approval_status = "approved"
            db_session.flush()
        finally:
            event.remove(connection, "before_cursor_execute", record_select)

        assert not clinical_reads

    def test_joint_create_visit_and_emr_single_flush(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Новый Visit и новая дерма-ЭМК в одной транзакции (flush визита,
        затем flush ЭМК, один commit): проекция берёт visit_date/doctor_id
        этой же транзакции, visit из identity map сессии."""
        visit = Visit(
            patient_id=test_patient.id,
            doctor_id=test_doctor.id,
            visit_date=date.today() - timedelta(days=7),
            status="open",
            source="desk",
            department="dermatology",
        )
        db_session.add(visit)
        db_session.flush()
        emr = EMRRecord(
            patient_id=test_patient.id,
            visit_id=visit.id,
            version=1,
            status="draft",
            created_by=admin_user.id,
            data=_derma_emr_data(procedures=1, with_exam=True),
        )
        db_session.add(emr)
        db_session.commit()

        exams = _entries(db_session, kind="examination", source="emr")
        assert len(exams) == 1
        assert exams[0].record_id == emr.id
        assert exams[0].entry_date == date.today() - timedelta(days=7)
        assert exams[0].doctor_id == test_doctor.id

    def test_visit_update_with_emr_create_single_flush(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Visit A (дата меняется, ЭМК уже спроектирована) + ПЕРВАЯ ЭМК
        визита B в одном flush: оба пути листенера (session.new и выборка
        по затронутому визиту) отрабатывают согласованно — без дублей,
        каждая запись со своей датой визита."""
        visit_a = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today(),
        )
        first = _add_emr(
            db_session,
            visit=visit_a,
            data=_derma_emr_data(procedures=0, with_exam=True),
            created_by=admin_user.id,
        )
        visit_b = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today() - timedelta(days=40),
        )
        assert len(_entries(db_session, kind="examination", source="emr")) == 1

        new_date = date.today() + timedelta(days=30)
        visit_a.visit_date = new_date
        second = EMRRecord(
            patient_id=test_patient.id,
            visit_id=visit_b.id,
            version=1,
            status="draft",
            created_by=admin_user.id,
            data=_derma_emr_data(procedures=1, with_exam=True),
        )
        db_session.add(second)
        db_session.commit()

        exams = _entries(db_session, kind="examination", source="emr")
        assert sorted(e.record_id for e in exams) == sorted([first.id, second.id])
        by_record = {e.record_id: e for e in exams}
        assert by_record[first.id].entry_date == new_date
        assert by_record[second.id].entry_date == date.today() - timedelta(days=40)
        assert {e.doctor_id for e in exams} == {test_doctor.id}
        procs = _entries(db_session, kind="procedure", source="emr")
        assert [e.record_id for e in procs] == [second.id]

    def test_first_emr_for_updated_visit_single_flush(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Острейший identity-map сценарий: визит БЕЗ ЭМК меняет дату и в ТОМ
        ЖЕ flush получает свою первую ЭМК. ORM-выборка листенера по
        затронутому визиту возвращает только что вставленную строку при
        объекте ещё в session.new — проекция обязана видеть новую дату."""
        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today(),
        )
        new_date = date.today() - timedelta(days=55)
        visit.visit_date = new_date
        emr = EMRRecord(
            patient_id=test_patient.id,
            visit_id=visit.id,
            version=1,
            status="draft",
            created_by=admin_user.id,
            data=_derma_emr_data(procedures=1, with_exam=True),
        )
        db_session.add(emr)
        db_session.commit()

        exams = _entries(db_session, kind="examination", source="emr")
        procs = _entries(db_session, kind="procedure", source="emr")
        assert [e.record_id for e in exams] == [emr.id]
        # осмотр — новая дата визита из этого же flush'а; процедура —
        # собственный procedure_date (контракт проекции)
        assert exams[0].entry_date == new_date
        assert [p.entry_date for p in procs] == [date.today()]

    def test_visit_update_with_emr_update_single_flush(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Visit.visit_date + EMR.data меняются в одном flush: полная
        замена строк без дублей (уникальная идентичность держится)."""
        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today(),
        )
        emr = _add_emr(
            db_session,
            visit=visit,
            data=_derma_emr_data(procedures=1, with_exam=True),
            created_by=admin_user.id,
        )

        new_date = date.today() - timedelta(days=99)
        visit.visit_date = new_date
        emr.data = _derma_emr_data(procedures=3, with_exam=True)
        db_session.commit()

        exams = _entries(db_session, kind="examination", source="emr")
        procs = _entries(db_session, kind="procedure", source="emr")
        assert len(exams) == 1 and exams[0].record_id == emr.id
        assert len(procs) == 3
        # осмотр берёт дату визита (новую), процедуры — собственный
        # procedure_date из specialty_data (контракт проекции)
        assert exams[0].entry_date == new_date
        assert {p.entry_date for p in procs} == {
            date.fromisoformat(entry["procedure_date"][:10])
            for entry in emr.data["specialty_data"]["cosmetic_procedures"]
        }
        identities = {
            (e.kind, e.source, e.record_id, e.position) for e in exams + procs
        }
        assert len(identities) == 4

    def test_visit_doctor_change_reprojects_doctor_id(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Смена врача визита A (ЭМК спроектирована) в одном flush с созданием
        первой ЭМК визита B: doctor_id репроектируется для записей A."""
        from app.models.clinic import Doctor
        from app.models.user import User

        other_user = User(
            username=f"derma_joint_{_suffix()}",
            email=f"derma_joint_{_suffix()}@test.com",
            full_name="Joint Flush Doctor",
            role="Doctor",
            is_active=True,
            hashed_password="x-not-a-real-hash",
        )
        db_session.add(other_user)
        db_session.flush()
        other_doctor = Doctor(
            user_id=other_user.id, specialty="Дерматология", active=True
        )
        db_session.add(other_doctor)
        db_session.commit()

        visit_a = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today(),
        )
        first = _add_emr(
            db_session,
            visit=visit_a,
            data=_derma_emr_data(procedures=0, with_exam=True),
            created_by=admin_user.id,
        )
        visit_b = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
            visit_date=date.today(),
        )
        assert _entries(db_session, kind="examination")[0].doctor_id == (test_doctor.id)

        visit_a.doctor_id = other_doctor.id
        second = EMRRecord(
            patient_id=test_patient.id,
            visit_id=visit_b.id,
            version=1,
            status="draft",
            created_by=admin_user.id,
            data=_derma_emr_data(procedures=0, with_exam=True),
        )
        db_session.add(second)
        db_session.commit()

        exams = _entries(db_session, kind="examination", source="emr")
        assert sorted(e.record_id for e in exams) == sorted([first.id, second.id])
        by_record = {e.record_id: e for e in exams}
        assert by_record[first.id].doctor_id == other_doctor.id
        assert by_record[second.id].doctor_id == test_doctor.id


class TestDermaP3PhaseCSingleKeyContract:
    """Решение P3 по реконсиляции #3490/#3491, Phase C: единственный ключ
    записи косметологических процедур дермы —
    specialty_data.cosmetic_procedures. Phase A (#3508) временно читала
    legacy-ключ specialty_data.procedures как READ-alias; Phase C алиас
    удалила: проекция читает только канонический ключ, а граница записи
    (emr_contract.normalize_emr_data) переносит валидные legacy-записи
    клиента в канонический ключ и снимает сам ключ. Гарантией того, что
    под legacy-ключом не осталось клинических данных в активных записях,
    служит Phase B verify-gate (scripts/audit_derma_legacy_procedures.py);
    тесты ниже пинят поведение кода после Phase C."""

    @staticmethod
    def _both_keys_data() -> dict:
        return {
            "specialty": "dermatology",
            "diagnosis": {"main": "Розацеа", "secondary": []},
            "specialty_data": {
                "skin_type": "combination",
                "cosmetic_procedures": [
                    {
                        "procedure_date": date.today().isoformat(),
                        "procedure_type": "Каноническая процедура",
                        "area_treated": "Щёки",
                    },
                    {
                        "procedure_date": date.today().isoformat(),
                        "procedure_type": "Вторая каноническая",
                        "area_treated": "Лоб",
                    },
                ],
                "procedures": [
                    {
                        "procedure_date": date.today().isoformat(),
                        "procedure_type": "Legacy процедура",
                        "area_treated": "Подбородок",
                    },
                    {
                        "procedure_date": date.today().isoformat(),
                        "procedure_type": "Вторая legacy",
                        "area_treated": "Шея",
                    },
                ],
            },
        }

    def test_p3c_projection_reads_only_canonical_key(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Запись с ОБОИМИ ключами (внешняя правка мимо границы записи):
        проекция даёт строки только canonical-ключа — никаких
        emr-<rid>-legacy-* id и никаких смещённых позиций."""
        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
        )
        emr = _add_emr(
            db_session,
            visit=visit,
            data=self._both_keys_data(),
            created_by=admin_user.id,
        )

        procs = _entries(db_session, kind="procedure", source="emr")
        assert len(procs) == 2
        assert sorted(e.payload["id"] for e in procs) == sorted(
            [f"emr-{emr.id}-0", f"emr-{emr.id}-1"]
        )
        assert sorted(e.position for e in procs) == [0, 1]
        assert all(e.record_id == emr.id for e in procs)
        assert not any("-legacy-" in e.payload["id"] for e in procs)
        assert sorted(e.payload["procedure_type"] for e in procs) == sorted(
            ["Каноническая процедура", "Вторая каноническая"]
        )

    def test_p3c_legacy_only_record_not_projected(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Legacy-only запись (внешняя правка) невидима проекции — и через
        flush (listener), и через rebuild_derma_history_entries. Именно
        поэтому Phase C мержится строго после Phase B verify-gate: данных
        под legacy-ключом в активных записях быть не должно."""
        from app.services.derma_history_projection import (
            rebuild_derma_history_entries,
        )

        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
        )
        emr = _add_emr(
            db_session,
            visit=visit,
            data={
                "specialty": "dermatology",
                "diagnosis": {"main": "Розацеа", "secondary": []},
                "specialty_data": {
                    "procedures": [
                        {
                            "procedure_date": date.today().isoformat(),
                            "procedure_type": "Только legacy ключ",
                            "area_treated": "Щёки",
                        }
                    ]
                },
            },
            created_by=admin_user.id,
        )

        assert (
            _entries(db_session, kind="procedure", source="emr", record_id=emr.id) == []
        )

        db_session.query(DermaHistoryEntry).delete()
        db_session.commit()
        rebuild_derma_history_entries(db_session.connection())
        # скоупинг по записи: чужие строки других тестов не входят в проверку
        assert (
            _entries(db_session, kind="procedure", source="emr", record_id=emr.id) == []
        )
        assert not any(
            "-legacy-" in e.payload["id"]
            for e in _entries(db_session, kind="procedure", source="emr")
        )

    def test_p3c_rebuild_drops_previously_projected_alias_rows(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Runbook-переход: строки, спроецированные ДО Phase C с
        legacy-позициями, удаляются полным пересчётом (projection больше
        их не производит — паритет по построению)."""
        from app.services.derma_history_projection import (
            rebuild_derma_history_entries,
        )

        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
        )
        emr = _add_emr(
            db_session,
            visit=visit,
            data=self._both_keys_data(),
            created_by=admin_user.id,
        )
        # «старая» alias-строка, как её спроецировала бы Phase A
        db_session.add(
            DermaHistoryEntry(
                kind="procedure",
                source="emr",
                record_id=emr.id,
                position=2,
                patient_id=emr.patient_id,
                visit_id=emr.visit_id,
                entry_date=date.today(),
                created_at=emr.created_at,
                payload={
                    "id": f"emr-{emr.id}-legacy-0",
                    "procedure_type": "Legacy процедура",
                },
            )
        )
        db_session.commit()
        assert (
            len(_entries(db_session, kind="procedure", source="emr", record_id=emr.id))
            == 3
        )

        counts = rebuild_derma_history_entries(db_session.connection())
        assert counts["emr_entries"] >= 2  # глобальный счётчик: могут быть
        # строки других тестов; предметная проверка — скоуп по записи ниже
        procs = _entries(db_session, kind="procedure", source="emr", record_id=emr.id)
        assert sorted(e.position for e in procs) == [0, 1]
        assert not any("-legacy-" in e.payload["id"] for e in procs)

    def test_p3c_write_boundary_merges_legacy_key_into_canonical(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Граница записи (emr_contract.normalize_emr_data): сохранение
        через ПРОДАКШН-путь emr_v2_service.save с legacy-ключом переносит
        записи в канонический ключ и снимает ключ — данные не теряются и
        не остаются невидимыми; read model проецирует перенесённые записи
        каноническими id/позициями."""
        from app.services.emr_v2_service import emr_v2_service

        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
        )
        legacy_entry = {
            "procedure_date": date.today().isoformat(),
            "procedure_type": "Запись из старого клиента",
            "area_treated": "Шея",
        }
        emr = emr_v2_service.save(
            db_session,
            visit_id=visit.id,
            data=self._both_keys_data()
            | {
                "specialty_data": {
                    "cosmetic_procedures": [
                        self._both_keys_data()["specialty_data"]["cosmetic_procedures"][
                            0
                        ]
                    ],
                    "procedures": [legacy_entry],
                }
            },
            user_id=admin_user.id,
            row_version=0,
        )
        db_session.refresh(emr)
        specialty_data = emr.data["specialty_data"]
        assert "procedures" not in specialty_data
        assert specialty_data["cosmetic_procedures"] == [
            self._both_keys_data()["specialty_data"]["cosmetic_procedures"][0],
            legacy_entry,
        ]

        procs = _entries(db_session, kind="procedure", source="emr")
        assert len(procs) == 2
        assert sorted(e.position for e in procs) == [0, 1]
        assert not any("-legacy-" in e.payload["id"] for e in procs)
        assert any(
            e.payload["procedure_type"] == "Запись из старого клиента" for e in procs
        )

    def test_p3c_position_contract_single_key(
        self, db_session, test_patient, test_doctor, admin_user
    ):
        """Контракт position (review P2, round-3) в одноключевой проекции:
        position — стабильная позиция в ИСХОДНОМ массиве
        cosmetic_procedures, invalid-записи не перенумеровывают соседей:
        [valid, invalid, valid] → positions {0, 2}, id emr-<rid>-{0,2}."""
        visit = _add_visit(
            db_session,
            patient=test_patient,
            doctor=test_doctor,
        )
        emr = _add_emr(
            db_session,
            visit=visit,
            data={
                "specialty": "dermatology",
                "diagnosis": {"main": "Розацеа", "secondary": []},
                "specialty_data": {
                    "cosmetic_procedures": [
                        {
                            "procedure_date": date.today().isoformat(),
                            "procedure_type": "Каноническая первая",
                            "area_treated": "Щёки",
                        },
                        {
                            "procedure_date": date.today().isoformat(),
                            # invalid: пустой procedure_type → строка не
                            # проецируется, позиция 1 НЕ переиспользуется
                            "procedure_type": "   ",
                            "area_treated": "Лоб",
                        },
                        {
                            "procedure_date": date.today().isoformat(),
                            "procedure_type": "Каноническая третья",
                            "area_treated": "Нос",
                        },
                    ],
                },
            },
            created_by=admin_user.id,
        )

        procs = _entries(db_session, kind="procedure", source="emr")
        assert len(procs) == 2
        by_id = {e.payload["id"]: e for e in procs}
        assert sorted(by_id) == sorted([f"emr-{emr.id}-0", f"emr-{emr.id}-2"])
        assert by_id[f"emr-{emr.id}-0"].position == 0
        assert by_id[f"emr-{emr.id}-2"].position == 2
        assert len({e.position for e in procs}) == 2
        assert all(e.record_id == emr.id for e in procs)

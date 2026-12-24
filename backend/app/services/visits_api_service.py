"""Service layer for visits endpoints."""

from __future__ import annotations

import os
from datetime import UTC, date, datetime, timedelta
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import MetaData, Table, or_, select, text

_REFLECTED_META = MetaData()
from sqlalchemy.orm import Session

from app.core.audit import extract_model_changes
from app.models.visit import Visit
from app.repositories.visits_api_repository import VisitsApiRepository
from app.services.encounter_creation import EncounterCreationError
from app.services.service_mapping import normalize_service_code
from app.services.visit_state_checks import visit_reschedule_conflict

# PR-1 (Codex round 11+13, P1): shared lease-coordination refusal detail
# (mirrors the reschedule routes' constant in app/api/v1/endpoints/visits.py).
# Round 14: the literal lives in app/tasks/lease.py as
# REMINDER_IN_PROGRESS_DETAIL — one source of truth for every
# lease-coordinated path.
from app.tasks.lease import REMINDER_IN_PROGRESS_DETAIL as _REMINDER_IN_PROGRESS

# Round 14, P1: the conditional UPDATE can lose the race to a concurrent
# schedule change (generation moved on) — a distinct condition from an
# in-flight delivery.
_SCHEDULE_MOVED_DETAIL = "Visit schedule was modified concurrently; refresh and retry"


class VisitsApiService:
    """Handles visit listing, creation, status and reschedule flows."""

    def __init__(
        self,
        db: Session,
        repository: VisitsApiRepository | None = None,
    ):
        self.repository = repository or VisitsApiRepository(db)

    # Process-level reflection cache (perf P0 2026-09-03): a fresh
    # MetaData() per call made EVERY request re-reflect the schema — dozens
    # of pg_catalog roundtrips (~25s on the remote Supabase per visit/lab
    # create). One shared MetaData reflects each table exactly once; later
    # Table(...) calls return the cached reflection without I/O.
    def _visits(self) -> Table:
        return Table(
            "visits", _REFLECTED_META, autoload_with=self.repository.get_bind()
        )

    def _vservices(self) -> Table:
        return Table(
            "visit_services", _REFLECTED_META, autoload_with=self.repository.get_bind()
        )

    def _patients(self) -> Table:
        return Table(
            "patients", _REFLECTED_META, autoload_with=self.repository.get_bind()
        )

    def _doctors(self) -> Table:
        return Table(
            "doctors", _REFLECTED_META, autoload_with=self.repository.get_bind()
        )

    def _users(self) -> Table:
        return Table("users", _REFLECTED_META, autoload_with=self.repository.get_bind())

    def _update_queue_entries_for_visit_owner(
        self,
        *,
        visit_id: int,
        patient_id: int | None,
        status_value: str,
    ) -> None:
        if patient_id is None:
            return

        self.repository.execute(
            text(
                """
                UPDATE queue_entries
                SET status = :status_value
                WHERE visit_id = :visit_id
                  AND patient_id = :patient_id
                """
            ),
            {
                "status_value": status_value,
                "visit_id": visit_id,
                "patient_id": patient_id,
            },
        )

    def list_visits(
        self,
        *,
        patient_id: int | None,
        doctor_id: int | None,
        status_q: str | None,
        planned: date | None,
        limit: int,
        offset: int,
    ) -> list[dict[str, Any]]:
        table = self._visits()
        stmt = select(table)
        if patient_id is not None:
            stmt = stmt.where(table.c.patient_id == patient_id)
        if doctor_id is not None:
            stmt = stmt.where(table.c.doctor_id == doctor_id)
        if status_q:
            stmt = stmt.where(table.c.status == status_q)
        if planned is not None:
            if "visit_date" in table.c:
                stmt = stmt.where(table.c.visit_date == planned)
            elif "planned_date" in table.c:
                stmt = stmt.where(table.c.planned_date == planned)
            else:
                return []
        stmt = stmt.order_by(table.c.id.desc()).limit(limit).offset(offset)
        rows = self.repository.execute(stmt).mappings().all()
        return [dict(row) for row in rows]

    def create_visit(
        self,
        *,
        request,
        payload,
        current_user,
    ) -> dict[str, Any]:
        try:
            return self._create_visit(
                request=request, payload=payload, current_user=current_user
            )
        except EncounterCreationError as exc:
            self.repository.rollback()
            raise HTTPException(
                status_code=422, detail="Пациент недоступен для оформления визита"
            ) from exc
        except Exception:
            # Encounter, Visit and audit are one unit, even if an insert or
            # the audit write fails after encounter allocation.
            self.repository.rollback()
            raise

    def _create_visit(
        self,
        *,
        request,
        payload,
        current_user,
    ) -> dict[str, Any]:
        use_crud = os.getenv("USE_CRUD_VISITS", "false").lower() == "true"

        if use_crud:
            visit = self.repository.create_visit_via_crud(
                patient_id=payload.patient_id,
                doctor_id=payload.doctor_id,
                visit_date=payload.planned_date,
                notes=payload.notes,
                source=payload.source,
            )

            _, new_data = extract_model_changes(None, visit)
            self.repository.log_critical_change(
                user_id=getattr(current_user, "id", None) or 0,
                action="CREATE",
                table_name="visits",
                row_id=visit.id,
                old_data=None,
                new_data=new_data,
                request=request,
                description=f"Создан визит ID={visit.id}",
            )
            self.repository.commit()

            return {
                "id": visit.id,
                "patient_id": visit.patient_id,
                "doctor_id": visit.doctor_id,
                "status": visit.status,
                "created_at": visit.created_at,
                "started_at": None,
                "finished_at": None,
                "notes": visit.notes,
                "planned_date": visit.visit_date,
                "source": getattr(visit, "source", None) or payload.source or "desk",
            }

        table = self._visits()
        encounter_id = self.repository.create_standalone_encounter_id(
            payload.patient_id
        )
        ins_values = {
            "patient_id": payload.patient_id,
            "encounter_id": encounter_id,
            "doctor_id": payload.doctor_id,
            "status": "open",
            "notes": payload.notes,
            "created_at": datetime.now(UTC),
            "discount_mode": "none",
            "approval_status": "none",
        }
        if payload.planned_date is not None:
            if "visit_date" in table.c:
                ins_values["visit_date"] = payload.planned_date
            elif "planned_date" in table.c:
                ins_values["planned_date"] = payload.planned_date
        if hasattr(table.c, "source"):
            ins_values["source"] = payload.source or "desk"

        ins = table.insert().values(**ins_values).returning(table)
        row = self.repository.execute(ins).mappings().first()
        if row is None:
            raise HTTPException(status_code=500, detail="Не удалось создать визит")

        visit_id = row["id"]
        new_data = {}
        for key, value in dict(row).items():
            if isinstance(value, datetime):
                new_data[key] = value.isoformat()
            elif isinstance(value, date):
                new_data[key] = value.isoformat()
            else:
                new_data[key] = value

        self.repository.log_critical_change(
            user_id=getattr(current_user, "id", None) or 0,
            action="CREATE",
            table_name="visits",
            row_id=visit_id,
            old_data=None,
            new_data=new_data,
            request=request,
            description=f"Создан визит ID={visit_id}",
        )
        self.repository.commit()
        return {**row, "planned_date": row.get("visit_date", row.get("planned_date"))}

    def get_visit(self, *, visit_id: int) -> dict[str, Any]:
        visits_table = self._visits()
        services_table = self._vservices()
        visit_row = (
            self.repository.execute(
                select(visits_table).where(visits_table.c.id == visit_id)
            )
            .mappings()
            .first()
        )
        if not visit_row:
            raise HTTPException(404, "Visit not found")
        visit = dict(visit_row)

        patient_id = visit.get("patient_id")
        if patient_id:
            patients_table = self._patients()
            patient_row = (
                self.repository.execute(
                    select(
                        patients_table.c.id,
                        patients_table.c.last_name,
                        patients_table.c.first_name,
                        patients_table.c.middle_name,
                        patients_table.c.birth_date,
                        patients_table.c.phone,
                        patients_table.c.address,
                    ).where(patients_table.c.id == patient_id)
                )
                .mappings()
                .first()
            )
            if patient_row:
                patient = dict(patient_row)
                patient_name = " ".join(
                    str(patient.get(key) or "").strip()
                    for key in ("last_name", "first_name", "middle_name")
                ).strip()
                birth_date = patient.get("birth_date")
                birth_year = getattr(birth_date, "year", None)
                visit.update(
                    {
                        "patient_name": patient_name,
                        "patient_fio": patient_name,
                        "patient_phone": patient.get("phone"),
                        "patient_birth_year": birth_year,
                        "birth_year": birth_year,
                        "address": patient.get("address"),
                        "patient": {
                            "id": patient.get("id"),
                            "full_name": patient_name,
                            "phone": patient.get("phone"),
                            "birth_year": birth_year,
                            "address": patient.get("address"),
                        },
                    }
                )

        doctor_id = visit.get("doctor_id")
        if doctor_id:
            doctors_table = self._doctors()
            users_table = self._users()
            doctor_row = (
                self.repository.execute(
                    select(
                        doctors_table.c.id,
                        doctors_table.c.specialty,
                        doctors_table.c.cabinet,
                        users_table.c.full_name.label("doctor_full_name"),
                        users_table.c.username.label("doctor_username"),
                    )
                    .select_from(
                        doctors_table.outerjoin(
                            users_table, users_table.c.id == doctors_table.c.user_id
                        )
                    )
                    .where(doctors_table.c.id == doctor_id)
                )
                .mappings()
                .first()
            )
            if doctor_row:
                doctor = dict(doctor_row)
                doctor_name = (
                    doctor.get("doctor_full_name")
                    or doctor.get("doctor_username")
                    or f"Doctor #{doctor_id}"
                )
                visit.update(
                    {
                        "doctor_name": doctor_name,
                        "room": doctor.get("cabinet"),
                        "doctor": {
                            "id": doctor.get("id"),
                            "name": doctor_name,
                            "specialty": doctor.get("specialty"),
                            "cabinet": doctor.get("cabinet"),
                        },
                    }
                )

        services = (
            self.repository.execute(
                select(services_table)
                .where(services_table.c.visit_id == visit_id)
                .order_by(services_table.c.id.asc())
            )
            .mappings()
            .all()
        )
        return {"visit": visit, "services": [dict(item) for item in services]}

    def add_service(self, *, visit_id: int, item) -> dict[str, Any]:
        visits_table = self._visits()
        services_table = self._vservices()
        exists = self.repository.execute(
            select(visits_table.c.id).where(visits_table.c.id == visit_id)
        ).first()
        if not exists:
            raise HTTPException(404, "Visit not found")

        normalized_code = normalize_service_code(item.code) if item.code else None
        ins = (
            services_table.insert()
            .values(
                visit_id=visit_id,
                code=normalized_code,
                name=item.name,
                price=item.price,
                qty=item.qty,
            )
            .returning(services_table)
        )
        row = self.repository.execute(ins).mappings().first()
        self.repository.commit()
        return {"ok": True, "service": dict(row) if row else None}

    def set_status(self, *, visit_id: int, status_new: str) -> Visit:
        if status_new not in {"open", "in_progress", "closed", "canceled"}:
            raise HTTPException(400, "Invalid status")

        visit = self.repository.query_visit(visit_id)
        if not visit:
            raise HTTPException(404, "Visit not found")

        visit.status = status_new
        if status_new == "in_progress":
            visit.started_at = datetime.now(UTC)
        if status_new in {"closed", "canceled"}:
            visit.finished_at = datetime.now(UTC)

        if status_new == "canceled":
            try:
                self._update_queue_entries_for_visit_owner(
                    visit_id=visit_id,
                    patient_id=visit.patient_id,
                    status_value="canceled",
                )
            except Exception:
                pass

        self.repository.commit()
        self.repository.refresh(visit)
        return visit

    def reschedule_visit(self, *, visit_id: int, new_date: date) -> dict[str, Any]:
        table = self._visits()
        if not hasattr(table.c, "visit_date"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="visits table has no visit_date column; check your schema.",
            )

        visit_row = (
            self.repository.execute(select(table).where(table.c.id == visit_id))
            .mappings()
            .first()
        )
        if not visit_row:
            raise HTTPException(404, "Visit not found")

        if conflict := visit_reschedule_conflict(
            visit_row.get("status"), visit_row.get("started_at")
        ):
            raise HTTPException(status_code=409, detail=conflict)

        # PR-1 (Codex rounds 2+5): the reminder state is only valid for the
        # CURRENT schedule — rescheduling must invalidate it, otherwise the
        # next reminder job silently no-ops on the stale stamp and the
        # patient never gets a reminder for the new date. A NO-OP
        # reschedule (same date re-submitted) preserves it. Round 14, P1:
        # a stale no-op decision performs NO write — the row is re-read
        # and the CURRENT committed state is echoed, so a concurrent
        # reschedule can never be silently restored over.
        if new_date == visit_row.get("visit_date"):
            fresh = (
                self.repository.execute(select(table).where(table.c.id == visit_id))
                .mappings()
                .first()
            )
            if not fresh:
                raise HTTPException(404, "Visit not found")
            return dict(fresh)
        reschedule_values: dict = {"visit_date": new_date}
        race_guards: list = []
        if hasattr(table.c, "reminder_sent_at"):
            reschedule_values["reminder_sent_at"] = None
        if hasattr(table.c, "reminder_generation"):
            reschedule_values["reminder_generation"] = table.c.reminder_generation + 1
            # Round 14, P1: bind the mutation to the generation READ above
            # — two overlapping reschedules can no longer double-bump the
            # generation (stranding the fresh job's schedule version).
            race_guards = [
                table.c.reminder_generation
                == (visit_row.get("reminder_generation") or 0)
            ]

        # The lease is preserved — Codex round 8, P1 (see the
        # /visits/{id}/reschedule route comment).
        # PR-1 (Codex round 11+13, P1): the mutation must never COMMIT
        # under a live lease — wait for the in-flight dispatch to
        # resolve, refuse with 409 when the lease survives the wait
        # budget, and bind the mutation ITSELF to the no-live-lease
        # predicate (round 13: the wait alone is not atomic).
        lease_free = None
        if hasattr(table.c, "reminder_claimed_at"):
            from app.tasks.lease import LEASE_TTL

            # The lease polling goes through the repository — the
            # service/repository boundary test forbids direct session
            # access in the service logic.
            if not self.repository.wait_for_reminder_lease_clear(visit_id):
                raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)
            lease_free = or_(
                table.c.reminder_claimed_at.is_(None),
                table.c.reminder_claimed_at < datetime.now(UTC) - LEASE_TTL,
            )
        upd = table.update().where(table.c.id == visit_id, *race_guards)
        if lease_free is not None:
            upd = upd.where(lease_free)
        row = (
            self.repository.execute(upd.values(**reschedule_values).returning(table))
            .mappings()
            .first()
        )
        if not row:
            current = (
                self.repository.execute(select(table).where(table.c.id == visit_id))
                .mappings()
                .first()
            )
            if current:
                # Same loser-cause distinction as the reschedule route:
                # in-flight claim vs concurrent schedule change.
                live_lease = (
                    lease_free is not None
                    and current.get("reminder_claimed_at") is not None
                )
                if live_lease:
                    from app.tasks.lease import LEASE_TTL

                    claimed = current["reminder_claimed_at"]
                    if claimed.tzinfo is None:
                        claimed = claimed.replace(tzinfo=UTC)
                    live_lease = datetime.now(UTC) - claimed < LEASE_TTL
                if live_lease:
                    raise HTTPException(status_code=409, detail=_REMINDER_IN_PROGRESS)
                raise HTTPException(status_code=409, detail=_SCHEDULE_MOVED_DETAIL)
            raise HTTPException(404, "Visit not found")

        try:
            self._update_queue_entries_for_visit_owner(
                visit_id=visit_id,
                patient_id=visit_row.get("patient_id"),
                status_value="rescheduled",
            )
        except Exception:
            pass

        # P1 (owner fact-check 5625c8f1b): visit_date пишется Core-UPDATE'ом
        # по рефлектированной таблице — after_flush listener read model его
        # не видит. Досинхронизация строк визита в ТОЙ ЖЕ транзакции: откат
        # reschedule откатывает и проекцию (иначе derma_history_entries
        # молча остаётся на старой дате, расходясь с GET /derma/*).
        self.repository.resync_derma_history_for_visit(visit_id)

        self.repository.commit()
        return dict(row)

    def reschedule_visit_tomorrow(self, *, visit_id: int) -> dict[str, Any]:
        tomorrow = date.today() + timedelta(days=1)
        return self.reschedule_visit(visit_id=visit_id, new_date=tomorrow)

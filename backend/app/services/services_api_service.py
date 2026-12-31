"""Service layer for services endpoints."""

from __future__ import annotations

import logging
import re
from decimal import Decimal, InvalidOperation
from types import SimpleNamespace
from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.crud.clinic import clinic_today
from app.crud.queue_owner_invariant import (
    OwnerInvariantViolation,
    affected_service_tags,
    lock_owner_config_scope,
    validate_service_gate_for_requires_doctor,
    validate_tag_owner_invariant,
)
from app.models.clinic import ServiceCategory
from app.models.service import Service
from app.repositories.services_api_repository import ServicesApiRepository
from app.services.service_mapping import (
    get_allowed_service_code_prefixes,
    normalize_service_code,
    resolve_queue_group_key,
)

logger = logging.getLogger(__name__)
_WEBSITE_PUBLICATION_BATCH_FIELDS = frozenset(
    {
        "name_uz",
        "description_ru",
        "description_uz",
        "slug",
        "show_on_website",
        "website_first_published_at",
    }
)


_MONETARY_FIELDS = frozenset({"price", "currency"})
_REVISION_FIELDS = frozenset({"price_revision", "expected_price_revision", "expected_price_revisions"})


class ServicePriceRevisionError(ValueError):
    """A catalogue price precondition failed before any mutation."""

    def __init__(self, code: str, service: Service):
        super().__init__(code)
        self.code = code
        self.service_id = service.id
        self.current_price_revision = service.price_revision

    def as_detail(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "service_id": self.service_id,
            "current_price_revision": self.current_price_revision,
        }


class ServicesApiService:
    """Handles business rules for services and service categories."""

    def __init__(
        self,
        db: Session,
        repository: ServicesApiRepository | None = None,
    ):
        self.db = db
        self.repository = repository or ServicesApiRepository(db)

    @staticmethod
    def _result_snapshot(service: Service) -> SimpleNamespace:
        # Capture the persisted response while still owning the row lock.
        # A refresh after commit could otherwise report somebody else's price.
        columns = {column.key: getattr(service, column.key) for column in Service.__table__.columns}
        department = service.department
        if department is not None and not isinstance(department, str):
            department = next(
                (value for key in ("key", "name_ru", "name", "code")
                 if isinstance(value := getattr(department, key, None), str) and value.strip()),
                None,
            )
        return SimpleNamespace(**columns, department=department)

    @staticmethod
    def _monetary_changes(service: Service, updates: dict[str, Any]) -> dict[str, Any]:
        changed = {}
        for field in _MONETARY_FIELDS.intersection(updates):
            incoming, current = updates[field], getattr(service, field)
            if field == "price" and incoming is not None:
                try:
                    incoming = Decimal(str(incoming))
                except (InvalidOperation, ValueError) as exc:
                    raise ValueError("Invalid service price") from exc
                if not incoming.is_finite():
                    raise ValueError("Invalid service price")
            if incoming != current:
                changed[field] = incoming
        return changed

    def _price_checked_updates(
        self, service: Service, updates: dict[str, Any], expected: int | None
    ) -> dict[str, Any]:
        if not _MONETARY_FIELDS.intersection(updates):
            return updates
        try:
            if expected is not None and (
                type(expected) is not int or expected < 1 or expected > 2147483647
            ):
                raise ValueError("Invalid expected service price revision")
            if expected is not None and expected != service.price_revision:
                raise ServicePriceRevisionError("service_price_revision_conflict", service)
            changes = self._monetary_changes(service, updates)
            if changes and expected is None:
                raise ServicePriceRevisionError("service_price_revision_required", service)
        except ValueError:
            self.db.rollback()
            raise
        # Versionless legacy metadata edits may include unchanged price/currency;
        # remove these no-ops, never treat them as authorization to change money.
        return {**{k: v for k, v in updates.items() if k not in _MONETARY_FIELDS}, **changes}

    @staticmethod
    def _normalize_category_code_value(value: Any) -> str:
        return normalize_service_code(str(value)).upper()

    @staticmethod
    def _normalize_service_code_payload(payload: dict[str, Any]) -> str | None:
        code = payload.get("code")
        service_code = payload.get("service_code")
        normalized_code = normalize_service_code(str(code)) if code else None
        normalized_service_code = (
            normalize_service_code(str(service_code)) if service_code else None
        )

        canonical_code = normalized_service_code or normalized_code
        if (
            normalized_code
            and normalized_service_code
            and normalized_code != normalized_service_code
        ):
            raise HTTPException(
                status_code=422,
                detail="code and service_code must match after normalization",
            )

        if canonical_code:
            payload["code"] = canonical_code
            payload["service_code"] = canonical_code

        return canonical_code

    @staticmethod
    def _validate_service_code_prefix_alignment(
        *,
        service_code: str | None,
        queue_tag: str | None,
        department_key: str | None,
        category_specialty: str | None,
        category_code: str | None,
    ) -> None:
        if not service_code:
            return

        normalized_code = normalize_service_code(str(service_code))
        if not re.match(r"^[A-Z]\d{1,2}$", normalized_code):
            return

        expected_group = resolve_queue_group_key(
            queue_tag=queue_tag,
            department_key=department_key,
        )
        allowed_prefixes = get_allowed_service_code_prefixes(
            queue_tag=queue_tag,
            department_key=department_key,
            category_specialty=category_specialty,
            category_code=category_code,
        )
        if not expected_group or not allowed_prefixes:
            return

        prefix = normalized_code[0]
        if prefix not in allowed_prefixes:
            allowed = ", ".join(sorted(allowed_prefixes))
            raise HTTPException(
                status_code=422,
                detail=(
                    f"Код услуги {normalized_code} не соответствует выбранной "
                    f"категории/очереди {expected_group}. Допустимые префиксы: {allowed}"
                ),
            )

    @staticmethod
    def _should_validate_service_code_alignment(
        change_set: dict[str, Any],
        existing_service: Service | None = None,
    ) -> bool:
        routing_fields = {
            "code",
            "service_code",
            "category_id",
            "queue_tag",
            "department_key",
            "category_code",
        }
        if existing_service is None:
            return True
        return bool(routing_fields.intersection(change_set.keys()))

    @staticmethod
    def _service_snapshot(service: Service) -> Service:
        return Service(
            id=service.id,
            code=service.code,
            service_code=service.service_code,
            name=service.name,
            category_id=service.category_id,
            category_code=service.category_code,
            price=service.price,
            currency=service.currency,
            duration_minutes=service.duration_minutes,
            doctor_id=service.doctor_id,
            department_key=service.department_key,
            queue_tag=service.queue_tag,
            requires_doctor=service.requires_doctor,
            is_consultation=service.is_consultation,
            allow_doctor_price_override=service.allow_doctor_price_override,
            active=service.active,
        )

    @staticmethod
    def _service_validation_payload(service: Service) -> dict[str, Any]:
        return {
            "code": service.code,
            "service_code": service.service_code,
            "category_id": service.category_id,
            "category_code": service.category_code,
            "queue_tag": service.queue_tag,
            "department_key": service.department_key,
        }

    def _commit_service_with_audit(
        self,
        service: Service,
        *,
        old_service: Service | None = None,
        user_id: int | None = None,
        comment: str | None = None,
        snapshot: bool = False,
    ) -> SimpleNamespace | None:
        try:
            # Read the persisted values (including numeric rounding) while
            # the writer still owns the row and queue-scope locks.
            self.db.flush()
            self.repository.refresh(service)
            if old_service is None:
                self.repository.log_service_creation(service=service, user_id=user_id)
            else:
                self.repository.log_service_update(
                    service_id=service.id,
                    old_service=old_service,
                    new_service=service,
                    user_id=user_id,
                    comment=comment,
                )
            result = self._result_snapshot(service) if snapshot else None
            self.repository.commit()
        except Exception:
            self.db.rollback()
            raise
        if not snapshot:
            self.repository.refresh(service)
        return result

    def list_service_categories(self, *, active: bool | None):
        return self.repository.list_service_categories(active=active)

    def create_service_category(self, *, category_data) -> ServiceCategory:
        existing = self.repository.get_service_category_by_code(category_data.code)
        if existing:
            raise ValueError(
                f"Category with code '{category_data.code}' already exists"
            )

        payload = (
            category_data.model_dump()
            if hasattr(category_data, "model_dump")
            else category_data.dict()
        )
        category = ServiceCategory(**payload)
        self.repository.add(category)
        self.repository.commit()
        self.repository.refresh(category)
        return category

    def update_service_category(
        self, *, category_id: int, category_data
    ) -> ServiceCategory:
        category = self.repository.get_service_category(category_id)
        if not category:
            raise LookupError("Category not found")

        update_data = (
            category_data.model_dump(exclude_unset=True)
            if hasattr(category_data, "model_dump")
            else category_data.dict(exclude_unset=True)
        )
        if "code" in update_data and update_data["code"] != category.code:
            existing = self.repository.get_service_category_by_code(update_data["code"])
            if existing:
                raise ValueError(
                    f"Category with code '{update_data['code']}' already exists"
                )

        for field, value in update_data.items():
            setattr(category, field, value)

        self.repository.commit()
        self.repository.refresh(category)
        return category

    def delete_service_category(self, *, category_id: int) -> dict[str, Any]:
        category = self.repository.get_service_category(category_id)
        if not category:
            raise LookupError("Category not found")

        services_count = self.repository.count_services_in_category(category_id)
        if services_count > 0:
            raise ValueError(
                f"Cannot delete category: {services_count} services are linked to it"
            )

        self.repository.delete(category)
        self.repository.commit()
        return {"message": "Category deleted successfully"}

    def list_services(
        self,
        *,
        q: str | None,
        active: bool | None,
        category_id: int | None,
        department: str | None,
        limit: int,
        offset: int,
    ):
        rows = self.repository.list_services(
            q=q, active=active, limit=limit, offset=offset
        )
        if category_id is not None:
            rows = [
                row for row in rows if getattr(row, "category_id", None) == category_id
            ]
        if department:
            rows = [
                row for row in rows if getattr(row, "department", None) == department
            ]
        return rows

    def get_queue_groups_payload(self) -> dict[str, Any]:
        from app.services.service_mapping import (
            QUEUE_GROUPS,
            get_queue_group_for_service,
        )

        groups = {}
        for key, data in QUEUE_GROUPS.items():
            groups[key] = {
                "display_name": data["display_name"],
                "display_name_uz": data.get("display_name_uz"),
                "service_codes": data.get("service_codes", []),
                "service_prefixes": data.get("service_prefixes", []),
                "exclude_codes": data.get("exclude_codes", []),
                "queue_tag": data["queue_tag"],
                "tab_key": data["tab_key"],
            }

        code_to_group = {}
        for key, data in QUEUE_GROUPS.items():
            for code in data.get("service_codes", []):
                code_to_group[code] = key

        try:
            services = self.repository.list_active_services()
            for service in services:
                if service.service_code:
                    group = get_queue_group_for_service(service.service_code)
                    if group:
                        code_to_group[service.service_code] = group
        except Exception:
            pass

        tab_to_group = {data["tab_key"]: key for key, data in QUEUE_GROUPS.items()}
        return {
            "groups": groups,
            "code_to_group": code_to_group,
            "tab_to_group": tab_to_group,
        }

    def get_service(self, *, service_id: int):
        return self.repository.get_service(service_id)

    def create_service(self, *, service_data, user_id: int | None = None):
        # Pydantic-schema (REST) OR plain dict (GraphQL createService) --
        # codex round-4: the GraphQL mutation delegates here with a dict
        # payload (name/code/price/unit/currency/category_code).
        payload = (
            service_data.model_dump()
            if hasattr(service_data, "model_dump")
            else (
                service_data.dict()
                if hasattr(service_data, "dict")
                else dict(service_data)
            )
        )

        canonical_code = self._normalize_service_code_payload(payload)
        if canonical_code:
            existing = self.repository.get_service_code_conflict(code=canonical_code)
            if existing:
                raise ValueError(f"Service with code '{canonical_code}' already exists")

        category_specialty = None
        if payload.get("category_id"):
            category = self.repository.get_service_category(payload["category_id"])
            if not category:
                raise ValueError("Selected category not found")
            category_specialty = category.specialty

        if payload.get("category_code"):
            payload["category_code"] = self._normalize_category_code_value(
                payload["category_code"]
            )

        self._validate_service_code_prefix_alignment(
            service_code=canonical_code,
            queue_tag=payload.get("queue_tag"),
            department_key=payload.get("department_key"),
            category_specialty=category_specialty,
            category_code=payload.get("category_code"),
        )

        service = Service(**payload)
        # RQ-17 §3.1: gate мутации service-set тега (пин 3: create
        # requires_doctor=true на resource-backed теге -> reject;
        # пост-валидация — defense-in-depth для любого create с тегом).
        db = self.db
        create_tag = payload.get("queue_tag")
        create_department = payload.get("department_key")
        if create_tag or create_department:
            from app.crud.queue_owner_invariant import lock_profile_link_scopes

            lock_profile_link_scopes(
                db,
                queue_tags=[create_tag] if create_tag else [],
                department_keys=[create_department] if create_department else [],
            )
        if create_tag:
            if payload.get("requires_doctor"):
                validate_service_gate_for_requires_doctor(
                    db, create_tag, clinic_today(db)
                )
        self.repository.add(service)
        if create_tag or create_department:
            db.flush()
            if create_tag:
                validate_tag_owner_invariant(db, create_tag, clinic_today(db))
        self._commit_service_with_audit(service, user_id=user_id)
        return service

    def update_service(
        self, *, service_id: int, service_data, user_id: int | None = None,
        expected_price_revision: int | None = None,
    ):
        # RQ-17 round-2 (P1-2): row-level serialization ДО вычисления
        # effective old_tag -- конкурентный writer той же Service
        # сериализуется на row-lock; old_tag читается из перечитанной
        # locked-строки (READ COMMITTED), а не из stale pre-lock
        # снапшота (пин 13).
        service = self.repository.get_service_for_update(service_id)
        if not service:
            raise LookupError("Service not found")
        old_service = self._service_snapshot(service)

        update_data = (
            service_data.model_dump(exclude_unset=True)
            if hasattr(service_data, "model_dump")
            else (
                service_data.dict(exclude_unset=True)
                if hasattr(service_data, "dict")
                # plain dict (GraphQL updateServicePrice) — no unset concept
                else dict(service_data)
            )
        )

        update_data.pop("expected_price_revision", None)
        if _REVISION_FIELDS.intersection(update_data):
            self.db.rollback()
            raise ValueError("Service price revision is server-owned")
        monetary_supplied = bool(_MONETARY_FIELDS.intersection(update_data))
        update_data = self._price_checked_updates(
            service, update_data, expected_price_revision
        )
        if monetary_supplied and set(update_data) == {"updated_at"}:
            update_data.clear()
        if not update_data:
            result = self._result_snapshot(service)
            self.repository.commit()
            return result

        if self._should_validate_service_code_alignment(update_data, service):
            validation_payload = self._service_validation_payload(service)
            validation_payload.update(update_data)
            canonical_code = self._normalize_service_code_payload(validation_payload)
            if canonical_code:
                existing = self.repository.get_service_code_conflict(
                    code=canonical_code,
                    exclude_service_id=service.id,
                )
                if existing:
                    raise ValueError(
                        f"Service with code {canonical_code!r} already exists"
                    )

            category_specialty = None
            category_id = validation_payload.get("category_id")
            if category_id:
                category = self.repository.get_service_category(category_id)
                if not category:
                    raise ValueError("Selected category not found")
                category_specialty = category.specialty

            if validation_payload.get("category_code"):
                validation_payload["category_code"] = (
                    self._normalize_category_code_value(
                        validation_payload["category_code"]
                    )
                )

            self._validate_service_code_prefix_alignment(
                service_code=canonical_code,
                queue_tag=validation_payload.get("queue_tag"),
                department_key=validation_payload.get("department_key"),
                category_specialty=category_specialty,
                category_code=validation_payload.get("category_code"),
            )

            for field in (
                "code",
                "service_code",
                "category_code",
                "queue_tag",
                "department_key",
                "category_id",
            ):
                if field in update_data:
                    update_data[field] = validation_payload.get(field)
        elif update_data.get("category_id"):
            category = self.repository.get_service_category(update_data["category_id"])
            if not category:
                raise ValueError("Selected category not found")

        if "name" in update_data:
            name = update_data["name"]
            if name is None or not str(name).strip():
                raise ValueError("Service name cannot be empty")
            update_data["name"] = str(name).strip()

        # RQ-17 §3.1(б)/(в): serialization-scope мутации Service. Ретег
        # Service.queue_tag (поле writable: ServiceUpdate.queue_tag,
        # PUT /services/{service_id}) меняет ДВА service-set разом —
        # локи ВСЕХ affected-тегов в каноническом sorted-порядке;
        # мутации одного тега — вырожденный одно-теговый случай.
        old_tag = service.queue_tag
        new_tag = update_data["queue_tag"] if "queue_tag" in update_data else old_tag
        affected_tags = affected_service_tags(old_tag, new_tag)
        old_department = service.department_key
        new_department = (
            update_data["department_key"]
            if "department_key" in update_data
            else old_department
        )
        db = self.db
        today = clinic_today(db)
        from app.crud.queue_owner_invariant import lock_profile_link_scopes

        lock_profile_link_scopes(
            db,
            queue_tags=affected_tags,
            department_keys=[old_department, new_department],
        )

        for field, value in update_data.items():
            setattr(service, field, value)

        if update_data.get("active") is False:
            # Deactivation removes the card from public visibility. A later
            # activation does not republish it automatically.
            service.show_on_website = False

        if affected_tags:
            if update_data.get("requires_doctor"):
                # пины 3-4: перевод в requires_doctor=true при живой
                # RESOURCE_SURFACE целевого тега — быстрый отказ до flush
                for tag in affected_tags:
                    validate_service_gate_for_requires_doctor(db, tag, today)
            db.flush()
            # валидация ПОСТ-состояния КАЖДОГО affected-тега до commit:
            # requires_doctor-флип, деактивация последней doctorless и
            # ретег A->B / A->NULL / NULL->B (пины 4, 10-11)
            for tag in affected_tags:
                validate_tag_owner_invariant(db, tag, today)

        return self._commit_service_with_audit(
            service, old_service=old_service, user_id=user_id, snapshot=True
        )

    def delete_service(
        self, *, service_id: int, user_id: int | None = None
    ) -> dict[str, Any]:
        # RQ-17 round-2 (P1-2): row-level serialization и для soft-delete --
        # ретег <-> delete остаётся в той же stale-object категории
        # (пин 14): валидация по фактическому post-lock тегу.
        service = self.repository.get_service_for_update(service_id)
        if not service:
            raise LookupError("Service not found")

        old_service = self._service_snapshot(service)
        visit_services_count = self.repository.count_visit_services_for_service(
            service_id,
        )
        db = self.db
        today = clinic_today(db)
        if service.queue_tag:
            # RQ-17 §3.1(б): soft-delete — равноправный writer той же
            # критической секции (round-4 brief)
            lock_owner_config_scope(db, service.queue_tag)
        service.active = False
        service.show_on_website = False
        self.repository.add(service)
        if service.queue_tag:
            db.flush()
            # пост-delete service-set тега: RESOURCE_SURFACE != ∅ при
            # 0 активных doctorless -> reject (пины 8-9)
            validate_tag_owner_invariant(db, service.queue_tag, today)
        self._commit_service_with_audit(
            service,
            old_service=old_service,
            user_id=user_id,
            comment=(
                "Soft delete via service catalog API; "
                f"visit_service_links={visit_services_count}"
            ),
        )
        return {
            "message": "Service deactivated successfully",
            "service_id": service.id,
            "active": service.active,
            "soft_deleted": True,
            "visit_usage_count": visit_services_count,
            "visit_service_links": visit_services_count,
        }

    def batch_update_services(
        self,
        *,
        service_ids: list[int],
        updates: dict[str, Any],
        comment: str | None = None,
        user_id: int | None = None,
        expected_price_revisions: dict[str, int] | None = None,
    ) -> tuple[list[int], list[dict[str, Any]]]:
        """RQ-17 round-2 (P1-1): batch -- равноправный writer того же
        serialization-scope, а не прямой setattr-обход инварианта §3.1.

        Протокол (атомарно, один commit):
          1. load + lock Service-строк детерминированно (sorted by id,
             SELECT ... FOR UPDATE -- та же row-level serialization,
             что и у canonical update/delete);
          2. affected-теги ВСЕГО batch (ретег old->new; флипы
             active/requires_doctor меняют membership/owner-семантику
             активного service-set текущего тега);
          3. owner-config-локи ВСЕХ affected-тегов (sorted, §3.1(в));
          4. применение пост-состояния всего batch;
          5. flush + валидация инварианта КАЖДОГО affected-тега
             (пины 3-4: быстрый отказ для requires_doctor=true);
          6. single commit.

        Нарушение инварианта -> rollback ВСЕГО batch +
        OwnerInvariantViolation (endpoint маппит в 409): ничего
        не применяется частично. Не найденные id попадают в
        failed_services и не прерывают batch (прецедент прежнего
        поведения endpoint'а).
        """
        from sqlalchemy.exc import SQLAlchemyError

        if _REVISION_FIELDS.intersection(updates):
            raise ValueError("Service price revision is server-owned")
        monetary = bool(_MONETARY_FIELDS.intersection(updates))
        if monetary:
            ids = {str(service_id) for service_id in service_ids}
            if len(ids) != len(service_ids):
                raise ValueError("Duplicate services in monetary batch")
            if expected_price_revisions is not None and set(expected_price_revisions) != ids:
                raise ValueError("Expected price revisions must match the selected services")

        active_fields = [field for field in ("active", "is_active") if field in updates]
        if active_fields:
            normalized_values: dict[str, bool] = {}
            for field in active_fields:
                value = updates[field]
                if isinstance(value, bool):
                    normalized_values[field] = value
                elif type(value) is int and value in (0, 1):
                    normalized_values[field] = bool(value)
                else:
                    logger.warning(
                        "[FIX] Rejected a non-boolean service batch activity value"
                    )
                    raise ValueError("Service activity updates must use true or false")

            if len(set(normalized_values.values())) > 1:
                logger.warning(
                    "[FIX] Rejected conflicting activity fields in service batch update"
                )
                raise ValueError("active and is_active must have the same value")

            normalized_active = next(iter(normalized_values.values()))
            if "is_active" in active_fields:
                logger.debug(
                    "[FIX] Normalized the legacy is_active service batch field"
                )
            updates = {
                **{
                    key: value
                    for key, value in updates.items()
                    if key not in active_fields
                },
                "active": normalized_active,
            }

        website_fields = sorted(_WEBSITE_PUBLICATION_BATCH_FIELDS.intersection(updates))
        if website_fields:
            logger.warning(
                "[FIX] Rejected website-owned fields in service batch update: %s",
                website_fields,
            )
            raise ValueError(
                "Website publication fields must be changed through the website content endpoint"
            )

        if "name" in updates:
            name = updates["name"]
            normalized_name = str(name).strip() if name is not None else ""
            if not normalized_name:
                logger.warning("[FIX] Rejected blank service name in batch update")
                raise ValueError("Service name cannot be empty")
            updates = {**updates, "name": normalized_name}

        # repository-boundary: ORM-запрос batch-локов живёт в
        # ServicesApiRepository (гейт прямых ORM-вызовов сервис-слоя)
        rows = self.repository.get_services_for_update(service_ids)
        by_id = {row.id: row for row in rows}
        failed_services = [
            {"service_id": service_id, "error": "Услуга не найдена"}
            for service_id in service_ids
            if service_id not in by_id
        ]
        services = [
            by_id[service_id] for service_id in service_ids if service_id in by_id
        ]
        if monetary and failed_services:
            self.db.rollback()
            raise ValueError("All services must exist for a monetary batch")
        if not services:
            return [], failed_services
        per_service_updates = {
            service.id: self._price_checked_updates(
                service, updates,
                expected_price_revisions.get(str(service.id))
                if expected_price_revisions is not None else None,
            )
            for service in services
        }
        # Validate every locked row before any mutation/audit. Unchanged legacy
        # monetary fields are stripped independently for each service.

        retag_requested = "queue_tag" in updates
        owner_sensitive_flip = ("active" in updates) or ("requires_doctor" in updates)
        affected: set[str] = set()
        affected_departments: set[str] = set()
        for service in services:
            old_tag = service.queue_tag
            new_tag = updates["queue_tag"] if retag_requested else old_tag
            affected.update(affected_service_tags(old_tag, new_tag))
            old_department = service.department_key
            new_department = (
                updates["department_key"]
                if "department_key" in updates
                else old_department
            )
            affected_departments.update(
                value for value in (old_department, new_department) if value
            )
            if owner_sensitive_flip and old_tag:
                affected.add(old_tag)
        affected_tags = sorted(affected)

        db = self.db
        today = clinic_today(db)
        from app.crud.queue_owner_invariant import lock_profile_link_scopes

        lock_profile_link_scopes(
            db,
            queue_tags=affected_tags,
            department_keys=affected_departments,
        )

        old_snapshots = {
            service.id: self._service_snapshot(service) for service in services
        }
        try:
            for service in services:
                for field, value in per_service_updates[service.id].items():
                    if hasattr(service, field):
                        setattr(service, field, value)
                if updates.get("active") is False:
                    # The batch endpoint is another canonical deactivation
                    # path; reactivation must not restore public visibility.
                    service.show_on_website = False

            if affected_tags:
                if updates.get("requires_doctor"):
                    # пины 3-4: быстрый отказ до flush -- та же семантика,
                    # что и у canonical update_service
                    for tag in affected_tags:
                        validate_service_gate_for_requires_doctor(db, tag, today)
                db.flush()
                for tag in affected_tags:
                    validate_tag_owner_invariant(db, tag, today)

            # RQ-17 round-3 (P2): audit-строки суть ЧАСТЬ batch-транзакции:
            # add/flush без внутреннего commit, ОДИН commit ниже применяет
            # изменения и audit атомарно. Прежний порядок (audit-хелпер с
            # внутренним commit ДО repository.commit()) коммитил весь batch
            # первым же audit-вызовом: заявленная single-commit граница
            # нарушалась, row/advisory-локи освобождались до конца
            # критической секции, конкурентный writer мог изменить строку
            # до формирования следующего audit snapshot.
            db.flush()
            for service in services:
                if not per_service_updates[service.id]:
                    continue
                self.repository.refresh(service)
                self.repository.log_service_update(
                    service_id=service.id,
                    old_service=old_snapshots[service.id],
                    new_service=service,
                    user_id=user_id,
                    comment=f"Batch update: {comment}" if comment else "Batch update",
                )
            # Monetary values, trigger-owned revisions and audit commit together.
            self.repository.commit()
        except OwnerInvariantViolation:
            db.rollback()
            raise
        except SQLAlchemyError as exc:
            db.rollback()
            raise ValueError(f"Batch update failed: {exc}") from exc
        except Exception:
            db.rollback()
            raise

        return [service.id for service in services], failed_services

    def list_doctors_temp(self, *, limit: int, offset: int):
        rows = self.repository.list_active_doctors(limit=limit, offset=offset)
        return [
            {
                "id": row.id,
                "specialty": row.specialty,
                "cabinet": row.cabinet,
                "active": row.active,
                "display_name": (row.display_name or "").strip() or None,
            }
            for row in rows
        ]

    def resolve_service(self, *, service_id: int | None, code: str | None):
        return self.repository.resolve_service(service_id=service_id, code=code)

    def get_service_code_mappings_payload(self) -> dict[str, Any]:
        from app.services.service_mapping import SPECIALTY_ALIASES

        specialty_to_code = {
            "cardiology": "K01",
            "cardio": "K01",
            "dermatology": "D01",
            "derma": "D01",
            "stomatology": "S01",
            "dental": "S01",
            "laboratory": "L01",
            "lab": "L01",
            "echokg": "K10",
            "procedures": "P01",
            "cosmetology": "C01",
        }

        code_to_name = {
            "K01": "Консультация кардиолога",
            "K10": "ЭхоКГ",
            "D01": "Консультация дерматолога",
            "S01": "Консультация стоматолога",
            "L01": "Лабораторные анализы",
            "P01": "Процедуры",
            "C01": "Косметология",
        }

        category_mapping = {
            "cardiology": "K",
            "dermatology": "D",
            "laboratory": "L",
            "stomatology": "S",
            "cosmetology": "C",
            "procedures": "P",
        }

        try:
            services = self.repository.list_active_services()
            for service in services:
                if service.service_code and service.name:
                    code_to_name[service.service_code] = service.name
                if service.queue_tag and service.service_code:
                    specialty_to_code[service.queue_tag] = service.service_code
        except Exception:
            pass

        return {
            "specialty_to_code": specialty_to_code,
            "code_to_name": code_to_name,
            "category_mapping": category_mapping,
            "specialty_aliases": SPECIALTY_ALIASES,
        }

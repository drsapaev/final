"""Split from app.api.v1.endpoints.admin_departments.py.
"""
from __future__ import annotations

from sqlalchemy.exc import IntegrityError

from app.api.v1.endpoints.admin_departments._helpers import *  # noqa: F401, F403
from app.api.v1.endpoints.admin_departments._helpers import (
    _ensure_department_integrations,
    _sync_department_rename_to_own_profile,
    router,
)  # noqa: F401
from app.api.v1.endpoints.admin_doctors import _reject_sentinel_linked_doctor  # QD-1.1
from app.crud.queue_owner_invariant import (
    OwnerInvariantViolation,
    lock_profile_link_scopes,
)


@router.get("", response_model=dict)
def list_departments(    limit: int = Query(default=100, ge=1, le=500, description="Количество записей"),
    offset: int = Query(default=0, ge=0, description="Смещение"),
active_only: bool = False,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Registrar")),
):
    """
    Получить список всех отделений

    Доступно только для администраторов
    """
    query = db.query(Department)

    if active_only:
        query = query.filter(Department.active == True)

    departments = query.order_by(Department.display_order).all()

    data = []
    for dept in departments:
        dept_dict = DepartmentResponse.from_orm(dept).dict()
        # Добавляем префикс очереди
        if dept.queue_settings:
            dept_dict["queue_prefix"] = dept.queue_settings.queue_prefix
        data.append(dept_dict)

    return {"success": True, "data": data, "count": len(departments)}


@router.get("/overview", response_model=dict)
def get_departments_overview(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """
    Получить реальные показатели по отделениям (очередь, услуги, визиты)
    """
    # Resolve via the package namespace so tests can monkeypatch
    # ``admin_departments._collect_department_overview`` and have the patch
    # take effect on the live endpoint.
    from app.api.v1.endpoints import admin_departments as _admin_departments

    overview = _admin_departments._collect_department_overview(db)
    return {
        "success": True,
        "data": overview,
    }


@router.get("/{department_id}", response_model=dict)
def get_department(
    department_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Получить отделение по ID

    Доступно только для администраторов
    """
    department = db.query(Department).filter(Department.id == department_id).first()

    if not department:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Department with id {department_id} not found",
        )

    return {"success": True, "data": DepartmentResponse.from_orm(department).dict()}


@router.post("", response_model=dict, status_code=status.HTTP_201_CREATED)
def create_department(
    department_data: DepartmentCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Создать новое отделение

    Доступно только для администраторов
    """
    options = department_data.integration
    custom_service = bool(options and options.service_kind)
    if options and options.service_kind:
        # Match profile and service creation lock order, before any INSERT.
        lock_profile_link_scopes(
            db,
            queue_tags=[department_data.key, options.queue_tag or department_data.key],
            department_keys=[department_data.key],
        )

    # Проверяем уникальность ключа
    existing = (
        db.query(Department).filter(Department.key == department_data.key).first()
    )
    if existing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Department with key '{department_data.key}' already exists",
        )

    payload = department_data.dict(exclude={"integration"})

    # RQ-04: весь onboarding (отделение + интеграции + настройки очереди
    # и регистрации) — ОДНА транзакция с одним финальным commit.
    # Прежний код коммитил отделение ДО создания настроек и создавал их
    # повторно (сверх guarded-создания в _ensure_department_integrations):
    # сбой между commit'ами оставлял навсегда «полунастроенное» отделение,
    # а повтор блокировался «already exists».
    department = Department(**payload)
    try:
        db.add(department)
        db.flush()
        integration_result = _ensure_department_integrations(db, department, options)
        db.commit()
    except OwnerInvariantViolation as exc:
        db.rollback()
        raise HTTPException(409, detail="first_service_queue_conflict") from exc
    except HTTPException:
        db.rollback()
        raise
    except IntegrityError:
        if custom_service:
            db.rollback()
            raise HTTPException(409, detail="department_integration_conflict") from None
        # Гонка с параллельным созданием того же key: уникальный индекс
        # departments.key — финальная инстанция после предварительной
        # проверки выше; откат и согласованный конфликт.
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Department with key '{department_data.key}' already exists",
        )
    db.refresh(department)

    return {
        "success": True,
        "data": DepartmentResponse.from_orm(department).dict(),
        "integration": integration_result,
        "message": "Department created successfully",
    }


# ==================== PR-18: BULK OPERATIONS ====================
# IMPORTANT: These static routes MUST be registered BEFORE /{department_id}
# routes, otherwise FastAPI matches /{department_id} first and treats
# "bulk-delete" as a department_id value.


@router.post("/bulk", response_model=dict)
def bulk_create_departments(
    payload: BulkCreateDepartmentsRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Массовое создание отделений (CSV импорт).

    PR-18: Frontend DepartmentManagement.jsx calls this endpoint for CSV
    import. Body: { departments: [{name_ru, name_uz, key, ...}, ...] }

    P0-6c FIX: ``payload`` is now typed as ``BulkCreateDepartmentsRequest``
    so Pydantic validates each row against ``DepartmentCreate`` (enforcing
    ``key`` pattern, name lengths, etc.) before any DB write.
    """
    departments_data = [d.model_dump(exclude_unset=True) for d in payload.departments]
    from app.crud.queue_owner_invariant import QueueProfileBindingChanged

    created = 0
    skipped = 0
    errors = []

    for idx, dept_data in enumerate(departments_data):
        try:
            key = dept_data.get("key", "").strip().lower()
            if not key:
                errors.append(f"Row {idx + 1}: key is required")
                skipped += 1
                continue

            existing = db.query(Department).filter(Department.key == key).first()
            if existing:
                skipped += 1
                continue

            department = Department(
                key=key,
                name_ru=dept_data.get("name_ru", key),
                name_uz=dept_data.get("name_uz", ""),
                icon=dept_data.get("icon", "Layers"),
                color=dept_data.get("color", "#3b82f6"),
                display_order=int(dept_data.get("display_order", 999)),
                active=dept_data.get("active", True),
                description=dept_data.get("description", ""),
            )
            # Keep each CSV row atomic inside the endpoint's outer batch
            # transaction. Integration setup can wait on the same owner-config
            # lock as a profile rebind and reject stale bindings after several
            # related rows have already been staged. A savepoint lets that one
            # row roll back while preserving earlier successful rows.
            with db.begin_nested():
                db.add(department)
                db.flush()
                _ensure_department_integrations(db, department)
            created += 1
        except QueueProfileBindingChanged:
            errors.append(
                f"Row {idx + 1}: direction binding changed during setup; retry this row"
            )
            skipped += 1
        except Exception as exc:
            errors.append(f"Row {idx + 1}: {str(exc)}")
            skipped += 1

    db.commit()

    return {
        "success": True,
        "created": created,
        "skipped": skipped,
        "errors": errors,
        "message": f"Импортировано {created} отделений, пропущено {skipped}",
    }


@router.delete("/bulk-delete", response_model=dict)
def bulk_delete_departments(
    payload: BulkDeleteDepartmentsRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Массовое удаление отделений.

    PR-18: Frontend DepartmentManagement.jsx calls this endpoint for bulk
    delete. Body: { ids: [1, 2, 3] }

    P0-6c FIX: ``payload`` is now typed as ``BulkDeleteDepartmentsRequest``.
    """
    ids = payload.ids

    # RQ-13 UI-slice (S-11/D-06): guard parity with the single delete —
    # a department whose linked profiles still own queue history or active
    # permanent public addresses cannot be hard-deleted. All-or-nothing:
    # nothing is deleted when ANY requested
    # department is blocked (no partial bulk delete), and the 409 report
    # names every offending department with its live impact. Deletable
    # departments go through the SAME cascade as the single endpoint
    # (the old raw db.delete() loop orphaned the 1:1 profile).
    departments = []
    not_found = 0
    for dept_id in ids:
        department = (
            db.query(Department)
            .filter(Department.id == dept_id)
            .populate_existing()
            .first()
        )
        if not department:
            not_found += 1
            continue
        departments.append(department)
    departments.sort(key=lambda item: item.id)

    blocked_report: list[dict] = []
    departments, profiles_by_department = _lock_department_delete_targets(
        db, departments
    )
    for department in departments:
        dept_links = _department_delete_block_report(
            db, department, profiles_by_department[department.id]
        )
        if dept_links:
            blocked_report.append(
                {
                    "department_id": department.id,
                    "name": department.name_ru,
                    "waiting_patients": sum(
                        link["entries_waiting"] for link in dept_links
                    ),
                    "profiles": dept_links,
                }
            )
    if blocked_report:
        total_waiting = sum(r["waiting_patients"] for r in blocked_report)
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "error": "department_has_queue_history",
                "message": (
                    "Массовое удаление отменено: связанные вкладки очередей "
                    "содержат записи, активные назначения врачей/ресурсов "
                    "или постоянные ссылки. "
                    "Деактивируйте отделения вместо удаления."
                ),
                "waiting_patients": total_waiting,
                "blocked": blocked_report,
            },
        )

    deleted = 0
    for department in departments:
        _delete_department_cascade(db, department)
        deleted += 1

    db.commit()

    return {
        "success": True,
        "deleted": deleted,
        "not_found": not_found,
        "message": f"Удалено {deleted} отделений",
    }


@router.patch("/bulk-activate", response_model=dict)
def bulk_activate_departments(
    payload: BulkActivateDepartmentsRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Массовая активация/деактивация отделений.

    PR-18: Frontend DepartmentManagement.jsx calls this endpoint for bulk
    activate/deactivate. Body: { ids: [1, 2, 3], active: true/false }

    P0-6c FIX: ``payload`` is now typed as ``BulkActivateDepartmentsRequest``
    so Pydantic validates that ``ids`` is a non-empty list of ints and
    ``active`` is a required bool.
    """
    ids = payload.ids
    active = payload.active

    updated = 0
    not_found = 0
    # Compatibility counters remain in the response. Department state is
    # now resolved by QueueProfile availability reads/admission checks; it
    # no longer writes or restores profile.is_active.
    profiles_hidden_total = 0
    profiles_restored_total = 0

    for dept_id in ids:
        department = db.query(Department).filter(Department.id == dept_id).first()
        if not department:
            not_found += 1
            continue
        department.active = bool(active)
        updated += 1

    db.commit()

    action = "активировано" if active else "деактивировано"
    return {
        "success": True,
        "updated": updated,
        "not_found": not_found,
        "profiles_hidden": profiles_hidden_total,
        "profiles_restored": profiles_restored_total,
        "message": f"{action.capitalize()} {updated} отделений",
    }


# ==================== END BULK OPERATIONS ====================


@router.put("/{department_id}", response_model=dict)
def update_department(
    department_id: int,
    department_data: DepartmentUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Обновить отделение

    Доступно только для администраторов
    """
    department = db.query(Department).filter(Department.id == department_id).first()

    if not department:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Department with id {department_id} not found",
        )

    # Capture the title before applying a department update.
    old_name_ru = department.name_ru

    # Обновляем только переданные поля
    update_data = department_data.dict(exclude_unset=True)
    for field, value in update_data.items():
        setattr(department, field, value)

    # A title continues to follow the department-owned profile. Active
    # state remains a department fact and is resolved by the shared
    # QueueProfile availability policy; do not overwrite manual profile
    # archive intent.
    renamed = _sync_department_rename_to_own_profile(db, department, old_name_ru)
    active_sync = {"profiles_hidden": 0, "profiles_restored": 0}

    db.commit()
    db.refresh(department)

    return {
        "success": True,
        "data": DepartmentResponse.from_orm(department).dict(),
        "profile_sync": {
            "titles_synced": renamed,
            **active_sync,
        },
        "message": "Department updated successfully",
    }


@router.post("/{department_id}/initialize", response_model=dict, include_in_schema=False)
def initialize_department(
    department_id: int,
    integration: DepartmentIntegrationOptions | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Повторно синхронизировать отделение с очередями/услугами

    Позволяет принудительно создать настройки очередей, регистрацию и дефолтные услуги.
    """
    department = db.query(Department).filter(Department.id == department_id).first()

    if not department:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Department with id {department_id} not found",
        )

    integration_result = _ensure_department_integrations(db, department, integration)
    db.commit()
    db.refresh(department)

    return {
        "success": True,
        "data": DepartmentResponse.from_orm(department).dict(),
        "integration": integration_result,
        "message": "Department integrations initialized",
    }


def _department_delete_profiles_query(db: Session, department_keys: set[str]):
    return db.query(QueueProfile).filter(
        or_(
            QueueProfile.department_key.in_(department_keys),
            QueueProfile.key.in_(department_keys),
        )
    )


def _department_profile_membership_snapshot(
    profiles: list[QueueProfile], department_keys: set[str]
) -> dict[str, tuple[tuple[int, str, tuple[str, ...], str | None], ...]]:
    return {
        department_key: tuple(
            sorted(
                (
                    profile.id,
                    profile.key,
                    tuple(profile.queue_tags or []),
                    profile.department_key,
                )
                for profile in profiles
                if profile.key == department_key
                or profile.department_key == department_key
            )
        )
        for department_key in department_keys
    }


def _raise_stale_department_delete(db: Session) -> None:
    from app.crud.queue_owner_invariant import QueueProfileBindingChanged

    db.rollback()
    raise QueueProfileBindingChanged()


def _lock_department_delete_targets(
    db: Session, candidate_departments: list[Department]
) -> tuple[list[Department], dict[int, list[QueueProfile]]]:
    """Take one canonical owner-config lock set before cascade row locks.

    Single and bulk deletion share this preflight. Bulk deletion must collect
    every department/profile scope before locking any row, otherwise two
    batches can acquire overlapping department scopes in opposite orders.
    """
    if not candidate_departments:
        return [], {}

    from app.crud.queue_owner_invariant import lock_profile_binding_scopes

    department_snapshots = {
        department.id: department.key for department in candidate_departments
    }
    department_ids = set(department_snapshots)
    department_keys = set(department_snapshots.values())
    candidate_profiles = (
        _department_delete_profiles_query(db, department_keys)
        .order_by(QueueProfile.id)
        .populate_existing()
        .all()
    )
    candidate_membership = _department_profile_membership_snapshot(
        candidate_profiles, department_keys
    )

    queue_tags: set[str] = set()
    profile_department_keys: set[str] = set(department_keys)
    for department_key in department_keys:
        queue_tags.update(expand_queue_tags([department_key]))
    for profile in candidate_profiles:
        # Include the profile key as the 1:1 convention may be the only
        # link, and expand its persisted tags using the same specialty alias
        # rules as link writers.
        queue_tags.update(expand_queue_tags([profile.key]))
        queue_tags.update(
            expand_queue_tags(profile.queue_tags or [profile.key])
        )
        if profile.department_key:
            profile_department_keys.add(profile.department_key)

    try:
        lock_profile_binding_scopes(
            db,
            queue_tags=queue_tags,
            department_keys=profile_department_keys,
        )
    except Exception:
        db.rollback()
        raise

    departments = (
        db.query(Department)
        .filter(Department.id.in_(department_ids))
        .order_by(Department.id)
        .with_for_update()
        .populate_existing()
        .all()
    )
    if (
        {department.id: department.key for department in departments}
        != department_snapshots
    ):
        _raise_stale_department_delete(db)

    linked_profiles = (
        _department_delete_profiles_query(db, department_keys)
        .order_by(QueueProfile.id)
        .with_for_update()
        .populate_existing()
        .all()
    )
    if (
        _department_profile_membership_snapshot(linked_profiles, department_keys)
        != candidate_membership
    ):
        _raise_stale_department_delete(db)

    profiles_by_department = {
        department.id: [
            profile
            for profile in linked_profiles
            if profile.key == department.key
            or profile.department_key == department.key
        ]
        for department in departments
    }
    return departments, profiles_by_department


def _department_delete_block_report(
    db: Session, department, linked_profiles: list[QueueProfile]
) -> list[dict]:
    """RQ-13.a (D-06/S-11/D-02): per-profile impact rows for a department
    whose linked profiles still own queue history (any day), waiting
    patients, active routing mappings, or active permanent public addresses.
    The caller has already acquired the union of owner-config scopes and
    locked/revalidated every linked profile before recomputing usage facts.
    Shared by single and bulk delete."""
    from app.api.v1.endpoints.registrar_integration._queue_profiles import (
        _profile_link_counts,
    )
    blocked_links: list[dict] = []
    linked_profiles = sorted(linked_profiles, key=lambda item: item.key)
    for linked_profile in linked_profiles:
        counts = _profile_link_counts(db, linked_profile)
        if any(
            counts[field] > 0
            for field in (
                "entries_total",
                "active_public_addresses",
                "active_doctors",
                "active_queue_resources",
            )
        ):
            blocked_links.append(
                {
                    "profile_key": linked_profile.key,
                    "daily_queues": counts["daily_queues"],
                    "entries_waiting": counts["entries_waiting"],
                    "entries_total": counts["entries_total"],
                    "active_public_addresses": counts["active_public_addresses"],
                    "active_doctors": counts["active_doctors"],
                    "active_queue_resources": counts["active_queue_resources"],
                }
            )
    return blocked_links


def _delete_department_cascade(db: Session, department) -> dict:
    """Shared cascade cleanup for a department whose deletion is allowed:
    unlinks services, removes DepartmentService/QueueSettings/RegSettings
    and the 1:1 QueueProfile, then deletes the department row. No commit —
    the caller owns the transaction (single delete commits once; bulk
    delete commits once after the whole loop)."""
    cleaned = {"services": 0, "department_services": 0, "queue_settings": 0,
               "registration_settings": 0, "queue_profile": False}

    # Clear department_key from services
    from app.models.service import Service
    services = db.query(Service).filter(Service.department_key == department.key).all()
    for svc in services:
        svc.department_key = None
        cleaned["services"] += 1

    # Delete DepartmentService links
    dept_services = db.query(DepartmentService).filter(
        DepartmentService.department_id == department.id
    ).all()
    for ds in dept_services:
        db.delete(ds)
        cleaned["department_services"] += 1

    # Delete DepartmentQueueSettings
    queue_settings = db.query(DepartmentQueueSettings).filter(
        DepartmentQueueSettings.department_id == department.id
    ).first()
    if queue_settings:
        db.delete(queue_settings)
        cleaned["queue_settings"] = 1

    # Delete DepartmentRegistrationSettings
    reg_settings = db.query(DepartmentRegistrationSettings).filter(
        DepartmentRegistrationSettings.department_id == department.id
    ).first()
    if reg_settings:
        db.delete(reg_settings)
        cleaned["registration_settings"] = 1

    # Delete associated QueueProfile
    from app.models.queue_profile import QueueProfile
    queue_profile = db.query(QueueProfile).filter(
        QueueProfile.key == department.key
    ).first()
    if queue_profile:
        db.delete(queue_profile)
        cleaned["queue_profile"] = True

    db.delete(department)
    return cleaned


@router.delete("/{department_id}", response_model=dict)
def delete_department(
    department_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Удалить отделение

    Доступно только для администраторов.
    PR-22: cascades cleanup — clears department_key from services, deletes
    DepartmentService/DepartmentQueueSettings/DepartmentRegistrationSettings,
    and deletes associated QueueProfile.
    """
    department = (
        db.query(Department)
        .filter(Department.id == department_id)
        .populate_existing()
        .first()
    )

    if not department:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Department with id {department_id} not found",
        )

    departments, profiles_by_department = _lock_department_delete_targets(
        db, [department]
    )
    department = departments[0]

    # RQ-13.a (D-06/S-11/D-02): a department whose linked profiles still
    # own queue history, waiting patients, active routing mappings, or
    # active permanent public addresses cannot be hard-deleted — the
    # profile cascade would remove a live booking target. Same significant-link bar as
    # the profile hard-delete guard (RQ-12.b), computed live from the
    # same SSOT at execution time (stale-data protection by construction).
    blocked_links = _department_delete_block_report(
        db, department, profiles_by_department[department.id]
    )
    if blocked_links:
        total_waiting = sum(b["entries_waiting"] for b in blocked_links)
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "error": "department_has_queue_history",
                "message": (
                    "Нельзя удалить отделение: связанные вкладки очередей "
                    "содержат записи, активные назначения врачей/ресурсов "
                    "или постоянные ссылки. "
                    "Деактивируйте отделение вместо удаления."
                ),
                "waiting_patients": total_waiting,
                "profiles": blocked_links,
            },
        )

    cleaned = _delete_department_cascade(db, department)
    db.commit()

    logger.info(
        f"Deleted department '{department.name_ru}' (cascade: {cleaned})"
    )

    return {
        "success": True,
        "message": f"Department '{department.name_ru}' deleted successfully",
        "cascade": cleaned,
    }


@router.post("/{department_id}/toggle", response_model=dict)
def toggle_department(
    department_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """
    Переключить активность отделения

    Доступно только для администраторов
    """
    department = db.query(Department).filter(Department.id == department_id).first()

    if not department:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Department with id {department_id} not found",
        )

    # Toggle the department only. Profile manual archive state is separate.
    department.active = not department.active
    # Preserve the response shape; no QueueProfile.is_active rows are
    # changed by a department toggle.
    profile_sync = {"profiles_hidden": 0, "profiles_restored": 0}
    db.commit()
    db.refresh(department)

    status_text = "активировано" if department.active else "деактивировано"

    return {
        "success": True,
        "data": DepartmentResponse.from_orm(department).dict(),
        "profile_sync": profile_sync,
        "message": f"Department '{department.name_ru}' {status_text}",
    }


# ============================================================
# УПРАВЛЕНИЕ УСЛУГАМИ ОТДЕЛЕНИЯ
# ============================================================


@router.post("/{department_id}/services/{service_id}", response_model=dict)
def add_service_to_department(
    department_id: int,
    service_id: int,
    data: DepartmentServiceCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Добавить услугу в отделение"""
    # Проверки
    department = db.query(Department).filter(Department.id == department_id).first()
    if not department:
        raise HTTPException(status_code=404, detail="Department not found")

    service = db.query(Service).filter(Service.id == service_id).first()
    if not service:
        raise HTTPException(status_code=404, detail="Service not found")

    # Проверка дубликатов
    existing = (
        db.query(DepartmentService)
        .filter(
            DepartmentService.department_id == department_id,
            DepartmentService.service_id == service_id,
        )
        .first()
    )
    if existing:
        raise HTTPException(
            status_code=400, detail="Service already added to department"
        )

    # Создание привязки
    dept_service = DepartmentService(
        department_id=department_id, service_id=service_id, **data.dict()
    )
    db.add(dept_service)
    db.commit()
    db.refresh(dept_service)

    return {"success": True, "message": f"Service '{service.name}' added to department"}


@router.delete("/{department_id}/services/{service_id}", response_model=dict)
def remove_service_from_department(
    department_id: int,
    service_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Удалить услугу из отделения"""
    dept_service = (
        db.query(DepartmentService)
        .filter(
            DepartmentService.department_id == department_id,
            DepartmentService.service_id == service_id,
        )
        .first()
    )

    if not dept_service:
        raise HTTPException(status_code=404, detail="Service not found in department")

    db.delete(dept_service)
    db.commit()

    return {"success": True, "message": "Service removed from department"}


# ============================================================
# УПРАВЛЕНИЕ НАСТРОЙКАМИ ОЧЕРЕДИ
# ============================================================


@router.get("/{department_id}/settings/queue", response_model=dict)
def get_queue_settings(
    department_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить настройки очереди отделения"""
    settings = (
        db.query(DepartmentQueueSettings)
        .filter(DepartmentQueueSettings.department_id == department_id)
        .first()
    )

    if not settings:
        raise HTTPException(status_code=404, detail="Queue settings not found")

    return {
        "success": True,
        "data": {
            "enabled": settings.enabled,
            "queue_type": settings.queue_type,
            "queue_prefix": settings.queue_prefix,
            "max_daily_queue": settings.max_daily_queue,
            "max_concurrent_queue": settings.max_concurrent_queue,
            "avg_wait_time": settings.avg_wait_time,
            "show_on_display": settings.show_on_display,
            "auto_close_time": settings.auto_close_time,
        },
    }


@router.put("/{department_id}/settings/queue", response_model=dict)
def update_queue_settings(
    department_id: int,
    data: DepartmentQueueSettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Обновить настройки очереди отделения"""
    settings = (
        db.query(DepartmentQueueSettings)
        .filter(DepartmentQueueSettings.department_id == department_id)
        .first()
    )

    if not settings:
        # Если настроек нет, создаем их
        settings = DepartmentQueueSettings(department_id=department_id)
        db.add(settings)
        # Не делаем commit здесь, он будет ниже

    # Обновление полей
    for field, value in data.dict(exclude_unset=True).items():
        setattr(settings, field, value)

    db.commit()
    db.refresh(settings)

    return {"success": True, "message": "Queue settings updated"}


# ============================================================
# ОБЗОР СТАТИСТИКИ ОТДЕЛЕНИЙ
# ============================================================


def _legacy_departments_overview_payload(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """Получить обзор статистики всех отделений"""
    departments = db.query(Department).order_by(Department.display_order).all()

    totals = {
        "departments": len(departments),
        "active": len([d for d in departments if d.active]),
        "queue_enabled": 0,
        "appointments_today": 0,
        "visits_today": 0,
    }

    departments_overview = []
    for dept in departments:
        # Получаем настройки очереди
        queue_settings = (
            db.query(DepartmentQueueSettings)
            .filter(DepartmentQueueSettings.department_id == dept.id)
            .first()
        )

        # Получаем настройки регистрации
        reg_settings = (
            db.query(DepartmentRegistrationSettings)
            .filter(DepartmentRegistrationSettings.department_id == dept.id)
            .first()
        )

        # Получаем услуги отделения
        dept_services = (
            db.query(DepartmentService)
            .filter(DepartmentService.department_id == dept.id)
            .all()
        )

        # Получаем врачей отделения
        doctors = db.query(Doctor).filter(Doctor.department_id == dept.id).all()

        # Подсчитываем сегодняшние записи
        from datetime import date

        today = date.today()

        # Записи на сегодня
        appointments_today = (
            db.query(Appointment)
            .filter(Appointment.department_id == dept.id, Appointment.date == today)
            .count()
        )

        # Визиты на сегодня
        visits_today = (
            db.query(Visit)
            .filter(Visit.department_id == dept.id, Visit.created_at >= today)
            .count()
        )

        # Записи в очереди на сегодня
        queue_entries_today = 0
        if queue_settings:
            totals["queue_enabled"] += 1

        totals["appointments_today"] += appointments_today
        totals["visits_today"] += visits_today

        departments_overview.append(
            {
                "key": dept.key,
                "stats": {
                    "appointments_today": appointments_today,
                    "visits_today": visits_today,
                    "queue_entries_today": queue_entries_today,
                    "services": len(dept_services),
                    "doctors": len(doctors),
                },
                "integrations": {
                    "has_queue_settings": queue_settings is not None,
                    "has_registration_settings": reg_settings is not None,
                    "has_services": len(dept_services) > 0,
                    "has_service_category": bool(dept_services),  # Упрощенно
                    "queue_prefix": (
                        queue_settings.queue_prefix if queue_settings else None
                    ),
                    "start_number": (
                        queue_settings.start_number_online if queue_settings else None
                    ),
                    "max_per_day": (
                        queue_settings.max_daily_queue if queue_settings else None
                    ),
                },
            }
        )

    return {
        "success": True,
        "data": {"totals": totals, "departments": departments_overview},
    }


# P0-4 FIX (ENDPOINT-VALIDATION-AUDIT):
# A DUPLICATE initialize_department handler was previously defined here
# (lines 956-1077 in the pre-fix file). It accepted `payload: dict[str, Any]`
# (unvalidated body) and was dead code — FastAPI uses first-registration-
# wins, so the canonical handler at line 574 (which accepts
# `integration: DepartmentIntegrationOptions | None` and is properly
# typed) was always the one executed.
# The duplicate was marked `# noqa: F811  # manual-review: intentional
# redefinition for compatibility` but the "compatibility" claim was
# incorrect — both handlers registered the same route, only the first
# could ever be reached. Removed the dead duplicate. This also removes
# one P0 unvalidated-body endpoint (admin_departments.py:957 was on the
# P0 list with `payload: dict[str, Any] | None`).


# ============================================================
# УПРАВЛЕНИЕ НАСТРОЙКАМИ РЕГИСТРАЦИИ
# ============================================================


@router.get("/{department_id}/settings/registration", response_model=dict)
def get_registration_settings(
    department_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить настройки регистрации отделения"""
    settings = (
        db.query(DepartmentRegistrationSettings)
        .filter(DepartmentRegistrationSettings.department_id == department_id)
        .first()
    )

    if not settings:
        raise HTTPException(status_code=404, detail="Registration settings not found")

    return {
        "success": True,
        "data": {
            "online_booking_enabled": settings.online_booking_enabled,
            "requires_confirmation": settings.requires_confirmation,
            "min_booking_hours": settings.min_booking_hours,
            "max_booking_days": settings.max_booking_days,
            "auto_assign_doctor": settings.auto_assign_doctor,
            "allow_walkin": settings.allow_walkin,
        },
    }


@router.put("/{department_id}/settings/registration", response_model=dict)
def update_registration_settings(
    department_id: int,
    data: DepartmentRegistrationSettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Обновить настройки регистрации отделения"""
    settings = (
        db.query(DepartmentRegistrationSettings)
        .filter(DepartmentRegistrationSettings.department_id == department_id)
        .first()
    )

    if not settings:
        # Если настроек нет, создаем их
        settings = DepartmentRegistrationSettings(department_id=department_id)
        db.add(settings)

    # Обновление полей
    for field, value in data.dict(exclude_unset=True).items():
        setattr(settings, field, value)

    db.commit()
    db.refresh(settings)

    return {"success": True, "message": "Registration settings updated"}


# ============================================================
# УПРАВЛЕНИЕ ВРАЧАМИ ОТДЕЛЕНИЯ
# ============================================================


@router.get("/{department_id}/doctors", response_model=dict)
def get_department_doctors(
    department_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить список врачей отделения"""
    department = db.query(Department).filter(Department.id == department_id).first()
    if not department:
        raise HTTPException(status_code=404, detail="Department not found")

    doctors = db.query(Doctor).filter(Doctor.department_id == department_id).all()

    return {
        "success": True,
        "data": [
            {
                "id": doctor.id,
                "user_id": doctor.user_id,
                "name": doctor.user.full_name if doctor.user else None,
                "specialty": doctor.specialty,
            }
            for doctor in doctors
        ],
        "count": len(doctors),
    }


@router.post("/{department_id}/doctors/{doctor_id}", response_model=dict)
def assign_doctor_to_department(
    department_id: int,
    doctor_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Назначить врача в отделение"""
    department = db.query(Department).filter(Department.id == department_id).first()
    if not department:
        raise HTTPException(status_code=404, detail="Department not found")

    doctor = db.query(Doctor).filter(Doctor.id == doctor_id).first()
    if not doctor:
        raise HTTPException(status_code=404, detail="Doctor not found")

    # QD-1.1 (queue resource role cleanup, Codex round-4 P2): sentinel-
    # linked resource rows are read-only — assignment would expose them
    # through the department doctor list and mutate queue machinery.
    _reject_sentinel_linked_doctor(db, doctor)

    # Назначение
    doctor.department_id = department_id
    db.commit()
    db.refresh(doctor)

    return {
        "success": True,
        "message": f"Doctor assigned to department '{department.name_ru}'",
    }


@router.delete("/{department_id}/doctors/{doctor_id}", response_model=dict)
def remove_doctor_from_department(
    department_id: int,
    doctor_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Убрать врача из отделения"""
    doctor = (
        db.query(Doctor)
        .filter(Doctor.id == doctor_id, Doctor.department_id == department_id)
        .first()
    )

    if not doctor:
        raise HTTPException(
            status_code=404, detail="Doctor not found in this department"
        )

    # QD-1.1 (queue resource role cleanup, Codex round-4 P2): sentinel-
    # linked resource rows are read-only — see the assign handler.
    _reject_sentinel_linked_doctor(db, doctor)

    # Убираем привязку
    doctor.department_id = None
    db.commit()

    return {"success": True, "message": "Doctor removed from department"}

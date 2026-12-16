"""
API endpoints для файловой системы
"""

import io
import json
import logging
import os
import shutil
import tempfile
from datetime import datetime, timedelta
from typing import Any, NoReturn

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import StreamingResponse
from sqlalchemy import ColumnElement, desc, func
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_roles
from app.core.audit import extract_model_changes
from app.core.i18n import t  # noqa: F401
from app.models.clinic import Doctor
from app.models.file_system import File as StoredFile
from app.models.file_system import FileStatus, FileType
from app.models.user import User
from app.models.visit import Visit
from app.schemas.file_system import (
    FileExportRequest,
    FileExportResponse,
    FileImportRequest,
    FileImportResponse,
    FileList,
    FileOut,
    FileSearchRequest,
    FileSearchResponse,
    FileShareCreate,
    FileShareOut,
    FileStats,
    FileUploadRequest,
)
from app.services.file_system_api_service import FileSystemApiService
from app.services.file_system_service import (
    DERMATOLOGY_PHOTO_REQUIRED_TAGS,
    PROTECTED_FILE_DOMAIN_TAGS,
    get_file_system_service,
)
from app.services.visit_state_checks import is_terminal_visit
from app.utils.file_validator import validate_upload_file

router = APIRouter()
logger = logging.getLogger(__name__)

_DERMATOLOGY_SPECIALTIES = ("derma", "dermatology", "dermatologist")


def _is_dermatology_user(user: User) -> bool:
    return str(getattr(user, "role", "")).strip().casefold() == "derma"


def _dermatology_visit_is_owned(
    db: Session,
    current_user: User,
    *,
    patient_id: int | None,
    visit_id: int | None,
) -> bool:
    if patient_id is None or visit_id is None:
        return False

    return (
        db.query(Visit.id)
        .join(Doctor, Doctor.id == Visit.doctor_id)
        .filter(
            Visit.id == visit_id,
            Visit.patient_id == patient_id,
            Doctor.user_id == current_user.id,
            Doctor.active.is_(True),
            func.lower(Doctor.specialty).in_(_DERMATOLOGY_SPECIALTIES),
        )
        .first()
        is not None
    )


def _require_dermatology_file_visit_access(
    db: Session, current_user: User, file_obj: Any
) -> None:
    if not _dermatology_visit_is_owned(
        db,
        current_user,
        patient_id=file_obj.patient_id,
        visit_id=file_obj.visit_id,
    ):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="File not found or access denied",
        )


def _require_dermatology_visit_mutable(db: Session, *, visit_id: int | None) -> None:
    """DERMAGALLERY-BE-008: terminal visits keep read-only photo history.

    Ownership is checked by the caller; this guard only answers whether the
    owned visit still accepts gallery writes. ``closed``/``canceled``/
    ``expired`` are terminal in the canonical visit state machine, so the
    dermatology gallery must not upload or delete photos for them.
    """
    if visit_id is None:
        return
    visit_status = db.query(Visit.status).filter(Visit.id == visit_id).scalar()
    if isinstance(visit_status, str) and is_terminal_visit(visit_status):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Visit is closed; dermatology photos are read-only",
        )


# Dermatology visit-photo domain predicate (review follow-up to #3478/#3479).
# A dermatology photo is the only file class the dermatology gallery may
# list and the skin-analysis endpoint may consume: an image explicitly
# tagged with BOTH the specialty tag and the media-class tag (the pair is
# owned by app.services.file_system_service together with the versioned
# DERMA_PHOTO_DOMAIN_TAG protected stamp). The predicate is enforced
# server-side (query level for lists, item level for the AI path), so the
# gallery's client-side MIME check is defense-in-depth instead of the
# boundary.


def _dermatology_photo_tag_predicates(
    model: type[StoredFile],
) -> list[ColumnElement[bool]]:
    """Query-level «tags contain every required tag» (exact-token match).

    ``StoredFile.tags`` — Text-колонка с JSON-массивом, поэтому закавыченный
    token-``contains`` повторяет exact-token паттерн
    ``file_tags_exclusion_predicate`` (одна классификация файла на всех
    поверхностях) вместо наивного substring-поиска. NULL-теги предикат
    не проходят — fail-closed в сторону «не показать».
    """
    return [
        model.tags.contains(json.dumps(tag), autoescape=True)
        for tag in DERMATOLOGY_PHOTO_REQUIRED_TAGS
    ]


IMPORT_ARCHIVE_READ_CHUNK_BYTES = 1024 * 1024


def raise_file_system_internal_error(action: str, exc: Exception) -> NoReturn:
    logger.error(
        "File system endpoint failed action=%s error_type=%s",
        action,
        type(exc).__name__,
    )
    raise HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail="Internal server error",
    ) from exc


async def _read_limited_import_archive(file: UploadFile, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total_size = 0

    while True:
        chunk = await file.read(IMPORT_ARCHIVE_READ_CHUNK_BYTES)
        if not chunk:
            break

        total_size += len(chunk)
        if total_size > max_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Import archive is too large",
            )
        chunks.append(chunk)

    if total_size == 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Import archive is empty",
        )

    return b"".join(chunks)


@router.post("/upload", response_model=FileOut)
async def upload_file(
    request: Request,
    file: UploadFile = File(...),
    title: str | None = Form(None),
    description: str | None = Form(None),
    file_type: str = Form(...),
    permission: str = Form("private"),
    patient_id: int | None = Form(None),
    appointment_id: int | None = Form(None),
    visit_id: int | None = Form(None),
    emr_id: int | None = Form(None),
    folder_id: int | None = Form(None),
    tags: str | None = Form(None),
    expires_at: datetime | None = Form(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor", "derma")),
):
    """Загрузить файл"""
    try:
        # ✅ SECURITY: Validate file (magic number, size, type)
        is_valid, error_msg, file_info = await validate_upload_file(file)

        if not is_valid:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"File validation failed: {error_msg}",
            )

        if _is_dermatology_user(current_user):
            if patient_id is None or visit_id is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Patient and visit are required for dermatology files",
                )
            if permission.strip().casefold() != "private":
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Dermatology files must remain private",
                )
            if not _dermatology_visit_is_owned(
                db,
                current_user,
                patient_id=patient_id,
                visit_id=visit_id,
            ):
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Visit not found or access denied",
                )
            _require_dermatology_visit_mutable(db, visit_id=visit_id)

        # Парсим теги
        tags_list = []
        if tags:
            tags_list = [tag.strip() for tag in tags.split(",") if tag.strip()]

        # FILES-AUDIT-28 P1: validate patient_id ownership
        # M5.2: centralized authorization
        from app.services.authorization.staff import staff_authorization_service

        if patient_id is not None and not staff_authorization_service.has_permission(
            current_user, "patient:write"
        ):
            from app.models.patient import Patient

            patient = db.query(Patient).filter(Patient.id == patient_id).first()
            if not patient:
                raise HTTPException(status_code=404, detail=t("patient.not_found"))
            if current_user.role in ("Doctor", "cardio", "derma", "dentist"):
                # Doctor/Visit are module-level imports; the historical local
                # re-imports shadowed them for the rest of the function and
                # made later references raise UnboundLocalError on paths that
                # skip this block (patient_id=None).
                doctor = (
                    db.query(Doctor).filter(Doctor.user_id == current_user.id).first()
                )
                if doctor:
                    has_visit = (
                        db.query(Visit)
                        .filter(
                            Visit.patient_id == patient_id, Visit.doctor_id == doctor.id
                        )
                        .first()
                    )
                    if not has_visit:
                        raise HTTPException(
                            status_code=403, detail="Нет доступа к данному пациенту"
                        )

        # DERMAFILE-BE-001 (audit #3892, group 13): a doctor-scoped role must
        # own the submitted visit itself, not merely hold *any* visit for the
        # same patient. Without this guard a generic Doctor could attach a
        # file to another doctor's visit of the same patient, and with
        # ``patient_id`` omitted (which skips the block above entirely) to
        # any visit at all. Dermatologist uploads are already validated by
        # the stricter ``_dermatology_visit_is_owned`` predicate above;
        # ``patient:write`` holders (Admin, Registrar) keep the existing
        # trusted-attachment policy.
        if (
            visit_id is not None
            and not _is_dermatology_user(current_user)
            and not staff_authorization_service.has_permission(
                current_user, "patient:write"
            )
        ):
            owned_visit = (
                db.query(Visit.id)
                .join(Doctor, Doctor.id == Visit.doctor_id)
                .filter(
                    Visit.id == visit_id,
                    Doctor.user_id == current_user.id,
                    Doctor.active.is_(True),
                )
                .first()
            )
            if owned_visit is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Visit not found or access denied",
                )

        # Создаем данные для загрузки
        file_data = FileUploadRequest(
            filename=file.filename or "unknown",
            file_type=file_type,
            title=title,
            description=description,
            permission=permission,
            patient_id=patient_id,
            appointment_id=appointment_id,
            visit_id=visit_id,
            emr_id=emr_id,
            folder_id=folder_id,
            tags=tags_list,
            expires_at=expires_at,
        )

        # Получаем сервис
        service = get_file_system_service()

        # Загружаем файл
        uploaded_file = service.upload_file(db, file, file_data, current_user.id)
        FileSystemApiService(db).finalize_file_create_audit(
            request=request,
            user_id=current_user.id,
            uploaded_file=uploaded_file,
        )

        return FileOut.from_orm(uploaded_file)

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("upload_file", e)


@router.get("/statistics", response_model=FileStats)
async def get_file_statistics(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor")),
):
    """Получить статистику файлов"""
    try:
        service = get_file_system_service()
        stats = service.get_file_statistics(db, current_user.id)

        return FileStats(**stats)

    except Exception as e:
        raise_file_system_internal_error("get_file_statistics", e)


@router.get("/{file_id}", response_model=FileOut)
async def get_file(
    file_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor", "Patient", "derma")),
):
    """Получить информацию о файле"""
    try:
        if _is_dermatology_user(current_user):
            from app.crud.file_system import file as file_crud

            candidate = file_crud.get(db, id=file_id)
            if not candidate:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Файл не найден или нет доступа",
                )
            _require_dermatology_file_visit_access(db, current_user, candidate)

        service = get_file_system_service()
        # Dermatology visit photos are a protected file domain (review
        # follow-up P2-3): after the derma branch has enforced visit ownership
        # above, the specialty-surface read is allowed to pass the protected
        # boundary (same contract as delete_file's allow_protected_domain).
        file_obj = service.get_file(
            db,
            file_id,
            current_user.id,
            allow_protected_domain=_is_dermatology_user(current_user),
        )

        if not file_obj:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Файл не найден или нет доступа",
            )

        return FileOut.from_orm(file_obj)

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("get_file", e)


@router.get("/{file_id}/download", response_model=dict[str, Any])
async def download_file(
    file_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor", "Patient", "derma")),
):
    """Скачать файл"""
    try:
        if _is_dermatology_user(current_user):
            from app.crud.file_system import file as file_crud

            candidate = file_crud.get(db, id=file_id)
            if not candidate:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Файл не найден или нет доступа",
                )
            _require_dermatology_file_visit_access(db, current_user, candidate)

        service = get_file_system_service()
        # Protected-domain bypass mirrors the derma branch of GET /files/{id}:
        # visit ownership is enforced above, so the specialty-surface download
        # may pass the boundary (dermatology visit photos, review P2-3).
        file_content, filename, mime_type = service.download_file(
            db,
            file_id,
            current_user.id,
            allow_protected_domain=_is_dermatology_user(current_user),
        )

        return StreamingResponse(
            io.BytesIO(file_content),
            media_type=mime_type,
            headers={"Content-Disposition": f"attachment; filename={filename}"},
        )

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("download_file", e)


@router.get("/{file_id}/preview", response_model=dict[str, Any])
async def preview_file(
    file_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor", "Patient", "derma")),
):
    """Предварительный просмотр файла"""
    try:
        if _is_dermatology_user(current_user):
            from app.crud.file_system import file as file_crud

            candidate = file_crud.get(db, id=file_id)
            if not candidate:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Файл не найден или нет доступа",
                )
            _require_dermatology_file_visit_access(db, current_user, candidate)

        service = get_file_system_service()
        # Protected-domain bypass mirrors the derma branch of GET /files/{id}:
        # visit ownership is enforced above, so the specialty-surface preview
        # may pass the boundary (dermatology visit photos, review P2-3).
        file_obj = service.get_file(
            db,
            file_id,
            current_user.id,
            allow_protected_domain=_is_dermatology_user(current_user),
        )

        if not file_obj:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Файл не найден или нет доступа",
            )

        # Проверяем, поддерживается ли предварительный просмотр
        if not file_obj.mime_type.startswith(("image/", "text/", "application/pdf")):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Предварительный просмотр не поддерживается для этого типа файла",
            )

        file_content, filename, mime_type = service.download_file(
            db,
            file_id,
            current_user.id,
            allow_protected_domain=_is_dermatology_user(current_user),
        )

        return StreamingResponse(
            io.BytesIO(file_content),
            media_type=mime_type,
            headers={
                "Content-Disposition": f"inline; filename={filename}",
                # FILES-AUDIT-28 P0-3: prevent content-type sniffing (SVG XSS)
                "X-Content-Type-Options": "nosniff",
            },
        )

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("preview_file", e)


@router.post("/search", response_model=FileSearchResponse)
async def search_files(
    search_request: FileSearchRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor", "Patient")),
):
    """Поиск файлов"""
    try:
        service = get_file_system_service()
        files, total, facets = service.search_files(db, search_request, current_user.id)

        # Вычисляем количество страниц
        pages = (total + search_request.size - 1) // search_request.size

        return FileSearchResponse(
            files=[FileOut.from_orm(f) for f in files],
            total=total,
            page=search_request.page,
            size=search_request.size,
            pages=pages,
            facets=facets,
        )

    except Exception as e:
        raise_file_system_internal_error("search_files", e)


@router.get("/", response_model=FileList)
async def get_files(
    file_type: str | None = Query(None, description="Тип файла"),
    patient_id: int | None = Query(None, description="ID пациента"),
    appointment_id: int | None = Query(None, description="ID записи"),
    visit_id: int | None = Query(None, description="ID визита"),
    emr_id: int | None = Query(None, description="ID медкарты"),
    folder_id: int | None = Query(None, description="ID папки"),
    page: int = Query(1, ge=1, description="Номер страницы"),
    size: int = Query(20, ge=1, le=100, description="Размер страницы"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor", "Patient", "derma")),
):
    """Получить список файлов.

    Для дерматолога поверхность является доменной (галерея фото визита):
    возвращаются ТОЛЬКО фото дерматологического осмотра его визита —
    изображения с тегами ``dermatology`` и ``photo`` (file_type=image).
    Остальные файлы визита остаются доступными через generic-поверхности
    (Admin/Doctor/Patient) без изменений.
    """
    try:
        from app.crud.file_system import file

        # Определяем владельца файлов — M5.2: centralized authorization
        from app.services.authorization.staff import staff_authorization_service

        owner_id = current_user.id
        dermatology_photo_scope = False
        if _is_dermatology_user(current_user):
            if patient_id is None or visit_id is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Patient and visit are required for dermatology file lists",
                )
            if not _dermatology_visit_is_owned(
                db,
                current_user,
                patient_id=patient_id,
                visit_id=visit_id,
            ):
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Visit not found or access denied",
                )
            dermatology_photo_scope = True
        elif staff_authorization_service.can_manage_files(current_user):
            owner_id = None  # Admin sees all files

        if dermatology_photo_scope:
            # Доменный предикат (follow-up ревью #3478/#3479): derma-ветка
            # возвращает ТОЛЬКО фото визита — изображения с тегами
            # dermatology+photo. Фильтр на уровне запроса, total считается
            # из того же запроса (консистентная пагинация); MIME-фильтр
            # галереи — вторая линия, а не граница. Generic-поверхности не
            # изменяются.
            photo_query = db.query(StoredFile).filter(
                StoredFile.status != FileStatus.DELETED,
                StoredFile.patient_id == patient_id,
                StoredFile.visit_id == visit_id,
                StoredFile.owner_id == owner_id,
                StoredFile.file_type == FileType.IMAGE,
                *_dermatology_photo_tag_predicates(StoredFile),
            )
            total = photo_query.count()
            files = (
                photo_query.order_by(desc(StoredFile.created_at), desc(StoredFile.id))
                .offset((page - 1) * size)
                .limit(size)
                .all()
            )
        else:
            files = file.get_multi(
                db=db,
                skip=(page - 1) * size,
                limit=size,
                file_type=file_type,
                patient_id=patient_id,
                appointment_id=appointment_id,
                visit_id=visit_id,
                emr_id=emr_id,
                folder_id=folder_id,
                owner_id=owner_id,
                # Protected-domain boundary (dental-media etc.): tagged clinical
                # rows never appear on the generic list surface — excluded at the
                # query level so pagination stays consistent.
                exclude_tags=sorted(PROTECTED_FILE_DOMAIN_TAGS),
            )

            total = FileSystemApiService(db).count_files(
                file_model=file.model,
                owner_id=owner_id,
                file_type=file_type,
                patient_id=patient_id,
                appointment_id=appointment_id,
                visit_id=visit_id,
                emr_id=emr_id,
                emr_record_id=None,
                folder_id=folder_id,
                exclude_tags=sorted(PROTECTED_FILE_DOMAIN_TAGS),
            )
        pages = (total + size - 1) // size

        return FileList(
            files=[FileOut.from_orm(f) for f in files],
            total=total,
            page=page,
            size=size,
            pages=pages,
        )

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("get_files", e)


@router.put("/{file_id}", response_model=FileOut)
async def update_file(
    request: Request,
    file_id: int,
    title: str | None = Form(None),
    description: str | None = Form(None),
    permission: str | None = Form(None),
    tags: str | None = Form(None),
    expires_at: datetime | None = Form(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor")),
):
    """Обновить файл"""
    try:
        from app.crud.file_system import file
        from app.schemas.file_system import FileUpdate

        # Получаем файл
        db_file = file.get(db, id=file_id)
        if not db_file:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Файл не найден"
            )

        # Проверяем права доступа
        if db_file.owner_id != current_user.id and current_user.role != "Admin":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Нет прав для изменения файла",
            )

        # Protected-domain boundary (dental-media etc.): metadata/permission/tag
        # changes must go through the owning specialty surface, otherwise a
        # generic update could retag or unprotect a clinical file.
        get_file_system_service().ensure_generic_surface_allowed(db_file)

        # Парсим теги
        tags_list = None
        if tags is not None:
            tags_list = (
                [tag.strip() for tag in tags.split(",") if tag.strip()] if tags else []
            )

        # Создаем данные для обновления
        update_data = FileUpdate(
            title=title,
            description=description,
            permission=permission,
            tags=tags_list,
            expires_at=expires_at,
        )

        # ✅ AUDIT LOG: Сохраняем старые данные перед обновлением
        old_data, _ = extract_model_changes(db_file, None)

        # Обновляем файл
        updated_file = file.update(db, db_obj=db_file, obj_in=update_data)
        FileSystemApiService(db).finalize_file_update_audit(
            request=request,
            user_id=current_user.id,
            file_id=file_id,
            old_data=old_data,
            updated_file=updated_file,
            description=f"Обновлен файл ID={file_id}: {updated_file.filename}",
        )

        return FileOut.from_orm(updated_file)

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("update_file", e)


@router.put("/{file_id}/content", response_model=FileOut)
async def replace_file_content(
    request: Request,
    file_id: int,
    file: UploadFile = File(...),
    change_description: str | None = Form(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor")),
):
    """
    ✅ CERTIFICATION: Заменить содержимое файла с версионированием.
    Создает версию старого файла перед заменой и сохраняет SHA256 хеш.
    """
    try:
        service = get_file_system_service()

        # Заменяем содержимое файла (создает версию автоматически)
        updated_file = service.replace_file_content(
            db, file_id, file, current_user.id, change_description
        )
        FileSystemApiService(db).finalize_file_update_audit(
            request=request,
            user_id=current_user.id,
            file_id=file_id,
            old_data=None,  # Старая версия сохранена в FileVersion
            updated_file=updated_file,
            description=(
                f"Заменено содержимое файла ID={file_id}: {updated_file.filename} "
                f"(хеш: {updated_file.file_hash[:8]}...)"
            ),
        )

        return FileOut.from_orm(updated_file)

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("replace_file_content", e)


@router.delete("/{file_id}", response_model=dict[str, Any])
async def delete_file(
    request: Request,
    file_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor", "derma")),
):
    """Удалить файл"""
    try:
        # ✅ Получаем файл перед удалением для логирования
        from app.crud.file_system import file as file_crud

        db_file = file_crud.get(db, id=file_id)
        if not db_file:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Файл не найден"
            )

        if _is_dermatology_user(current_user):
            _require_dermatology_file_visit_access(db, current_user, db_file)
            _require_dermatology_visit_mutable(db, visit_id=db_file.visit_id)

        # Сохраняем данные для аудита перед удалением
        old_data, _ = extract_model_changes(db_file, None)
        filename = db_file.filename

        # ✅ FIX: Выполняем удаление ПЕРЕД логированием аудита
        # Protected-domain bypass follows the delete_file specialty-surface
        # contract (dental precedent): the derma branch has enforced visit
        # ownership above, so dermatology visit photos stay deletable from
        # the owning visit while remaining fail-closed for everyone else
        # (review follow-up P2-3).
        service = get_file_system_service()
        success = service.delete_file(
            db,
            file_id,
            current_user.id,
            allow_protected_domain=_is_dermatology_user(current_user),
        )

        if not success:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Файл не найден или нет прав для удаления",
            )

        FileSystemApiService(db).finalize_file_delete_audit(
            request=request,
            user_id=current_user.id,
            file_id=file_id,
            old_data=old_data,
            filename=filename,
        )

        return {"success": True, "message": "Файл удален"}

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("delete_file", e)


@router.post("/{file_id}/share", response_model=FileShareOut)
async def create_file_share(
    file_id: int,
    share_data: FileShareCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor")),
):
    """Создать совместное использование файла"""
    try:
        service = get_file_system_service()
        share = service.create_file_share(
            db, file_id, share_data.dict(), current_user.id
        )

        return FileShareOut.from_orm(share)

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("create_file_share", e)


@router.get("/{file_id}/shares", response_model=list[FileShareOut])
async def get_file_shares(
    file_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor")),
):
    """Получить совместные использования файла"""
    try:
        # Проверяем права доступа
        from app.crud.file_system import file, file_share

        db_file = file.get(db, id=file_id)
        if not db_file or db_file.owner_id != current_user.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Нет прав для просмотра совместных использований",
            )

        # Protected-domain boundary (dental-media etc.): share management of
        # clinical files must go through the owning specialty surface.
        get_file_system_service().ensure_generic_surface_allowed(db_file)

        shares = file_share.get_file_shares(db, file_id=file_id)

        return [FileShareOut.from_orm(share) for share in shares]

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("get_file_shares", e)


@router.post("/export", response_model=FileExportResponse)
async def export_files(
    export_request: FileExportRequest,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor")),
):
    """Экспортировать файлы в архив"""
    try:
        service = get_file_system_service()
        archive_path = service.export_files(db, export_request, current_user.id)

        # Создаем временный файл для ответа
        temp_file = tempfile.NamedTemporaryFile(
            delete=False, suffix=f".{export_request.format}"
        )
        shutil.copy2(archive_path, temp_file.name)
        temp_file.close()

        # Удаляем исходный файл
        os.unlink(archive_path)

        return FileExportResponse(
            export_id=f"export_{datetime.now().strftime('%Y%m%d_%H%M%S')}",
            # SECURITY (CodeQL py/path-injection #449): os.path.basename strips
            # any directory components from the server-generated temp_file.name,
            # ensuring the download_url is a clean filename. The temp file is
            # created by tempfile.NamedTemporaryFile (server-side), so the path
            # is not user-controlled — but CodeQL cannot prove that. os.path.basename
            # is a recognized sanitizer that breaks the taint chain.
            download_url=f"/api/v1/files/download-export/{os.path.basename(temp_file.name)}",
            expires_at=datetime.now() + timedelta(hours=24),
        )

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("export_files", e)


@router.post("/import", response_model=FileImportResponse)
async def import_files(
    file: UploadFile = File(...),
    target_folder_id: int | None = Form(None),
    overwrite_existing: bool = Form(False),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin", "Doctor")),
):
    """Импортировать файлы из архива"""
    try:
        # Читаем содержимое файла
        service = get_file_system_service()
        file_content = await _read_limited_import_archive(
            file, service.max_import_archive_size
        )

        # Определяем формат архива
        file_format = "zip"  # По умолчанию ZIP
        if file.filename:
            if file.filename.endswith(".tar.gz"):
                file_format = "tar.gz"
            elif file.filename.endswith(".tar"):
                file_format = "tar"

        if file_format != "zip":
            raise HTTPException(
                status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                detail="Only ZIP imports are supported",
            )

        # Создаем запрос на импорт
        import_request = FileImportRequest(
            import_data=file_content,
            format=file_format,
            target_folder_id=target_folder_id,
            overwrite_existing=overwrite_existing,
        )

        result = await service.import_files(db, import_request, current_user.id)

        return FileImportResponse(**result)

    except HTTPException:
        raise
    except Exception as e:
        raise_file_system_internal_error("import_files", e)


@router.post("/cleanup", response_model=dict[str, Any])
async def cleanup_files(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """Очистить истекшие файлы"""
    try:
        service = get_file_system_service()
        cleaned_count = service.cleanup_expired_files(db)

        return {
            "success": True,
            "message": f"Очищено {cleaned_count} истекших файлов",
            "cleaned_count": cleaned_count,
        }

    except Exception as e:
        raise_file_system_internal_error("cleanup_files", e)

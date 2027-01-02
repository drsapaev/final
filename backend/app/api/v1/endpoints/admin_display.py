"""
API endpoints для управления табло в админ панели
"""

import logging
import shutil
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    File,
    HTTPException,
    Request,
    Response,
    UploadFile,
    status,
)
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_roles
from app.core.rate_limiter import limiter
from app.crud.display_config import (
    ensure_default_display_config,
)
from app.crud.display_config import (
    get_display_board as crud_get_display_board,
)
from app.crud.display_config import (
    get_display_boards as crud_get_display_boards,
)
from app.crud.display_config import (
    get_display_themes as crud_get_display_themes,
)
from app.crud.display_config import (
    update_display_board as crud_update_display_board,
)
from app.models.display_config import (
    DisplayAnnouncement,
    DisplayBanner,
    DisplayBoard,
    DisplayBoardDevice,
    DisplayTheme,
    DisplayVideo,
)
from app.models.user import User
from app.schemas.display_config import DisplayBoardUpdate
from app.schemas.display_device import (
    ApproveMonitor,
    DisplayBoardDeviceCreatedResponse,
    DisplayBoardDeviceCreateRequest,
    DisplayBoardDeviceResponse,
    MonitorRooms,
    PairingStatus,
)
from app.schemas.misc_endpoints import (
    DisplayBannerRequest,
    DisplayStatsResponse,
    DisplayTestRequest,
    DisplayTestResponse,
)
from app.services import display_pairing, display_rooms
from app.services.display_device_credentials import (
    DISPLAY_DEVICE_ACTIVE,
    create_display_board_device,
    revoke_display_board_device,
    rotate_display_board_device,
)
from app.services.display_websocket import get_display_manager

router = APIRouter()
logger = logging.getLogger(__name__)

ADMIN_DISPLAY_PUBLIC_ERROR = "Internal server error"
DISPLAY_DEVICE_ADMIN_ROLES = ("Admin", "SuperAdmin")


def _admin_display_http_error(exc: Exception) -> HTTPException:
    logger.warning(
        "Admin display endpoint failed error_type=%s",
        type(exc).__name__,
    )
    return HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail=ADMIN_DISPLAY_PUBLIC_ERROR,
    )


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _serialize_banner(banner: DisplayBanner) -> dict[str, Any]:
    return {
        "id": banner.id,
        "board_id": banner.board_id,
        "title": banner.title,
        "description": banner.description,
        "image_url": banner.image_url,
        "link_url": banner.link_url,
        "display_order": banner.display_order,
        "display_duration": banner.display_duration,
        "start_date": _iso(banner.start_date),
        "end_date": _iso(banner.end_date),
        "language": banner.language,
        "active": banner.active,
        "created_at": _iso(banner.created_at),
    }


def _serialize_video(video: DisplayVideo) -> dict[str, Any]:
    return {
        "id": video.id,
        "board_id": video.board_id,
        "title": video.title,
        "description": video.description,
        "video_url": video.video_url,
        "thumbnail_url": video.thumbnail_url,
        "duration_seconds": video.duration_seconds,
        "file_size_mb": video.file_size_mb,
        "video_format": video.video_format,
        "display_order": video.display_order,
        "loop_count": video.loop_count,
        "start_date": _iso(video.start_date),
        "end_date": _iso(video.end_date),
        "active": video.active,
        "created_at": _iso(video.created_at),
    }


def _serialize_board(board: DisplayBoard) -> dict[str, Any]:
    return {
        "id": board.id,
        "name": board.name,
        "display_name": board.display_name,
        "location": board.location,
        "theme": board.theme,
        "show_patient_names": board.show_patient_names,
        "show_doctor_photos": board.show_doctor_photos,
        "queue_display_count": board.queue_display_count,
        "show_announcements": board.show_announcements,
        "show_banners": board.show_banners,
        "show_videos": board.show_videos,
        "call_display_duration": board.call_display_duration,
        "sound_enabled": board.sound_enabled,
        "voice_announcements": board.voice_announcements,
        "voice_language": board.voice_language,
        "volume_level": board.volume_level,
        "colors": board.colors,
        "active": board.active,
        "created_at": _iso(board.created_at),
        "updated_at": _iso(board.updated_at),
        "banners": [_serialize_banner(item) for item in getattr(board, "banners", [])],
        "videos": [_serialize_video(item) for item in getattr(board, "videos", [])],
    }


def _serialize_theme(theme: DisplayTheme) -> dict[str, Any]:
    return {
        "id": theme.id,
        "name": theme.name,
        "display_name": theme.display_name,
        "css_variables": theme.css_variables,
        "font_family": theme.font_family,
        "font_sizes": theme.font_sizes,
        "background_config": theme.background_config,
        "active": theme.active,
        "is_default": theme.is_default,
        "created_at": _iso(theme.created_at),
        "updated_at": _iso(theme.updated_at),
    }


# ===================== УПРАВЛЕНИЕ ТАБЛО =====================


@router.get("/display/boards", response_model=list[dict[str, Any]])
def get_display_boards(
    active_only: bool = True,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить список табло"""
    try:
        ensure_default_display_config(db)
        boards = crud_get_display_boards(db, active_only=active_only)
        logger.info(
            "[FIX:DISPLAY] Loaded display boards",
            extra={"active_only": active_only, "count": len(boards)},
        )
        return [_serialize_board(board) for board in boards]
    except Exception as e:
        raise _admin_display_http_error(e) from e


@router.get("/display/boards/{board_id}", response_model=dict[str, Any])
def get_display_board(
    board_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить конфигурацию табло"""
    try:
        ensure_default_display_config(db)
        board = crud_get_display_board(db, board_id)
        if not board:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Табло с ID {board_id} не найдено",
            )
        logger.info("[FIX:DISPLAY] Loaded board %s", board_id)
        return _serialize_board(board)
    except HTTPException:
        raise
    except Exception as e:
        raise _admin_display_http_error(e) from e


@router.put("/display/boards/{board_id}", response_model=dict[str, Any])
def update_display_board(
    board_id: int,
    board_data: DisplayBoardUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Обновить настройки табло"""
    try:
        ensure_default_display_config(db)
        payload = board_data.model_dump(exclude_unset=True)
        updated_board = crud_update_display_board(db, board_id, payload)
        if not updated_board:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Табло с ID {board_id} не найдено",
            )
        logger.info(
            "[FIX:DISPLAY] Updated board %s",
            board_id,
            extra={"fields": sorted(payload.keys())},
        )
        # DISPLAYPRIVACY-BE-001 (audit PR #3961): успешное обновление
        # show_patient_names обязано инвалидировать per-worker кэш формата
        # имён — иначе устаревший 'full' продолжает раскрывать имена на
        # живом табло до рестарта. Локальный сброс синхронный; другие
        # воркеры получают best-effort control-сообщение (nameformat_ctl).
        if "show_patient_names" in payload:
            try:
                get_display_manager().invalidate_name_format_cache(updated_board.name)
            except Exception as hook_exc:
                logger.warning(
                    "DISPLAYPRIVACY-BE-001: name-format cache invalidation "
                    "hook failed (board update stays committed): %s",
                    hook_exc,
                )
        return {
            "success": True,
            "message": "Настройки табло обновлены",
            "board_id": board_id,
            "board": _serialize_board(updated_board),
        }
    except HTTPException:
        raise
    except Exception as e:
        raise _admin_display_http_error(e) from e


@router.get("/display/cabinets", response_model=list[str])
def display_cabinets(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles(*DISPLAY_DEVICE_ADMIN_ROLES)),
):
    return display_rooms.cabinet_catalog(db)


@router.post("/display/boards/{board_id}/devices/pair", response_model=PairingStatus)
@limiter.limit("10/minute")
def approve_tv_pairing(
    board_id: int,
    body: ApproveMonitor,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles(*DISPLAY_DEVICE_ADMIN_ROLES)),
):
    response.headers["Cache-Control"] = "no-store"
    board = crud_get_display_board(db, board_id)
    if not board or not board.active:
        raise HTTPException(404, "Active board not found")
    display_rooms.validate_rooms(db, body.cabinets)
    display_pairing.approve(
        body.verification_code, board_id=board.id, admin_id=current_user.id,
        name=body.device_name, cabinets=body.cabinets,
    )
    return PairingStatus(status="approved", board_name=board.name)


@router.put("/display/boards/{board_id}/devices/{device_id}/cabinets", response_model=MonitorRooms)
async def change_tv_cabinets(
    board_id: int,
    device_id: int,
    body: MonitorRooms,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles(*DISPLAY_DEVICE_ADMIN_ROLES)),
):
    device = db.query(DisplayBoardDevice).filter_by(
        id=device_id, board_id=board_id, status=DISPLAY_DEVICE_ACTIVE
    ).with_for_update().first()
    if device is None or not device.board.active:
        raise HTTPException(404, "Active device not found")
    board_name = device.board.name
    display_rooms.validate_rooms(db, body.cabinets)
    display_rooms.save_rooms(db, device_id, body.cabinets, current_user.id)
    db.commit()
    # A data-free invalidation forces an authoritative snapshot on every worker.
    await get_display_manager().broadcast_to_board(board_name, {"type": "queue_update", "data": {}})
    return body


@router.get(
    "/display/boards/{board_id}/devices",
    response_model=list[DisplayBoardDeviceResponse],
)
def list_display_board_devices(
    board_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles(*DISPLAY_DEVICE_ADMIN_ROLES)),
):
    """List device metadata without returning any stored credential material."""
    board = db.query(DisplayBoard).filter(DisplayBoard.id == board_id).first()
    if board is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Board not found")
    devices = (
        db.query(DisplayBoardDevice)
        .filter(DisplayBoardDevice.board_id == board_id)
        .order_by(DisplayBoardDevice.id)
        .all()
    )
    rooms = display_rooms.load_rooms(db, {device.id for device in devices})
    return [
        DisplayBoardDeviceResponse(
            cabinets=rooms[device.id],
            id=device.id,
            board_id=device.board_id,
            device_name=device.device_name,
            status=device.status,
            last_connected_at=device.last_connected_at,
            created_at=device.created_at,
            rotated_at=device.rotated_at,
        )
        for device in devices
    ]


@router.post(
    "/display/boards/{board_id}/devices",
    response_model=DisplayBoardDeviceCreatedResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_display_board_device_endpoint(
    board_id: int,
    body: DisplayBoardDeviceCreateRequest,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles(*DISPLAY_DEVICE_ADMIN_ROLES)),
):
    """Create a board device; return its random credential only in this response."""
    response.headers["Cache-Control"] = "no-store"
    board = db.query(DisplayBoard).filter(DisplayBoard.id == board_id).first()
    if board is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Board not found")
    device, secret = create_display_board_device(
        db,
        board=board,
        device_name=body.device_name,
        created_by=int(current_user.id),
    )
    return DisplayBoardDeviceCreatedResponse(
        id=device.id,
        board_id=device.board_id,
        device_name=device.device_name,
        status=device.status,
        secret=secret,
    )


@router.post(
    "/display/boards/{board_id}/devices/{device_id}/rotate",
    response_model=DisplayBoardDeviceCreatedResponse,
)
def rotate_display_board_device_endpoint(
    board_id: int,
    device_id: int,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles(*DISPLAY_DEVICE_ADMIN_ROLES)),
):
    """Replace a device credential and invalidate every previously issued JWT."""
    response.headers["Cache-Control"] = "no-store"
    device = (
        db.query(DisplayBoardDevice)
        .filter(
            DisplayBoardDevice.id == device_id,
            DisplayBoardDevice.board_id == board_id,
        )
        .first()
    )
    if device is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Device not found")
    secret = rotate_display_board_device(db, device)
    return DisplayBoardDeviceCreatedResponse(
        id=device.id,
        board_id=device.board_id,
        device_name=device.device_name,
        status=device.status,
        secret=secret,
    )


@router.delete("/display/devices/{device_id}", status_code=status.HTTP_204_NO_CONTENT)
def revoke_display_board_device_endpoint(
    device_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles(*DISPLAY_DEVICE_ADMIN_ROLES)),
):
    """Revoke one display device and terminate its already-issued JWT grants."""
    device = (
        db.query(DisplayBoardDevice)
        .filter(DisplayBoardDevice.id == device_id)
        .first()
    )
    if device is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Device not found")
    revoke_display_board_device(db, device)


# ===================== БАННЕРЫ =====================


@router.get("/display/boards/{board_id}/banners", response_model=dict[str, Any])
def get_display_banners(
    board_id: int,
    active_only: bool = True,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить баннеры табло"""
    try:
        # DISPLAYBANNER-BE-001 (audit PR #3961): реальное чтение вместо
        # заглушки. Список [] под response_model=dict[str, Any] не проходит
        # FastAPI-валидацию (риск 500 на пустой коллекции); несуществующее
        # табло — честная 404.
        board = db.query(DisplayBoard).filter(DisplayBoard.id == board_id).first()
        if not board:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Табло {board_id} не найдено",
            )
        query = db.query(DisplayBanner).filter(DisplayBanner.board_id == board_id)
        if active_only:
            query = query.filter(DisplayBanner.active.is_(True))
        rows = query.order_by(
            DisplayBanner.display_order.asc(), DisplayBanner.id.asc()
        ).all()
        banners = [_serialize_banner(row) for row in rows]
        return {"banners": banners, "total": len(banners)}
    except HTTPException:
        raise
    except Exception as e:
        raise _admin_display_http_error(e) from e


def _serialize_banner(row: DisplayBanner) -> dict[str, Any]:
    """DISPLAYBANNER-BE-001: единая сериализация строки баннера."""
    return {
        "id": row.id,
        "board_id": row.board_id,
        "title": row.title,
        "description": row.description,
        "image_url": row.image_url,
        "link_url": row.link_url,
        "display_order": row.display_order,
        "display_duration": row.display_duration,
        "start_date": row.start_date.isoformat() if row.start_date else None,
        "end_date": row.end_date.isoformat() if row.end_date else None,
        "language": row.language,
        "active": row.active,
    }


def _create_display_banner_internal(
    board_id: int,
    banner_data: DisplayBannerRequest,
    db: Session,
) -> DisplayBanner:
    """DISPLAYBANNER-BE-001 (audit PR #3961): реальная персистентность
    вместо фиктивного ``banner_id: 1``. Тело — полиморфный словарь
    (ValidatedDictBase); типизированные поля баннера читаются из
    payload с честной валидацией: title обязателен, длины соответствуют
    модели DisplayBanner."""
    payload = banner_data.model_dump()

    title = payload.get("title")
    if not isinstance(title, str) or not title.strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Поле 'title' обязательно для баннера",
        )
    title = title.strip()[:200]

    description = payload.get("description")
    if description is not None and not isinstance(description, str):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Поле 'description' должно быть строкой",
        )

    def _opt_str(key: str, cap: int) -> str | None:
        value = payload.get(key)
        if value is None:
            return None
        if not isinstance(value, str) or len(value) > cap:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Поле '{key}' должно быть строкой до {cap} символов",
            )
        return value

    def _opt_int(key: str, default: int, low: int, high: int) -> int:
        value = payload.get(key)
        if value is None:
            return default
        if not isinstance(value, int) or isinstance(value, bool):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Поле '{key}' должно быть целым числом",
            )
        if value < low or value > high:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Поле '{key}' вне диапазона {low}..{high}",
            )
        return value

    language = payload.get("language") or "ru"
    if not isinstance(language, str) or len(language) > 5:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Поле 'language' должно быть строкой до 5 символов",
        )
    active = payload.get("active")
    if active is None:
        active = True
    if not isinstance(active, bool):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Поле 'active' должно быть булевым",
        )

    banner = DisplayBanner(
        board_id=board_id,
        title=title,
        description=description,
        image_url=_opt_str("image_url", 500),
        link_url=_opt_str("link_url", 500),
        display_order=_opt_int("display_order", 0, 0, 100000),
        display_duration=_opt_int("display_duration", 10, 1, 86400),
        language=language,
        active=active,
    )
    db.add(banner)
    db.commit()
    db.refresh(banner)
    return banner


@router.post("/display/boards/{board_id}/banners", response_model=dict[str, Any])
def create_display_banner(
    board_id: int,
    banner_data: DisplayBannerRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Создать баннер для табло"""
    try:
        board = db.query(DisplayBoard).filter(DisplayBoard.id == board_id).first()
        if not board:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Табло {board_id} не найдено",
            )
        banner = _create_display_banner_internal(board_id, banner_data, db)
        return {
            "success": True,
            "message": "Баннер создан",
            "banner_id": banner.id,
            "banner": _serialize_banner(banner),
        }
    except HTTPException:
        raise
    except Exception as e:
        raise _admin_display_http_error(e) from e


@router.post("/display/upload-banner", response_model=dict[str, Any])
def upload_banner_image(
    file: UploadFile = File(...), current_user: User = Depends(require_roles("Admin"))
):
    """Загрузить изображение для баннера"""
    try:
        # Проверяем тип файла
        if not file.content_type.startswith("image/"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Файл должен быть изображением",
            )

        # Проверяем размер файла (макс 10MB)
        if file.size > 10 * 1024 * 1024:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Размер файла не должен превышать 10MB",
            )

        # Создаем директорию
        upload_dir = Path("static/uploads/banners")
        upload_dir.mkdir(parents=True, exist_ok=True)

        # Сохраняем файл
        import uuid

        file_extension = file.filename.split(".")[-1] if file.filename else "png"
        filename = f"{uuid.uuid4()}.{file_extension}"
        file_path = upload_dir / filename

        with file_path.open("wb") as buffer:
            shutil.copyfileobj(file.file, buffer)

        banner_url = f"/static/uploads/banners/{filename}"

        return {
            "success": True,
            "banner_url": banner_url,
            "filename": filename,
            "size": file.size,
        }

    except HTTPException:
        raise
    except Exception as e:
        raise _admin_display_http_error(e) from e


# ===================== ТЕМЫ =====================


@router.get("/display/themes", response_model=list[dict[str, Any]])
def get_display_themes(
    active_only: bool = True,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить темы оформления табло"""
    try:
        ensure_default_display_config(db)
        themes = crud_get_display_themes(db, active_only=active_only)
        logger.info(
            "[FIX:DISPLAY] Loaded display themes",
            extra={"active_only": active_only, "count": len(themes)},
        )
        return [_serialize_theme(theme) for theme in themes]

    except Exception as e:
        raise _admin_display_http_error(e) from e


# ===================== ТЕСТИРОВАНИЕ ТАБЛО =====================


@router.post("/display/boards/{board_id}/test", response_model=DisplayTestResponse)
async def test_display_board(
    board_id: int,
    test_data: DisplayTestRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
) -> DisplayTestResponse:
    """Проверить выбранное зарегистрированное устройство."""
    target = (
        db.query(DisplayBoard, DisplayBoardDevice.status)
        .join(DisplayBoardDevice, DisplayBoardDevice.board_id == DisplayBoard.id)
        .filter(DisplayBoard.id == board_id, DisplayBoardDevice.id == test_data.device_id)
        .first()
    )
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Display device not found")
    board, device_status = target
    if not board.active or device_status != DISPLAY_DEVICE_ACTIVE:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Display device is inactive")

    rooms = display_rooms.load_rooms(db, {test_data.device_id})[test_data.device_id]
    if rooms == []:
        raise HTTPException(409, "Select cabinets for this monitor")
    # A newly saved profile may not have reached the TV's settings poll yet.
    board_name = board.name
    audio_profile = {
        "sound_enabled": board.sound_enabled,
        "voice_announcements": board.voice_announcements,
        "voice_language": board.voice_language,
        "volume_level": board.volume_level,
    }
    # The wait for a browser acknowledgment does not need a DB transaction.
    db.close()
    return await get_display_manager().test_device(
        board_name, test_data.device_id, test_data.test_type,
        audio_profile=audio_profile,
        **({"cabinet": rooms[0]} if rooms and test_data.test_type == "call" else {}),
    )


# ===================== СТАТИСТИКА ТАБЛО =====================


@router.get("/display/stats", response_model=DisplayStatsResponse)
def get_display_stats(
    days_back: int = 7,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Получить статистику табло"""
    try:
        ensure_default_display_config(db)
        boards = crud_get_display_boards(db, active_only=False)
        total_boards = len(boards)
        active_boards = len([board for board in boards if board.active])
        total_banners = db.query(DisplayBanner).count()
        total_announcements = db.query(DisplayAnnouncement).count()
        by_board = {
            board.name: {
                "calls": None,
                "announcements": db.query(DisplayAnnouncement)
                .filter(DisplayAnnouncement.board_id == board.id)
                .count(),
                "uptime": None,
            }
            for board in boards
        }
        return {
            "total_boards": total_boards,
            "active_boards": active_boards,
            "total_calls_today": None,
            "total_announcements": total_announcements,
            "total_banners": total_banners,
            "uptime_percentage": None,
            "by_board": by_board,
        }
    except Exception as e:
        raise _admin_display_http_error(e) from e

"""
Сервис для получения информации о врачах и отделениях
Используется для улучшения уведомлений с реальными данными
"""

import logging
from typing import Any

from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from app.core.specialties import specialty_variants
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.department import Department
from app.models.visit import Visit

logger = logging.getLogger(__name__)


def _escape_like(value: str) -> str:
    """Escape user input so ``%`` and ``_`` are matched literally.

    NOTIFYDOCSPECWILDCARD-BE-001: specialty filters interpolated the raw
    request value into ``ILIKE('%...%')``, so a user could match unrelated
    rows with ``%``/``_`` patterns.
    """
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class DoctorInfoService:
    """Сервис для получения информации о врачах и отделениях"""

    def __init__(self, db: Session):
        self.db = db

    # ===================== ИНФОРМАЦИЯ О ВРАЧАХ =====================

    def get_doctor_full_info(
        self, doctor_id: int, *, strict: bool = False
    ) -> dict[str, Any] | None:
        """Получает полную информацию о враче.

        ``strict=True`` is the API contract: a missing row returns ``None``
        and an unexpected ORM/DB error is re-raised instead of being masked
        by the notification-friendly synthetic profile. Callers that build
        human-readable notification text keep the lenient default.
        """
        try:
            doctor = self.db.query(Doctor).filter(Doctor.id == doctor_id).first()
            if not doctor:
                if strict:
                    return None
                return {
                    "id": doctor_id,
                    "full_name": f"Врач #{doctor_id}",
                    "specialization": "Неизвестно",
                    "department": "Неизвестно",
                    "cabinet": None,
                    "phone": None,
                    "email": None,
                    "is_active": False,
                    "experience_years": None,
                }

            # Получаем информацию о пользователе
            user_info = {}
            if doctor.user:
                # NOTIFYDOCPHONEPROFILE-BE-001: User has no phone column;
                # the contact number lives on the one-to-one UserProfile.
                user_info = {
                    "full_name": doctor.user.full_name or doctor.user.username,
                    "phone": (
                        doctor.user.profile.phone if doctor.user.profile else None
                    ),
                    "email": doctor.user.email,
                    "is_active": doctor.user.is_active,
                }
            else:
                user_info = {
                    "full_name": f"Врач #{doctor.id}",
                    "phone": None,
                    "email": None,
                    "is_active": False,
                }

            # Получаем информацию об отделении по специальности
            # NOTIFYDOCDEPARTMENTFK-BE-001: the configured Department row is
            # the source of truth; specialty derivation is only the fallback.
            department_info = None
            if doctor.department_id:
                department_info = self.get_department_info_by_id(doctor.department_id)
            if department_info is None:
                department_info = self.get_department_info(doctor.specialty)

            return {
                "id": doctor.id,
                "full_name": user_info["full_name"],
                "specialization": doctor.specialty or "Врач общей практики",
                "department": (
                    department_info["name"] if department_info else "Общее отделение"
                ),
                "department_id": doctor.department_id,
                "specialty": doctor.specialty,
                "experience_years": doctor.experience_years,
                "cabinet": {"number": doctor.cabinet, "floor": None, "building": None},
                "phone": user_info["phone"],
                "email": user_info["email"],
                "is_active": user_info["is_active"] and doctor.active,
                "price_default": (
                    float(doctor.price_default) if doctor.price_default else None
                ),
                "max_online_per_day": doctor.max_online_per_day,
            }

        except Exception as e:
            logger.error(f"Ошибка получения информации о враче {doctor_id}: {e}")
            if strict:
                # NOTIFYDOCDBFAILMASK-BE-001: a strict API read must not
                # turn a database outage into a plausible synthetic doctor.
                raise
            return {
                "id": doctor_id,
                "full_name": f"Врач #{doctor_id}",
                "specialization": "Неизвестно",
                "department": "Неизвестно",
                "cabinet": None,
                "phone": None,
                "email": None,
                "is_active": False,
                "experience_years": None,
            }

    def get_doctor_by_user_id(self, user_id: int) -> dict[str, Any] | None:
        """Получает информацию о враче по ID пользователя"""
        try:
            doctor = self.db.query(Doctor).filter(Doctor.user_id == user_id).first()
            if doctor:
                return self.get_doctor_full_info(doctor.id)
            return None
        except Exception as e:
            logger.error(f"Ошибка получения врача по user_id {user_id}: {e}")
            return None

    def get_doctors_by_specialization(
        self, specialization: str, *, active_only: bool = True
    ) -> list[dict[str, Any]]:
        """Получает список врачей по специализации"""
        try:
            # D-1 canonical vocabulary (Codex round-7 P2): every dental-family
            # spelling matches — a legacy 'stomatology' request still finds
            # canonical 'dentistry' rows after 0049.
            # NOTIFYDOCSPECWILDCARD-BE-001: escape user input before wrapping
            # it in wildcards so ``%``/``_`` cannot broaden the match.
            predicates = [
                Doctor.specialty.ilike(f"%{_escape_like(variant)}%", escape="\\")
                for variant in specialty_variants(specialization)
            ]
            filters = [or_(*predicates)]
            if active_only:
                filters.append(Doctor.active.is_(True))
            doctors = (
                self.db.query(Doctor)
                .filter(and_(*filters))
                .order_by(Doctor.id.asc())
                .all()
            )

            return self._serialize_doctor_rows(doctors)
        except Exception as e:
            logger.error(
                f"Ошибка получения врачей по специализации {specialization}: {e}"
            )
            return []

    def get_all_doctors(self, *, active_only: bool = True) -> list[dict[str, Any]]:
        """Получает всех врачей, не только по фильтру.

        NOTIFYDOCLISTEMPTY-BE-001: the unfiltered API branch used to hardcode
        an empty list instead of querying Doctor rows.
        """
        try:
            query = self.db.query(Doctor)
            if active_only:
                query = query.filter(Doctor.active.is_(True))
            doctors = query.order_by(Doctor.id.asc()).all()
            return self._serialize_doctor_rows(doctors)
        except Exception as e:
            logger.error(f"Ошибка получения списка врачей: {e}")
            return []

    def _serialize_doctor_rows(self, doctors: list[Doctor]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for doctor in doctors:
            info = self.get_doctor_full_info(doctor.id)
            if info is not None:
                rows.append(info)
        return rows

    # ===================== ИНФОРМАЦИЯ ОБ ОТДЕЛЕНИЯХ =====================

    def _serialize_department(self, department: Department) -> dict[str, Any]:
        """Serialize a Department registry row into the API DTO shape.

        NOTIFYDOCDEPTDTO-BE-001: DepartmentInfoResponse requires ``id`` and
        ``is_active``; specialty-derived dictionaries cannot supply either.
        """
        active_doctors = [d for d in (department.doctors or []) if d.active]
        return {
            "id": department.id,
            "name": department.name_ru,
            "description": department.description,
            "is_active": bool(department.active),
            "specialty": department.key,
            "doctors_count": len(active_doctors),
            "active_doctors": [d.id for d in active_doctors],
            "cabinets": sorted({d.cabinet for d in active_doctors if d.cabinet}),
        }

    def get_department_info_by_id(self, department_id: int) -> dict[str, Any] | None:
        """Resolve a department by its real Department.id.

        NOTIFYDOCDEPTID-BE-001: the endpoint used to pass this integer into
        ``get_department_info(specialty: str)``, where ``specialty_variants``
        raised on ``.strip()`` and the service swallowed it into a 404.
        """
        department = (
            self.db.query(Department).filter(Department.id == department_id).first()
        )
        if department is None:
            return None
        return self._serialize_department(department)

    def get_department_info(self, specialty: str) -> dict[str, Any] | None:
        """Получает информацию об отделении по специальности"""
        try:
            if not specialty:
                return None

            # Получаем врачей данной специальности
            # D-1 canonical vocabulary: any dental-family spelling finds
            # every family row.
            doctors = (
                self.db.query(Doctor)
                .filter(
                    and_(
                        Doctor.specialty.in_(specialty_variants(specialty)),
                        Doctor.active == True,
                    )
                )
                .all()
            )

            # Формируем информацию об отделении на основе специальности
            department_names = {
                "cardiology": "Кардиология",
                "dermatology": "Дерматология",
                "stomatology": "Стоматология",
                # D-1 (Codex round-5 P2): 0049 guarantees dental doctors
                # carry the canonical spelling — without this entry the
                # fallback rendered "Dentistry" instead of the localized
                # dental department name.
                "dentistry": "Стоматология",
                "therapy": "Терапия",
                "neurology": "Неврология",
                "pediatrics": "Педиатрия",
                "general": "Общая практика",
            }

            return {
                "id": None,
                "specialty": specialty,
                "name": department_names.get(specialty, specialty.title()),
                "is_active": bool(doctors),
                "doctors_count": len(doctors),
                "active_doctors": [d.id for d in doctors if d.active],
                "cabinets": list({d.cabinet for d in doctors if d.cabinet}),
                "description": f"Отделение {department_names.get(specialty, specialty)}",
            }

        except Exception as e:
            logger.error(f"Ошибка получения информации об отделении {specialty}: {e}")
            return None

    def get_department_by_name(self, name: str) -> dict[str, Any] | None:
        """Получает отделение по названию из реестра Department."""
        try:
            normalized = (name or "").strip()
            if not normalized:
                return None
            lowered = normalized.lower()

            # NOTIFYDOCDYNDEPT-BE-001: dynamically persisted departments are
            # the source of truth; the legacy six-label map is only a fallback
            # for specialty strings that have no Department row yet.
            department = (
                self.db.query(Department)
                .filter(
                    or_(
                        func.lower(Department.name_ru) == lowered,
                        func.lower(Department.name_uz) == lowered,
                        func.lower(Department.key) == lowered,
                    )
                )
                .first()
            )
            if department is not None:
                return self._serialize_department(department)

            name_to_specialty = {
                "кардиология": "cardiology",
                "дерматология": "dermatology",
                "стоматология": "stomatology",
                "терапия": "therapy",
                "неврология": "neurology",
                "педиатрия": "pediatrics",
            }

            specialty = name_to_specialty.get(lowered)
            if specialty:
                return self.get_department_info(specialty)
            return None
        except Exception as e:
            logger.error(f"Ошибка получения отделения по названию {name}: {e}")
            return None

    def get_all_departments(self) -> list[dict[str, Any]]:
        """Получает список всех отделений из реестра Department."""
        try:
            # NOTIFYDOCDEPTSOURCE-BE-001: the registry owns the list, so
            # doctorless configured departments are included and no synthetic
            # 'general' specialty department is invented from active doctors.
            departments = (
                self.db.query(Department)
                .order_by(Department.display_order.asc(), Department.id.asc())
                .all()
            )
            return [self._serialize_department(d) for d in departments]
        except Exception as e:
            logger.error(f"Ошибка получения списка отделений: {e}")
            return []

    # ===================== СПЕЦИАЛИЗИРОВАННЫЕ МЕТОДЫ =====================

    def get_appointment_doctor_info(
        self, appointment_id: int, appointment_type: str = "appointment"
    ) -> dict[str, Any]:
        """Получает информацию о враче для записи"""
        try:
            if appointment_type == "visit":
                appointment = (
                    self.db.query(Visit).filter(Visit.id == appointment_id).first()
                )
            else:
                appointment = (
                    self.db.query(Appointment)
                    .filter(Appointment.id == appointment_id)
                    .first()
                )

            if not appointment or not appointment.doctor_id:
                return {
                    "doctor": {
                        "full_name": "Врач не назначен",
                        "specialization": "Неизвестно",
                        "department": "Неизвестно",
                    },
                    "department": {"name": "Неизвестно"},
                }

            doctor_info = self.get_doctor_full_info(appointment.doctor_id)
            department_info = None
            appointment_department_id = getattr(appointment, "department_id", None)
            if appointment_department_id:
                department_info = self.get_department_info_by_id(
                    appointment_department_id
                )
            if department_info is None and doctor_info.get("department_id"):
                department_info = self.get_department_info_by_id(
                    doctor_info["department_id"]
                )
            if department_info is None and doctor_info["specialty"]:
                department_info = self.get_department_info(doctor_info["specialty"])

            return {
                "doctor": doctor_info,
                "department": department_info
                or {"name": "Неизвестно", "is_active": False},
            }

        except Exception as e:
            logger.error(
                f"Ошибка получения информации о враче для записи {appointment_id}: {e}"
            )
            return {
                "doctor": {
                    "full_name": "Ошибка получения данных",
                    "specialization": "Неизвестно",
                    "department": "Неизвестно",
                },
                "department": {"name": "Неизвестно"},
            }

    def get_doctors_by_department(
        self, department_name: str, *, active_only: bool = True
    ) -> list[dict[str, Any]]:
        """Получает врачей по названию отделения"""
        try:
            # Сначала находим отделение
            department = self.get_department_by_name(department_name)
            if not department:
                return []

            # Registry rows link doctors by department_id; specialty matching
            # remains the fallback for legacy rows without the FK.
            department_id = department.get("id")
            if department_id is not None:
                filters = [Doctor.department_id == department_id]
                if active_only:
                    filters.append(Doctor.active.is_(True))
                doctors = (
                    self.db.query(Doctor)
                    .filter(and_(*filters))
                    .order_by(Doctor.id.asc())
                    .all()
                )
                if doctors:
                    return self._serialize_doctor_rows(doctors)

            return self.get_doctors_by_specialization(
                department["specialty"], active_only=active_only
            )

        except Exception as e:
            logger.error(f"Ошибка получения врачей отделения {department_name}: {e}")
            return []

    def format_doctor_info_for_notification(self, doctor_info: dict[str, Any]) -> str:
        """Форматирует информацию о враче для уведомления"""
        try:
            name = doctor_info.get("full_name", "Неизвестный врач")
            specialization = doctor_info.get("specialization", "")
            department = doctor_info.get("department", "")
            cabinet = doctor_info.get("cabinet", {})

            # Формируем строку с информацией о враче
            result = name

            if specialization and specialization != "Неизвестно":
                result += f" ({specialization})"

            if department and department != "Неизвестно":
                result += f" - {department}"

            if cabinet and cabinet.get("number"):
                cabinet_info = f"каб. {cabinet['number']}"
                result += f" - {cabinet_info}"

            return result

        except Exception as e:
            logger.error(f"Ошибка форматирования информации о враче: {e}")
            return doctor_info.get("full_name", "Неизвестный врач")

    def format_department_info_for_notification(
        self, department_info: dict[str, Any]
    ) -> str:
        """Форматирует информацию об отделении для уведомления"""
        try:
            name = department_info.get("name", "Неизвестное отделение")
            doctors_count = department_info.get("doctors_count", 0)

            result = name
            if doctors_count > 0:
                result += f" ({doctors_count} врачей)"

            return result

        except Exception as e:
            logger.error(f"Ошибка форматирования информации об отделении: {e}")
            return department_info.get("name", "Неизвестное отделение")

    # ===================== КЭШИРОВАНИЕ =====================

    def get_cached_doctor_info(self, doctor_id: int) -> dict[str, Any]:
        """Получает информацию о враче с кэшированием"""
        # Здесь можно добавить кэширование через Redis или память
        # Пока возвращаем обычную информацию
        return self.get_doctor_full_info(doctor_id)

    def invalidate_doctor_cache(self, doctor_id: int):
        """Инвалидирует кэш информации о враче"""
        # Здесь можно добавить логику инвалидации кэша
        pass


# Глобальный экземпляр сервиса
def get_doctor_info_service(db: Session) -> DoctorInfoService:
    """Получить экземпляр сервиса информации о врачах"""
    return DoctorInfoService(db)

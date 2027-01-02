"""Core mixin for UserManagementService. Split from user_management_service.py."""

from __future__ import annotations

import logging
from collections.abc import Callable

from sqlalchemy.orm import joinedload

from app.crud.queue_owner_invariant import (
    QueueProfileBindingChanged,
    lock_profile_link_scopes,
)
from app.services.medical_specialty_catalog import (
    MedicalSpecialtyCatalogError,
)

# Module-level (NOT function-local): the `except PatientPhoneScopeConflict`
# clause in update_user() resolves this name at exception-handling time. A
# function-local import would make it a local variable and the clause would
# raise UnboundLocalError instead of matching (documented by the round-2 CI
# failure this comment references).
from app.services.patient_phone_scope import (
    PatientPhoneScopeConflict,
    lock_user_candidate_state,
)
from app.services.user_mgmt._base import *  # noqa: F401, F403
from app.services.user_mgmt._base import (
    MEDICAL_SPECIALTY_CATALOG_REMEDIATION,
    DoctorSpecialtyNotSelectableError,
    UserManagementServiceMixinBase,
)

logger = logging.getLogger(__name__)


class CoreMixin(UserManagementServiceMixinBase):
    """Core methods."""

    def __init__(self):
        # TODO(DB_ROLES): Move permissions to role_permissions table in Phase 4
        self.default_permissions = {
            "Admin": ["*"],  # Все права
            "Doctor": [
                "patients:read",
                "patients:write",
                "appointments:read",
                "appointments:write",
                "emr:read",
                "emr:write",
                "prescriptions:read",
                "prescriptions:write",
                "schedules:read",
                "schedules:write",
            ],
            # E-4 (Receptionist alias removal): the legacy 'Receptionist'
            # entry was removed — canonical Registrar is the front-desk role
            # (REC track; stored Receptionist rows = 0, §4.1.27).
            "Cashier": [
                "payments:read",
                "payments:write",
                "patients:read",
                "appointments:read",
            ],
            "Lab": [
                "patients:read",
                "emr:read",
                "lab_results:read",
                "lab_results:write",
            ],
            "Patient": [
                "profile:read",
                "profile:write",
                "appointments:read",
                "payments:read",
            ],
        }

    def _count_other_active_admins(self, db: Session, exclude_user_id: int) -> int:
        return (
            db.query(User)
            .filter(
                and_(
                    User.role == "Admin",
                    User.is_active == True,
                    User.id != exclude_user_id,
                )
            )
            .count()
        )

    def _count_other_active_superadmins(self, db: Session, exclude_user_id: int) -> int:
        return (
            db.query(User)
            .filter(
                and_(
                    User.role == "Admin",
                    User.is_active == True,
                    User.is_superuser == True,
                    User.id != exclude_user_id,
                )
            )
            .count()
        )

    def ensure_user_support_records(
        self, db: Session, user_or_id: User | int, *, commit: bool = True
    ) -> tuple[UserProfile, UserPreferences, UserNotificationSettings]:
        """Создает профиль и настройки пользователя, если они отсутствуют."""
        user = user_or_id
        if isinstance(user_or_id, int):
            user = db.query(User).filter(User.id == user_or_id).first()

        if not user:
            raise ValueError("Пользователь не найден")

        changed = False
        target_status = UserStatus.ACTIVE if user.is_active else UserStatus.INACTIVE

        profile = user.profile
        if not profile:
            profile = UserProfile(
                user_id=user.id,
                full_name=user.full_name,
                status=target_status,
            )
            db.add(profile)
            db.flush()
            changed = True
            logger.info(
                "[FIX:USER-BOOTSTRAP] Created missing user_profile for user_id=%s",
                user.id,
            )
        else:
            if not profile.full_name and user.full_name:
                profile.full_name = user.full_name
                changed = True
            if profile.status != target_status:
                profile.status = target_status
                changed = True

        preferences = user.preferences
        if not preferences:
            preferences = UserPreferences(
                user_id=user.id,
                profile_id=profile.id,
            )
            db.add(preferences)
            changed = True
            logger.info(
                "[FIX:USER-BOOTSTRAP] Created missing user_preferences for user_id=%s",
                user.id,
            )
        elif preferences.profile_id != profile.id:
            preferences.profile_id = profile.id
            changed = True

        notification_settings = user.notification_settings
        if not notification_settings:
            notification_settings = UserNotificationSettings(
                user_id=user.id,
                profile_id=profile.id,
            )
            db.add(notification_settings)
            changed = True
            logger.info(
                "[FIX:USER-BOOTSTRAP] Created missing user_notification_settings for user_id=%s",
                user.id,
            )
        elif notification_settings.profile_id != profile.id:
            notification_settings.profile_id = profile.id
            changed = True

        if changed:
            if commit:
                db.commit()
                db.refresh(user)
                profile = user.profile
                preferences = user.preferences
                notification_settings = user.notification_settings
            else:
                db.flush()

        return profile, preferences, notification_settings

    def create_user(
        self,
        db: Session,
        user_data: UserCreateRequest,
        created_by: int,
        *,
        before_commit: Callable[[], None] | None = None,
    ) -> tuple[bool, str, User | None]:
        """Создает нового пользователя с профилем"""
        try:
            # Проверяем уникальность username и email
            existing_user = (
                db.query(User)
                .filter(
                    or_(
                        User.username == user_data.username,
                        User.email == user_data.email,
                    )
                )
                .first()
            )

            if existing_user:
                if existing_user.username == user_data.username:
                    return False, "Пользователь с таким именем уже существует", None
                else:
                    return False, "Пользователь с таким email уже существует", None

            # Создаем пользователя
            hashed_password = get_password_hash(user_data.password)
            user = User(
                username=user_data.username,
                email=user_data.email,
                # Doctor worklists read the account name, while the admin
                # editor reads UserProfile. Mirror the explicit name on creation
                # just as update_user does, without opting into publication.
                full_name=user_data.full_name,
                hashed_password=hashed_password,
                role=user_data.role,
                is_active=user_data.is_active,
                is_superuser=user_data.is_superuser,
                must_change_password=getattr(user_data, "must_change_password", False),
            )
            db.add(user)
            db.flush()  # Получаем ID пользователя

            # Создаем профиль
            profile = UserProfile(
                user_id=user.id,
                full_name=user_data.full_name,
                first_name=user_data.first_name,
                last_name=user_data.last_name,
                phone=user_data.phone,
                status=(
                    UserStatus.ACTIVE if user_data.is_active else UserStatus.INACTIVE
                ),
            )
            db.add(profile)
            db.flush()  # Получаем ID профиля

            # Создаем настройки
            preferences = UserPreferences(user_id=user.id, profile_id=profile.id)
            db.add(preferences)

            # Создаем настройки уведомлений
            notification_settings = UserNotificationSettings(
                user_id=user.id, profile_id=profile.id
            )
            db.add(notification_settings)

            # Логируем создание
            self._log_user_action(
                db, user.id, "create", "Пользователь создан", created_by
            )

            # PR-17: Auto-create Doctor row for Doctor-role users.
            # Without this, a new Doctor user is invisible in AdminDoctors,
            # registrar doctor selector, and schedules until admin manually
            # links them via AdminDoctors → "Add doctor" → pick user.
            doctor_created = False
            if user_data.role in DOCTOR_PROFILE_ROLES:
                existing_doctor = (
                    db.query(Doctor).filter(Doctor.user_id == user.id).first()
                )
                if not existing_doctor:
                    if user_data.role == "Doctor" and user_data.doctor_profile:
                        # Canonical onboarding (owner decision 2026-09-01):
                        # the schema layer guarantees a real onboarding
                        # specialty here — no "general" sentinel can enter
                        # through the normal create path anymore. Catalog
                        # membership/active validation happens at the API
                        # boundary BEFORE create_user is invoked; the
                        # transaction only persists what already passed it.
                        profile_block = user_data.doctor_profile
                        new_doctor = Doctor(
                            user_id=user.id,
                            specialty=profile_block.specialty.strip(),
                            cabinet=profile_block.cabinet,
                            price_default=profile_block.price_default,
                            start_number_online=(
                                profile_block.start_number_online
                                if profile_block.start_number_online is not None
                                else 1
                            ),
                            max_online_per_day=(
                                profile_block.max_online_per_day
                                if profile_block.max_online_per_day is not None
                                else 15
                            ),
                            active=user_data.is_active,
                        )
                        if new_doctor.active and new_doctor.specialty:
                            lock_profile_link_scopes(
                                db, queue_tags=[new_doctor.specialty]
                            )
                        db.add(new_doctor)
                        doctor_created = True
                        logger.info(
                            "Onboarded Doctor profile for user %s "
                            "(specialty=%s) in the create-user transaction",
                            user.id,
                            profile_block.specialty,
                        )
                    else:
                        # Legacy doctor-role spellings via API keep the
                        # compatibility auto-map (recovery/migration surface,
                        # NOT canonical onboarding). "Doctor" without a
                        # doctor_profile is unreachable here: the schema
                        # validator rejects it with 422.
                        # Codex round-6 P1: the legacy role auto-map must respect
                        # the runtime catalog SSOT — a DEACTIVATED catalog
                        # specialty must not receive a fresh ACTIVE doctor
                        # profile. If the mapped code is not selectable, provision
                        # the INCOMPLETE sentinel instead: the account still
                        # onboards, and the profile requires assignment through
                        # the validated boundary. An UNUSABLE catalog
                        # (MedicalSpecialtyCatalogError) carries no deactivation
                        # information — keep the historical mapping rather than
                        # failing user creation.
                        mapped_specialty = DOCTOR_ROLE_DEFAULT_SPECIALTY.get(
                            user_data.role, INCOMPLETE_DOCTOR_SPECIALTY
                        )
                        if mapped_specialty != INCOMPLETE_DOCTOR_SPECIALTY:
                            try:
                                from app.services.medical_specialty_catalog import (
                                    MedicalSpecialtyCatalogService,
                                )

                                selectable = MedicalSpecialtyCatalogService(
                                    db
                                ).is_selectable_for_onboarding(mapped_specialty)
                            except MedicalSpecialtyCatalogError:
                                selectable = True
                            if not selectable:
                                logger.warning(
                                    "Auto-provisioning downgraded role %s: catalog "
                                    "specialty %s is not selectable — incomplete "
                                    "profile requires assignment via /admin/doctors",
                                    user_data.role,
                                    mapped_specialty,
                                )
                                mapped_specialty = INCOMPLETE_DOCTOR_SPECIALTY
                        new_doctor = Doctor(
                            user_id=user.id,
                            specialty=mapped_specialty,
                            active=user_data.is_active,
                        )
                        if new_doctor.active and new_doctor.specialty:
                            lock_profile_link_scopes(
                                db, queue_tags=[new_doctor.specialty]
                            )
                        db.add(new_doctor)
                        doctor_created = True
                        logger.info(
                            f"Auto-created Doctor row for user {user.id} (role={user_data.role})"
                        )

            if before_commit is not None:
                before_commit()
            db.commit()
            # Обновляем объекты, чтобы получить все поля (id, created_at, updated_at)
            db.refresh(user)
            db.refresh(profile)
            db.refresh(preferences)
            db.refresh(notification_settings)

            return True, "Пользователь успешно создан", user

        except QueueProfileBindingChanged:
            db.rollback()
            raise
        except Exception as e:
            db.rollback()
            logger.error(f"Error creating user: {e}")
            return False, "Внутренняя ошибка", None

    def update_user(
        self,
        db: Session,
        user_id: int,
        user_data: UserUpdateRequest,
        updated_by: int,
        *,
        before_commit: Callable[[], None] | None = None,
    ) -> tuple[bool, str]:
        """Обновляет пользователя"""
        try:
            # Round-4 P1 (review, concurrency): serialize the
            # candidate-defining state of THIS record (users.role,
            # users.is_active, user_profiles.phone, user_profiles.
            # phone_verified) under FOR UPDATE before ANY decision is
            # computed from it. Without the row lock two parallel PARTIAL
            # mutations (e.g. `role -> Patient` and `is_active -> true`)
            # each read the pre-mutation state under READ COMMITTED, each
            # guard independently stays disarmed, and the combined commit
            # still creates a SECOND login-resolver candidate on the shared
            # phone — the fail-closed OTP-login lockout this PR excludes.
            # The lock is held until commit/rollback; the guard decisions
            # below and the mutation itself all run inside the same
            # serialized window (global lock order: users row ->
            # user_profiles row -> phone advisory lock).
            user, profile = lock_user_candidate_state(db, user_id)
            if not user:
                return False, "Пользователь не найден"
            # The request session may already contain this identity. Refresh
            # under its existing row lock before deciding whether to revoke.
            db.refresh(user)

            # QD-1.1 (queue resource role cleanup, Codex round-2): sentinel
            # rows are queue machinery, not manageable accounts — an admin
            # who knows the ID must not rename/re-role/deactivate the
            # synthetic users the doctorless queues resolve by.
            from app.core.roles import is_login_blocked_role

            if is_login_blocked_role(user.role):
                return False, "Пользователь не найден"

            # Обновляем основные поля
            update_data = user_data.model_dump(exclude_unset=True)
            repair_id = update_data.pop("repair_doctor_name", None)
            if repair_id is not None:
                from app.core.roles import is_doctor_role_spelling

                proposed = update_data.get("full_name")
                if (
                    set(update_data) != {"full_name"}
                    or not (proposed or "").strip()
                    or not profile
                    or profile.full_name != proposed
                    or (user.full_name or "").strip()
                    or not user.is_active
                    or not is_doctor_role_spelling(user.role)
                ):
                    return False, "Профиль изменился. Обновите данные мастера."
                linked = (
                    db.query(Doctor).filter(Doctor.user_id == user_id)
                    .order_by(Doctor.id.asc()).with_for_update().populate_existing().all()
                )
                if (len(linked) != 1 or linked[0].id != repair_id
                    or not linked[0].active or linked[0].show_on_website):
                    return False, "Проверьте карточку врача в настройках."
            old_is_active = user.is_active
            old_role = user.role

            target_is_active = update_data.get("is_active", user.is_active)
            target_role = update_data.get("role", user.role)
            target_is_superuser = update_data.get("is_superuser", user.is_superuser)

            if updated_by == user_id and user.is_active and target_is_active is False:
                return (
                    False,
                    "Нельзя деактивировать текущую учётную запись из активной сессии. "
                    "Войдите под другим администратором и выполните это действие оттуда.",
                )

            if (
                updated_by == user_id
                and user.role == "Admin"
                and target_role != "Admin"
            ):
                return (
                    False,
                    "Нельзя снять у текущей учётной записи роль администратора из активной сессии. "
                    "Сначала войдите под другим администратором.",
                )

            if (
                updated_by == user_id
                and user.is_superuser
                and target_is_superuser is False
            ):
                return (
                    False,
                    "Нельзя снять права суперпользователя у текущей учётной записи из активной сессии. "
                    "Сначала войдите под другим администратором.",
                )

            superadmin_privileges_removed = (
                user.role == "Admin"
                and user.is_superuser
                and user.is_active
                and (
                    target_is_active is False
                    or target_role != "Admin"
                    or target_is_superuser is False
                )
            )
            if (
                superadmin_privileges_removed
                and self._count_other_active_superadmins(db, user_id) == 0
            ):
                return (
                    False,
                    "Нельзя деактивировать или понизить последнего активного суперпользователя",
                )

            admin_privileges_removed = (
                user.role == "Admin"
                and user.is_active
                and (target_is_active is False or target_role != "Admin")
            )
            if (
                admin_privileges_removed
                and self._count_other_active_admins(db, user_id) == 0
            ):
                return (
                    False,
                    "Нельзя деактивировать или понизить последнего активного администратора",
                )

            # Phase 0 (PR #3320 round 2, review P1): SYSTEMIC phone-scope
            # invariant. The activation flow guards its own path; any OTHER
            # mutation that can turn THIS record into a login-resolver
            # candidate (active + role=Patient + verified phone) must pass
            # the same check under the same advisory lock, or an admin
            # could recreate the two-candidates fail-closed login lockout
            # (reactivation / role->Patient / verified-phone change).
            # `profile` is the row locked above (identity-map object).
            phone_changed = False
            email_changed = "email" in update_data and update_data["email"] != user.email
            if profile is not None:
                # NOTE: PatientPhoneScopeConflict is NOT imported here — the
                # module-level import above provides it for the `except`
                # clause; a function-local import would make the name a
                # local variable and the except clause would raise
                # UnboundLocalError (the exact CI failure this comment
                # documents).
                from app.core.roles import Roles
                from app.services.patient_otp_service import normalize_phone
                from app.services.patient_phone_scope import (
                    ensure_phone_scope_free,
                )

                raw_new_phone = update_data.get("phone")
                old_normalized = normalize_phone(profile.phone or "")
                new_normalized = (
                    normalize_phone(raw_new_phone)
                    if "phone" in update_data
                    else old_normalized
                )
                if "phone" in update_data and new_normalized:
                    # Round-3 P2: persist the CANONICAL normalized value,
                    # not the admin-entered representation — the login
                    # resolver and the phone-scope count compare SQL
                    # equality against the normalized phone, so a
                    # reformatted duplicate would keep phone_verified=True
                    # while silently dropping the record out of the
                    # resolver predicate (generic login 401).
                    update_data["phone"] = new_normalized
                phone_changed = "phone" in update_data and (
                    new_normalized != old_normalized
                    if new_normalized is not None and old_normalized is not None
                    else raw_new_phone != profile.phone
                )
                if phone_changed:
                    if target_role == Roles.PATIENT:
                        # Fail fast: the number is already a live portal
                        # phone of another active patient account.
                        ensure_phone_scope_free(
                            db, raw_new_phone, exclude_user_id=user.id
                        )
                    # Possession is NOT proven for an admin-entered number:
                    # parity with the self-service phone change — the record
                    # leaves the resolver predicate until a verified re-bind.
                    profile.phone_verified = False
                elif (
                    target_is_active
                    and target_role == Roles.PATIENT
                    and profile.phone_verified
                    and (
                        (target_is_active and not old_is_active)
                        or old_role != Roles.PATIENT
                    )
                ):
                    # Reactivation of a Patient-user or a role change ->
                    # Patient on an already-verified phone: the record joins
                    # the login-resolver predicate — the phone scope must
                    # still be free of ANOTHER active candidate.
                    ensure_phone_scope_free(db, profile.phone, exclude_user_id=user.id)

                if email_changed:
                    profile.email_verified = False

            requires_session_revoke = (
                ("is_active" in update_data and target_is_active is False)
                or ("role" in update_data and target_role != old_role)
                or ("username" in update_data and update_data["username"] != user.username)
                or email_changed or phone_changed
                or (
                    "is_superuser" in update_data
                    and target_is_superuser != user.is_superuser
                )
            )
            if requires_session_revoke:
                from app.services.token_blacklist_service import (
                    revoke_account_sessions_locked,
                )

                # Explicit deactivation revokes even an already-inactive
                # account. A privilege change invalidates stale bearer and
                # pending credentials before they can inherit new authority.
                revoke_account_sessions_locked(db, user, revoke_password_resets=True)

            for field, value in update_data.items():
                if hasattr(user, field):
                    setattr(user, field, value)

            # Обновляем профиль, если есть данные
            if user.profile:
                profile_data = {
                    k: v
                    for k, v in update_data.items()
                    if k in ["full_name", "first_name", "last_name", "phone"]
                }
                if profile_data:
                    for field, value in profile_data.items():
                        if hasattr(user.profile, field):
                            setattr(user.profile, field, value)

            # Ghost-doctor prevention: mirror is_active onto Doctor profile
            if "is_active" in update_data and user.is_active != old_is_active:
                # Codex #3031 round-7 P2: pass the pending role when the
                # request also changes it — SessionLocal is autoflush=False,
                # so the mirror's owner-role gate would otherwise read the
                # STALE stored role and validate/resurrect a profile the
                # combined request is about to demote (a safe recovery must
                # not depend on the catalog). Promotions pass the NEW
                # doctor-family role (the gate sees the effective state —
                # same probe contract as before); demotions pass the
                # non-doctor role so the mirror skips the resurrection and
                # the demotion branch below deactivates the profile.
                self._sync_doctor_active(
                    db,
                    user_id,
                    user.is_active,
                    reason="update_user_is_active",
                    pending_role=user.role if "role" in update_data else None,
                )

            # Lifecycle invariant: role=Doctor-family <-> active linked Doctor
            # profile. Promotion provisions/reactivates the linked Doctor row;
            # demotion deactivates it (history preserved). Legacy roles are
            # handled by the same contract (see _apply_role_change_doctor_lifecycle).
            if "role" in update_data and user.role != old_role:
                self._apply_role_change_doctor_lifecycle(db, user, old_role, user.role)

            # Website publication requires an owner display name. Keep the
            # public card valid when an Admin clears that name through the
            # user-management path; this update shares the same transaction.
            # Run after lifecycle mutations, which acquire owner-config scopes
            # before Doctor rows, to preserve the queue/profile lock order.
            if "full_name" in update_data and not (user.full_name or "").strip():
                linked_doctors = (
                    db.query(Doctor)
                    .filter(Doctor.user_id == user_id)
                    .order_by(Doctor.id.asc())
                    .with_for_update()
                    .populate_existing()
                    .all()
                )
                hidden_published_card = False
                for doctor in linked_doctors:
                    if doctor.show_on_website:
                        doctor.show_on_website = False
                        hidden_published_card = True
                if hidden_published_card:
                    logger.info(
                        "[FIX] Hid the public doctor card after its owner "
                        "display name was cleared"
                    )

            # Логируем обновление
            self._log_user_action(
                db, user_id, "update", "Пользователь обновлен", updated_by
            )

            if before_commit is not None:
                before_commit()
            db.commit()
            return True, "Пользователь успешно обновлен"

        except DoctorSpecialtyNotSelectableError as e:
            # Codex #3010 follow-up P1: the promotion reactivates a Doctor
            # profile whose stored specialty is not a selectable catalog
            # code — surface the REMEDIATION message instead of the generic
            # internal-error fallback (the role change is rejected, nothing
            # is activated).
            db.rollback()
            logger.warning("Role change rejected by catalog guard: %s", e)
            return False, str(e)
        except PatientPhoneScopeConflict:
            # Phase 0 phone-scope invariant (round-2 P1): the mutation would
            # create a SECOND active verified Patient-user on a live portal
            # phone. Roll back (releases the advisory lock) and re-raise —
            # the API boundary maps this to a controlled HTTP 409.
            db.rollback()
            raise
        except QueueProfileBindingChanged:
            db.rollback()
            raise
        except MedicalSpecialtyCatalogError as e:
            # Codex #3031 round-1: an UNUSABLE catalog must not degrade into
            # the generic internal-error fallback — on PostgreSQL the failed
            # catalog SELECT aborts the transaction, so propagate the
            # configuration failure as the same remediation message the
            # POST /users catalog boundary documents.
            db.rollback()
            logger.warning("Role change blocked: specialty catalog unavailable (%s)", e)
            return False, MEDICAL_SPECIALTY_CATALOG_REMEDIATION
        except Exception as e:
            db.rollback()
            logger.error(f"Error updating user: {e}")
            return False, "Внутренняя ошибка"

    def delete_user(
        self,
        db: Session,
        user_id: int,
        deleted_by: int,
        transfer_to: int | None = None,
        *,
        before_commit: Callable[[], None] | None = None,
    ) -> tuple[bool, str]:
        """Удаляет пользователя"""
        try:
            # Delete cascades to Patient and credentials; serialize first on
            # User, matching login and WebAuthn's User -> Patient order.
            user = (
                db.query(User).filter(User.id == user_id)
                .with_for_update().populate_existing().first()
            )
            if not user:
                return False, "Пользователь не найден"

            # QD-1.1 (queue resource role cleanup, Codex round-2): sentinel
            # rows are queue machinery, not manageable accounts — deleting
            # the synthetic resource users would break the doctorless queue
            # resolution (username + is_active lookups).
            from app.core.roles import is_login_blocked_role

            if is_login_blocked_role(user.role):
                return False, "Пользователь не найден"

            if deleted_by == user_id:
                return (
                    False,
                    "Нельзя удалить текущую учётную запись из активной сессии. "
                    "Войдите под другим администратором и выполните это действие оттуда.",
                )

            if (
                user.role == "Admin"
                and user.is_superuser
                and user.is_active
                and self._count_other_active_superadmins(db, user_id) == 0
            ):
                return False, "Нельзя удалить последнего активного суперпользователя"

            if (
                user.role == "Admin"
                and user.is_active
                and self._count_other_active_admins(db, user_id) == 0
            ):
                return False, "Нельзя удалить последнего активного администратора"

            # Если указан пользователь для передачи данных
            if transfer_to:
                transfer_user = db.query(User).filter(User.id == transfer_to).first()
                if not transfer_user:
                    return False, "Пользователь для передачи данных не найден"

                # TODO: Реализовать передачу данных (назначения, записи и т.д.)
                pass

            # Логируем удаление
            self._log_user_action(
                db, user_id, "delete", "Пользователь удален", deleted_by
            )

            # Ghost-doctor prevention: a deleted owner must not leave an
            # ACTIVE clinical Doctor profile behind (FK SET NULL will keep
            # the row). Deactivate BEFORE the delete in the same transaction;
            # historical visits/EMR/audit keep referencing the Doctor row.
            self._sync_doctor_active(
                db,
                user_id,
                False,
                reason="owner_user_deleted",
                detach_owner=True,
            )

            # Удаляем пользователя (каскадное удаление)
            db.delete(user)
            if before_commit is not None:
                before_commit()
            db.commit()

            return True, "Пользователь успешно удален"

        except IntegrityError:
            db.rollback()
            return (
                False,
                "Невозможно удалить пользователя, так как существуют связанные данные (история действий, записи, платежи). Рекомендуется деактивировать пользователя вместо удаления.",
            )

        except Exception as e:
            db.rollback()
            logger.error(f"Error deleting user: {e}")
            return False, "Внутренняя ошибка"

    def get_user_profile(self, db: Session, user_id: int) -> dict[str, Any] | None:
        """Получает полный профиль пользователя"""
        try:
            user = db.query(User).filter(User.id == user_id).first()
            if not user:
                return None

            profile_data = {
                "id": user.id,
                "username": user.username,
                "email": user.email,
                "role": user.role,
                "is_active": user.is_active,
                "is_superuser": user.is_superuser,
                "created_at": user.created_at if hasattr(user, "created_at") else None,
                "updated_at": user.updated_at if hasattr(user, "updated_at") else None,
            }

            # Добавляем данные профиля
            if user.profile:
                profile_data.update(
                    {
                        "full_name": user.profile.full_name,
                        "first_name": user.profile.first_name,
                        "last_name": user.profile.last_name,
                        "phone": user.profile.phone,
                        "phone_verified": user.profile.phone_verified,
                        "email_verified": user.profile.email_verified,
                        "date_of_birth": user.profile.date_of_birth,
                        "gender": user.profile.gender,
                        "nationality": user.profile.nationality,
                        "language": user.profile.language,
                        "timezone": user.profile.timezone,
                        "bio": user.profile.bio,
                        "website": user.profile.website,
                        "avatar_url": user.profile.avatar_url,
                        "social_links": user.profile.social_links,
                        "status": user.profile.status,
                        "last_login": user.profile.last_login,
                        "last_activity": user.profile.last_activity,
                        "login_count": user.profile.login_count,
                        "failed_login_attempts": user.profile.failed_login_attempts,
                        "locked_until": user.profile.locked_until,
                    }
                )

            # Добавляем настройки
            if user.preferences:
                profile_data["preferences"] = {
                    "id": user.preferences.id,
                    "user_id": user.preferences.user_id,
                    "profile_id": user.preferences.profile_id,
                    "theme": user.preferences.theme,
                    "language": user.preferences.language,
                    "timezone": user.preferences.timezone,
                    "date_format": user.preferences.date_format,
                    "time_format": user.preferences.time_format,
                    "email_notifications": user.preferences.email_notifications,
                    "sms_notifications": user.preferences.sms_notifications,
                    "push_notifications": user.preferences.push_notifications,
                    "desktop_notifications": user.preferences.desktop_notifications,
                    "working_hours_start": user.preferences.working_hours_start,
                    "working_hours_end": user.preferences.working_hours_end,
                    "working_days": user.preferences.working_days,
                    "break_duration": user.preferences.break_duration,
                    "dashboard_layout": user.preferences.dashboard_layout,
                    "sidebar_collapsed": user.preferences.sidebar_collapsed,
                    "compact_mode": user.preferences.compact_mode,
                    "show_tooltips": user.preferences.show_tooltips,
                    "session_timeout": user.preferences.session_timeout,
                    "require_2fa": user.preferences.require_2fa,
                    "auto_logout": user.preferences.auto_logout,
                    "created_at": getattr(user.preferences, "created_at", None),
                    "updated_at": getattr(user.preferences, "updated_at", None),
                }

            # Добавляем настройки уведомлений
            if user.notification_settings:
                profile_data["notification_settings"] = {
                    "id": user.notification_settings.id,
                    "user_id": user.notification_settings.user_id,
                    "profile_id": user.notification_settings.profile_id,
                    "email_appointment_reminder": user.notification_settings.email_appointment_reminder,
                    "email_appointment_cancellation": user.notification_settings.email_appointment_cancellation,
                    "email_appointment_confirmation": user.notification_settings.email_appointment_confirmation,
                    "email_payment_receipt": user.notification_settings.email_payment_receipt,
                    "email_payment_reminder": user.notification_settings.email_payment_reminder,
                    "email_system_updates": user.notification_settings.email_system_updates,
                    "email_security_alerts": user.notification_settings.email_security_alerts,
                    "email_newsletter": user.notification_settings.email_newsletter,
                    "sms_appointment_reminder": user.notification_settings.sms_appointment_reminder,
                    "sms_appointment_cancellation": user.notification_settings.sms_appointment_cancellation,
                    "sms_appointment_confirmation": user.notification_settings.sms_appointment_confirmation,
                    "sms_payment_receipt": user.notification_settings.sms_payment_receipt,
                    "sms_emergency": user.notification_settings.sms_emergency,
                    "push_appointment_reminder": user.notification_settings.push_appointment_reminder,
                    "push_appointment_cancellation": user.notification_settings.push_appointment_cancellation,
                    "push_appointment_confirmation": user.notification_settings.push_appointment_confirmation,
                    "push_payment_receipt": user.notification_settings.push_payment_receipt,
                    "push_system_updates": user.notification_settings.push_system_updates,
                    "push_security_alerts": user.notification_settings.push_security_alerts,
                    "reminder_time_before": user.notification_settings.reminder_time_before,
                    "quiet_hours_start": user.notification_settings.quiet_hours_start,
                    "quiet_hours_end": user.notification_settings.quiet_hours_end,
                    "weekend_notifications": user.notification_settings.weekend_notifications,
                    "created_at": getattr(
                        user.notification_settings, "created_at", None
                    ),
                    "updated_at": getattr(
                        user.notification_settings, "updated_at", None
                    ),
                }

            # Doctor profile completeness (decision #5 — admin must see
            # "Profile incomplete / Specialty required"). None = no linked
            # Doctor row; True = linked profile still has the auto-create
            # placeholder specialty ("general") and must be completed.
            doctor_row = db.query(Doctor).filter(Doctor.user_id == user.id).first()
            profile_data["doctor_profile_incomplete"] = (
                is_doctor_profile_incomplete(doctor_row.specialty)
                if doctor_row is not None
                else None
            )

            return profile_data

        except Exception as e:
            logger.error(f"Error getting user profile: {e}")
            return None

    def search_users(
        self, db: Session, search_params: UserSearchRequest
    ) -> tuple[list[dict[str, Any]], int]:
        """Поиск пользователей с фильтрацией"""
        try:
            query = db.query(User)

            # QD-1.1 (queue resource role cleanup, Codex round-1): the
            # user-management listing deliberately hides internal-only
            # sentinel rows — synthetic queue-resource accounts are queue
            # machinery, not manageable staff accounts (UserModal would
            # otherwise offer their unknown role and 422 on every edit).
            from sqlalchemy import func

            from app.core.roles import INTERNAL_ONLY_ROLE_SPELLINGS

            query = query.filter(
                func.lower(User.role).notin_(INTERNAL_ONLY_ROLE_SPELLINGS)
            )

            # Фильтр по тексту
            if search_params.query:
                query = query.join(
                    UserProfile, User.id == UserProfile.user_id, isouter=True
                ).filter(
                    or_(
                        User.username.ilike(f"%{search_params.query}%"),
                        User.email.ilike(f"%{search_params.query}%"),
                        UserProfile.full_name.ilike(f"%{search_params.query}%"),
                        UserProfile.first_name.ilike(f"%{search_params.query}%"),
                        UserProfile.last_name.ilike(f"%{search_params.query}%"),
                    )
                )

            # Фильтр по роли
            if search_params.role:
                query = query.filter(User.role == search_params.role)

            # Фильтр по статусу
            if search_params.status:
                query = query.join(UserProfile).filter(
                    UserProfile.status == search_params.status
                )

            # Фильтр по активности
            if search_params.is_active is not None:
                query = query.filter(User.is_active == search_params.is_active)

            # Фильтр по суперпользователю
            if search_params.is_superuser is not None:
                query = query.filter(User.is_superuser == search_params.is_superuser)

            # Фильтр по дате создания
            if search_params.created_from:
                query = query.filter(User.created_at >= search_params.created_from)
            if search_params.created_to:
                query = query.filter(User.created_at <= search_params.created_to)

            # Фильтр по последнему входу
            if search_params.last_login_from:
                query = query.join(UserProfile).filter(
                    UserProfile.last_login >= search_params.last_login_from
                )
            if search_params.last_login_to:
                query = query.join(UserProfile).filter(
                    UserProfile.last_login <= search_params.last_login_to
                )

            # Подсчет общего количества
            total = query.count()

            # Пагинация
            offset = (search_params.page - 1) * search_params.per_page
            users = (
                query.options(joinedload(User.profile))
                .offset(offset)
                .limit(search_params.per_page)
                .all()
            )

            # Формируем результат
            result = []
            page_user_ids = [u.id for u in users]
            doctor_by_user_id: dict[int, Doctor] = {}
            if page_user_ids:
                doctor_rows = (
                    db.query(Doctor).filter(Doctor.user_id.in_(page_user_ids)).all()
                )
                doctor_by_user_id = {d.user_id: d for d in doctor_rows}
            for user in users:
                user_data = {
                    "id": user.id,
                    "username": user.username,
                    "email": user.email,
                    "role": user.role,
                    "is_active": user.is_active,
                    "is_superuser": user.is_superuser,
                    "created_at": (
                        user.created_at if hasattr(user, "created_at") else None
                    ),
                    "updated_at": (
                        user.updated_at if hasattr(user, "updated_at") else None
                    ),
                }

                if user.profile:
                    # Безопасно сериализуем Enum и другие поля
                    status_value = None
                    try:
                        status_obj = getattr(user.profile, "status", None)
                        if status_obj is not None:
                            status_value = getattr(status_obj, "value", None) or str(
                                status_obj
                            )
                    except Exception:
                        status_value = None

                    user_data.update(
                        {
                            "full_name": user.profile.full_name,
                            "first_name": user.profile.first_name,
                            "last_name": user.profile.last_name,
                            "phone": user.profile.phone,
                            "status": status_value,
                            "last_login": user.profile.last_login,
                            "last_activity": user.profile.last_activity,
                        }
                    )

                # Doctor profile completeness flag (decision #5): one batched
                # query for the whole page, no N+1. None = no linked Doctor row.
                doctor_row = doctor_by_user_id.get(user.id)
                if doctor_row is not None:
                    user_data["doctor_profile_incomplete"] = (
                        is_doctor_profile_incomplete(doctor_row.specialty)
                    )

                result.append(user_data)

            return result, total

        except Exception as e:
            logger.error(f"Error searching users: {e}")
            return [], 0

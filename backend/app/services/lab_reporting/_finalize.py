"""Finalize mixin for LabReportingService.

Split from lab_reporting_service.py.
"""

from __future__ import annotations

from app.services.lab_reporting._base import *  # noqa: F401, F403
from app.services.lab_reporting._base import LabReportingServiceMixinBase


class FinalizeMixin(LabReportingServiceMixinBase):
    """Finalize methods for LabReportingService."""

    def finalize(
        self,
        instance_id: int,
        *,
        actor_user_id: int | None = None,
        expected_updated_at: str | None = None,
    ) -> LabReportInstance:
        logger.info("[LAB] finalize instance_id=%s", instance_id)
        # Draft writers, review and release serialize on the parent row first.
        instance = self._get_locked_instance(instance_id)
        actor = (
            self._workflow_actor(actor_user_id) if actor_user_id is not None else None
        )
        if actor_user_id is not None:
            # Every user-facing release must have an exact clinic-approved
            # configuration pinned at report creation/revision. Check the
            # version first so a stale client still receives the concurrency
            # conflict when release is blocked for missing clinic setup.
            # Configured managed reports validate their token after replay
            # detection so an acknowledged retry remains idempotent.
            if (
                instance.clinical_configuration_version_id is None
                and expected_updated_at is not None
            ):
                self._assert_not_concurrently_modified(instance, expected_updated_at)
            if instance.clinical_configuration_version_id is None:
                raise LabReportingDomainError(
                    409,
                    "Approved clinic clinical configuration and assigned Lab physician required",
                )
        if (
            instance.clinical_configuration_version_id is not None
            and not instance.managed_release
        ):
            if actor is None:
                raise LabReportingDomainError(
                    403,
                    "Assigned active laboratory physician required for clinical sign-off",
                )
            self._require_assigned_clinical_reviewer(instance, actor)
            raise LabReportingDomainError(
                409, "Clinical configuration requires the managed review workflow"
            )
        expected_version = None
        evidence = None
        if instance.managed_release:
            actor = actor or self._workflow_actor(actor_user_id)
            self._require_workflow_permission(actor, "lab:release")
            self._require_assigned_clinical_reviewer(instance, actor)
            expected_version = self._workflow_expected_version(expected_updated_at)
            if self._workflow_request_replayed(
                instance,
                kind="finalized",
                actor=actor,
                expected_version=expected_version,
            ):
                return instance
            evidence = self._assert_reviewed_release(
                instance, actor, expected_updated_at
            )
        else:
            if (
                instance.status == "FINALIZED"
                and actor is not None
                and expected_updated_at is not None
            ):
                try:
                    expected_version = self._workflow_expected_version(
                        expected_updated_at
                    )
                except (LabReportingDomainError, OverflowError):
                    # Released legacy reports retain their immutability error.
                    pass
                if expected_version is not None and self._workflow_request_replayed(
                    instance,
                    kind="finalized",
                    actor=actor,
                    expected_version=expected_version,
                ):
                    return instance
            self._assert_instance_editable(instance)
            self._assert_not_concurrently_modified(instance, expected_updated_at)
            if actor is not None and expected_updated_at is not None:
                expected_version = self._normalized_version(instance.updated_at)
            if not self._has_published_template(instance):
                raise LabReportingDomainError(
                    409, "Release requires a published template version"
                )
            values, context = self._refresh_result_evaluation(
                instance, validate_existing=True
            )
            self._assert_required_results(instance, values, context)

        # Persist legacy evaluation before switching the report to its
        # immutable state. Managed values already contain the review snapshot.
        self.repository.flush()
        finalized_at = datetime.now(UTC)
        if instance.managed_release and actor is not None:
            if instance.visit_id and instance.supersedes_instance_id is None:
                from app.services.diagnostic_lab import complete_single_referral

                complete_single_referral(self.db, instance, actor, finalized_at)
            self._apply_managed_signer_snapshot(instance, actor)
        instance.status = "FINALIZED"
        instance.finalized_at = finalized_at
        self._advance_instance_version(instance)
        if actor is not None:
            self._append_workflow_event(
                instance,
                kind="finalized",
                actor=actor,
                expected_version=expected_version,
                evidence=evidence,
            )
        self._sync_legacy_lab_results(
            instance, self._field_map(instance.template_version)
        )
        from app.services.lab_critical_communication import record_released_report

        record_released_report(self.db, instance, actor_user_id=actor_user_id)
        self.repository.commit()

        try:
            self._emit_lab_results_ready_notification(instance)
        except Exception as notify_err:
            logger.warning(
                "[LAB] results-ready notification failed: %s", type(notify_err).__name__
            )

        return self.get_instance(instance.id)

    def _assert_required_results(
        self,
        instance: LabReportInstance,
        values: dict[str, Any],
        context: dict[str, Any],
    ) -> None:
        incoming = {value.field_key: value for value in instance.values}
        missing = []
        has_result = False
        for key, field in self._field_map(instance.template_version).items():
            value = incoming.get(key)
            payload = (value.result_payload or {}) if value else {}
            field_context = {**context, "method_code": payload.get("method_code")}
            if not self._is_visible(field.visibility_rule, field_context):
                continue
            absent_with_reason = payload.get("kind") == "absent" and bool(
                payload.get("absence_reason")
            )
            complete = values.get(key) not in (None, "") or absent_with_reason
            has_result = has_result or complete
            if field.required and not complete:
                missing.append(key)
        if missing:
            raise LabReportingDomainError(
                400, f"Required results missing: {', '.join(missing)}"
            )
        if not has_result and not self._is_legacy_clearing_revision(instance):
            raise LabReportingDomainError(
                400, "A report needs at least one result or absence reason"
            )

    def _is_legacy_clearing_revision(self, instance: LabReportInstance) -> bool:
        # The established lineage API can clear the last projected value.
        # Managed corrections need an explicit absence reason instead.
        source = instance.supersedes_instance if not instance.managed_release else None
        return bool(
            source
            and any(
                self._extract_effective_value(value) not in (None, "")
                for value in source.values
            )
        )

    def _assert_reviewed_release(self, instance, actor, expected_updated_at):
        self._require_assigned_clinical_reviewer(instance, actor)
        if instance.status != "REVIEWED":
            raise LabReportingDomainError(409, "Release requires a reviewed report")
        self._assert_not_concurrently_modified(instance, expected_updated_at)
        if not self._reviewer_has_separation(instance.id, actor):
            raise LabReportingDomainError(
                403, "Report requires an authorized releasing employee"
            )
        review = self._latest_workflow_event(instance.id, "reviewed")
        if not review or self._normalized_version(
            review.report_version
        ) != self._normalized_version(instance.updated_at):
            raise LabReportingDomainError(
                409, "Current report version has not been reviewed"
            )
        evidence = self._assert_managed_prerequisites(instance)
        if review.evidence != evidence:
            raise LabReportingDomainError(409, "Specimen or QC changed after review")
        return {**evidence, "review_event_id": review.id}

    def _apply_managed_signer_snapshot(self, instance, actor) -> None:
        last_entry = self._latest_workflow_event(instance.id, "entered")
        review = self._latest_workflow_event(instance.id, "reviewed")
        instance.signer_snapshot = {
            **(instance.signer_snapshot or {}),
            "lab_technician_name": last_entry.actor_name if last_entry else "",
            "reviewer_name": review.actor_name if review else "",
            "approver_name": actor.full_name or actor.username,
        }

    # ============================================================
    # === LEGACY SYNC ===
    # ============================================================

    def _resolve_chain_root(self, instance: LabReportInstance) -> tuple[int, set[int]]:
        """Walk the supersedes_instance_id chain up to the root blank.

        Returns ``(root_id, chain)`` where ``chain`` is the set of ALL
        member ids of this revision chain (the instance itself plus every
        ancestor) — the membership test used by the competing-revision
        guard: the chain projection may be refreshed only by a member of
        its own chain.
        """
        chain: set[int] = set()
        root_id = instance.id
        current = instance
        while True:
            chain.add(current.id)
            parent_id = current.supersedes_instance_id
            if not parent_id:
                break
            if parent_id in chain:
                raise LabReportingDomainError(
                    500,
                    "Corrupt revision chain: cycle detected; "
                    "automatic current-value selection is forbidden "
                    "(owner contract, .ai-factory/plans/"
                    "lab-results-lineage-decision.md)",
                )
            parent = self.db.get(LabReportInstance, parent_id)
            if parent is None:
                raise LabReportingDomainError(
                    500,
                    "Corrupt revision chain: unresolved ancestor; "
                    "automatic current-value selection is forbidden "
                    "(owner contract)",
                )
            root_id = parent.id
            current = parent
        return root_id, chain

    def _sync_legacy_lab_results(
        self,
        instance: LabReportInstance,
        field_map: dict[str, LabReportFieldDef],
    ) -> None:
        """P-01 bridge, A+ runtime: managed lineage projection.

        Проекция LabReportValue → lab_results для read-only потребителей
        (mobile app /mobile/lab-results, EMR, statistics, critical-value
        scanner, Telegram). Контракт: решение владельца C → A+, зафиксировано
        в .ai-factory/plans/lab-results-lineage-decision.md.

        Ключ управляемой проекции — (source_root_instance_id, test_code):
        - root цепочки определяется по supersedes_instance_id (актуальность
          задаётся связями ревизий, не max id / timestamp / порядком);
        - source_instance_id — утверждённая версия, давшая текущее значение;
        - строки ДРУГИХ цепочек того же заказа (например glucose крови и
          мочи) и исторические строки без lineage никогда не трогаются;
        - очищенный в ревизии показатель перестаёт быть актуальным
          (value=NULL, актуальный source, abnormal сброшен) — «пустота»
          не превращается в старое значение или «норму»;
        - повторный sync идемпотентен и не трогает created_at, поэтому
          critical-value сканер не порождает повторных уведомлений;
        - конкурирующие ревизии одного предшественника не разрешаются
          last-write-wins: проекцию обновляет только член своей цепочки,
          чужая ревизия получает контролируемый конфликт 409.

        Сериализация: SELECT … FOR UPDATE на root-instance удерживается до
        коммита окружающего finalize; состояние управляемых строк
        перечитывается ПОСЛЕ захвата блокировки (read committed видит
        строки победителя). SQLite игнорирует FOR UPDATE; семантика
        сериализации доказана двухсоединечным PostgreSQL-тестом.
        """
        if not instance.order_id:
            logger.warning(
                "[LAB] _sync_legacy_lab_results: instance %s has no order_id, "
                "skipping legacy projection",
                instance.id,
            )
            return

        root_id, chain = self._resolve_chain_root(instance)

        # Chain-level serialization: все члены цепочки (и только они)
        # обновляют строки этого root; блокировка корневой строки
        # упорядочивает конкурирующие ревизии и гонки COUNT→INSERT.
        self.db.query(LabReportInstance).filter(
            LabReportInstance.id == root_id
        ).with_for_update().first()

        # Re-read AFTER the lock: read committed уже видит строки
        # победителя. Исторические (NULL lineage) и чужие цепочки не
        # попадают в выборку и потому не могут быть изменены.
        existing_managed = {
            row.test_code: row
            for row in self.db.query(LabResult)
            .filter(
                LabResult.source_root_instance_id == root_id,
                LabResult.test_code.isnot(None),
            )
            .all()
        }

        # Competing-revision guard: текущий source каждой строки обязан
        # быть членом этой цепочки (предок или сам instance). Иначе
        # цепочку уже продвинула сиблинг-ревизия — контролируемый
        # конфликт, никакой перезаписи.
        for code, row in existing_managed.items():
            source_id = row.source_instance_id
            if source_id is None or source_id in chain:
                continue
            raise LabReportingDomainError(
                409,
                f"Competing finalized revision: indicator '{code}' of this "
                f"order was already refreshed by revision {source_id}, which "
                f"is not superseded by revision {instance.id}. Reload the "
                f"chain history; last-write-wins is forbidden by the owner "
                f"contract.",
            )

        created_count = 0
        updated_count = 0
        cleared_count = 0
        for value in instance.values:
            field_def = field_map.get(value.field_key)
            if not field_def:
                continue
            code = value.field_key

            evaluation = value.evaluation_snapshot
            result_value = (
                ""
                if evaluation and evaluation.get("visible") is False
                else self._format_result_display(value)
            )
            unit = (
                evaluation.get("unit")
                if evaluation is not None
                else self._resolve_field_unit(field_def)
            )

            # abnormal = True для любого непустого resolved_flag
            # (high, low, abnormal, critical, warning). None/empty → False.
            abnormal = bool(value.resolved_flag)

            row = existing_managed.get(code)

            if result_value == "":
                # Очищенный показатель: прежнее значение перестаёт быть
                # актуальным. Строка уже спроецирована — помечаем отсутствие
                # актуального значения; никогда не проецированный пустой
                # показатель строку не создаёт.
                if row is not None and (
                    row.value is not None or row.source_instance_id != instance.id
                ):
                    row.value = None
                    row.abnormal = False
                    row.source_instance_id = instance.id
                    cleared_count += 1
                continue

            projected = {
                "test_name": field_def.label or code,
                "value": result_value[:128],
                "unit": (unit or "")[:32] or None,
                "ref_range": (value.resolved_reference_text or "")[:64] or None,
                "abnormal": abnormal,
            }

            if row is not None:
                for attr, projected_value in projected.items():
                    setattr(row, attr, projected_value)
                row.source_instance_id = instance.id
                updated_count += 1
            else:
                self.db.add(
                    LabResult(
                        order_id=instance.order_id,
                        test_code=code,
                        source_root_instance_id=root_id,
                        source_instance_id=instance.id,
                        notes=None,
                        **projected,
                    )
                )
                created_count += 1

        logger.info(
            "[LAB] _sync_legacy_lab_results: root=%s created %d, updated %d, "
            "cleared %d managed projections for instance %s (order %s)",
            root_id,
            created_count,
            updated_count,
            cleared_count,
            instance.id,
            instance.order_id,
        )

    # ============================================================
    # === REVISION & ANALYTICS ===
    # ============================================================

    def _emit_lab_new_study_notification(
        self,
        *,
        order: LabOrder,
        patient_id: int,
        visit_id: int | None,
    ) -> None:
        recipients = (
            self.db.query(User)
            .filter(
                User.is_active.is_(True),
                func.lower(User.role).in_(["lab", "labtechnician", "lab_technician"]),
            )
            .all()
        )
        if not recipients:
            return

        async def _send(recipient: User) -> bool:
            return await notification_sender_service.send_lab_event_notification(
                db=self.db,
                recipient=recipient,
                event_type="lab_new_study",
                title="Назначено новое исследование",
                message=f"Для пациента #{patient_id} создано новое исследование.",
                metadata={
                    "order_id": order.id,
                    "patient_id": patient_id,
                    "visit_id": visit_id,
                },
            )

        for recipient in recipients:
            try:
                canonical_created = asyncio.run(_send(recipient))
                if not canonical_created:
                    logger.warning(
                        "[FIX:NOTIFICATIONS] lab_new_study canonical delivery failed",
                        extra={
                            "has_order": order.id is not None,
                        },
                    )
            except RuntimeError as exc:
                logger.warning(
                    "[FIX:NOTIFICATIONS] lab_new_study canonical delivery skipped due runtime context",
                    extra={
                        "has_order": order.id is not None,
                        "error_type": type(exc).__name__,
                    },
                )
            except Exception as exc:
                logger.error(
                    "[FIX:NOTIFICATIONS] lab_new_study canonical delivery error",
                    extra={
                        "has_order": order.id is not None,
                        "error_type": type(exc).__name__,
                    },
                )

    def _emit_lab_results_ready_notification(self, instance: LabReportInstance) -> None:
        """
        P0 fix: emit notifications when lab results are finalized.

        Notifies:
          1. The ordering doctor (if instance has a linked LabOrder with
             requested_by_doctor_id) — so they know results are ready.
          2. The patient via Telegram (if patient has a Telegram link and
             lab_notifications enabled) — so they can pick up results.

        This replaces the old lab_notification_service.py cron
        approach with inline emission from finalize().
        The HTTP release endpoint separately schedules the critical scan
        after finalization commits.
        """
        patient_id = instance.patient_id
        visit_id = instance.visit_id
        template_name = ""
        if instance.template_version and instance.template_version.template:
            template_name = instance.template_version.template.name or ""

        # Count flagged findings for the notification message.
        flagged_count = sum(
            1
            for v in instance.values
            if v.resolved_flag_severity and v.resolved_flag_severity > 0
        )

        # 1. Notify the ordering doctor via in-app notification.
        # LAB-AUDIT-28 P0-2: field name was wrong (lab_order_id → order_id),
        # and LabOrder has no requested_by_doctor_id column — doctor is found
        # via visit.doctor_id. Ordering doctor was NEVER notified on finalize.
        order = None
        if instance.order_id:
            order = (
                self.db.query(LabOrder).filter(LabOrder.id == instance.order_id).first()
            )

        doctor_id = None
        if order and order.visit_id:
            visit = self.db.query(Visit).filter(Visit.id == order.visit_id).first()
            if visit:
                doctor_id = visit.doctor_id
        elif instance.visit_id:
            visit = self.db.query(Visit).filter(Visit.id == instance.visit_id).first()
            if visit:
                doctor_id = visit.doctor_id

        if doctor_id:
            doctor_user = (
                self.db.query(User)
                .join(Doctor, Doctor.user_id == User.id)
                .filter(Doctor.id == doctor_id, User.is_active.is_(True))
                .first()
            )
            if doctor_user:
                try:
                    asyncio.run(
                        notification_sender_service.send_lab_event_notification(
                            db=self.db,
                            recipient=doctor_user,
                            event_type="lab_results_ready",
                            title="Результаты анализов готовы",
                            message=(
                                f"Результаты анализов{' («' + template_name + '»)' if template_name else ''} "
                                f"для пациента #{patient_id} готовы."
                                + (
                                    f" Отклонений: {flagged_count}."
                                    if flagged_count > 0
                                    else ""
                                )
                            ),
                            metadata={
                                "instance_id": instance.id,
                                "patient_id": patient_id,
                                "visit_id": visit_id,
                                "template_name": template_name,
                                "flagged_count": flagged_count,
                            },
                        )
                    )
                    logger.info(
                        "[LAB] results-ready notification sent to doctor user_id=%s",
                        doctor_user.id,
                    )
                except RuntimeError:
                    logger.warning(
                        "[LAB] results-ready doctor notification skipped (event loop active)"
                    )
                except Exception as exc:
                    logger.error(
                        "[LAB] results-ready doctor notification error: %s", exc
                    )

        # 2. Notify the patient via Telegram.
        # The telegram webhook's _send_clinic_lab_results function handles
        # sending PDF results to patients. Here we just log that results are
        # ready — the patient can pull results via the bot's "📄 Results"
        # button, or an admin can use POST /telegram/send-lab-results to
        # push them. A full push integration requires calling the async
        # telegram bot API from this sync context, which is deferred to
        # a background task queue in a future iteration.
        logger.info("Lab results finalized", extra={"has_patient": True})

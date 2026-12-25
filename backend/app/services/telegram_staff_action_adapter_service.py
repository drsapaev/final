"""Protected domain adapters for confirmed Telegram staff actions."""

from __future__ import annotations

import hashlib
from datetime import UTC, date, datetime, time
from decimal import Decimal
from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.crud import audit as crud_audit
from app.models.clinic import Schedule
from app.models.payment import Payment
from app.models.visit import Visit
from app.services.appointment_slot_guard import lock_doctor_for_slot_reservation
from app.services.billing_service import BillingService
from app.services.money_input import MoneyInputError, parse_money
from app.services.payment_invariant_service import PaymentInvariantService
from app.services.payment_refund_guard import (
    has_external_refund,
    local_refund_requires_reconciliation,
    lock_refund_evidence,
)
from app.services.queue_service import QueueBusinessService
from app.services.visit_lifecycle_service import VisitLifecycleService


class TelegramStaffActionAdapterError(ValueError):
    """Raised when a protected staff action cannot be executed safely."""


def _reference_hash(kind: str, value: Any) -> str:
    digest = hashlib.sha256(f"{kind}:{value}".encode()).hexdigest()
    alphabetic_digest = digest[:24].translate(
        str.maketrans("0123456789abcdef", "abcdefghijklmnop")
    )
    return f"{kind}:{alphabetic_digest}"


class TelegramStaffActionAdapterService:
    """Executes confirmed staff actions through the clinic domain layer.

    Telegram remains a request/notification surface. These adapters are intended
    for the protected app confirmation step and do not trust Telegram text as a
    source of raw target identifiers.
    """

    def __init__(self, db: Session):
        self.db = db
        self.queue_service = QueueBusinessService()

    def _record_audit(
        self,
        *,
        action: str,
        actor_user_id: int,
        operation_key: str,
        target_type: str,
        target_id: int | str | None,
        result: str,
        command_key: str | None = None,
        telegram_chat_id: int | None = None,
        reason: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        payload: dict[str, Any] = {
            "actor_user_id": actor_user_id,
            "operation_key": operation_key,
            "command_key": command_key,
            "actor_role": "protected_app_staff",
            "telegram_user_id_hash": (
                _reference_hash("telegram_chat", telegram_chat_id)
                if telegram_chat_id is not None
                else None
            ),
            "action_key": action,
            "target_type": target_type,
            "target_reference_hash": (
                _reference_hash(target_type, target_id)
                if target_id is not None
                else _reference_hash(target_type, operation_key)
            ),
            "result": result,
            "timestamp": datetime.now(UTC).isoformat(),
            "confirmation_required": True,
            "telegram_execution_enabled": False,
            "domain_mutation": result == "completed",
            "state_changing_action": True,
            "redacted": True,
        }
        if reason:
            payload["reason"] = reason
        if extra:
            payload.update(extra)

        crud_audit.log(
            self.db,
            action=action,
            entity_type=target_type,
            entity_id=int(target_id) if isinstance(target_id, int) else None,
            actor_user_id=actor_user_id,
            payload=payload,
        )

    def _confirmed(
        self,
        *,
        actor_user_id: int,
        operation_key: str,
        target_type: str,
        target_id: int | str | None,
        command_key: str | None,
        telegram_chat_id: int | None,
    ) -> None:
        self._record_audit(
            action="staff_action_confirmed",
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type=target_type,
            target_id=target_id,
            result="confirmed",
            telegram_chat_id=telegram_chat_id,
        )

    def _completed(
        self,
        *,
        actor_user_id: int,
        operation_key: str,
        target_type: str,
        target_id: int | str | None,
        command_key: str | None,
        telegram_chat_id: int | None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        self._record_audit(
            action="staff_action_completed",
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type=target_type,
            target_id=target_id,
            result="completed",
            telegram_chat_id=telegram_chat_id,
            extra=extra,
        )

    def _failed(
        self,
        *,
        actor_user_id: int,
        operation_key: str,
        target_type: str,
        target_id: int | str | None,
        command_key: str | None,
        telegram_chat_id: int | None,
        reason: str,
    ) -> None:
        self._record_audit(
            action="staff_action_failed",
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type=target_type,
            target_id=target_id,
            result="failed",
            telegram_chat_id=telegram_chat_id,
            reason=reason,
        )

    def _commit_or_flush(self, commit: bool) -> None:
        if commit:
            self.db.commit()
        else:
            self.db.flush()

    def _lock_payment_change_context(
        self, payment_id: int
    ) -> tuple[Payment | None, PaymentInvariantService]:
        """Lock the parent visit before the payment mutation."""
        invariant_service = PaymentInvariantService(self.db)
        payment_reference = (
            self.db.query(Payment).filter(Payment.id == payment_id).first()
        )
        if payment_reference is None:
            return None, invariant_service

        expected_visit_id = payment_reference.visit_id
        if expected_visit_id is not None:
            invariant_service.lock_visit_for_payment_change(expected_visit_id)

        payment = (
            self.db.query(Payment)
            .filter(Payment.id == payment_id)
            .with_for_update()
            .populate_existing()
            .first()
        )
        if payment is not None and payment.visit_id != expected_visit_id:
            raise TelegramStaffActionAdapterError("payment_visit_changed")
        return payment, invariant_service

    def _synchronize_payment_change(
        self,
        payment: Payment,
        invariant_service: PaymentInvariantService,
    ) -> None:
        """Apply visit and invoice postconditions in the current transaction."""
        if payment.visit_id is None:
            return
        self.db.flush()
        VisitLifecycleService(self.db).restore_operational_status_after_payment_change(
            visit_id=payment.visit_id,
            commit=False,
        )
        invariant_service.synchronize_linked_invoices(
            visit_id=payment.visit_id,
            payment_method=payment.method,
        )
        self.db.flush()

    def staff_call_next_patient(
        self,
        *,
        actor_user_id: int,
        queue_id: int | None = None,
        specialist_id: int | None = None,
        queue_tag: str | None = None,
        target_date: date | None = None,
        telegram_chat_id: int | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        operation_key = "queue_call_or_skip_patient"
        command_key = "/call"
        # Preflight the target before recording a confirmation event. The
        # service rechecks authorization immediately before mutation and this
        # pinned queue id prevents selection from drifting to another owner.
        target = self.queue_service.preview_staff_call_next_patient(
            self.db,
            actor_user_id=actor_user_id,
            queue_id=queue_id,
            specialist_id=specialist_id,
            queue_tag=queue_tag,
            target_date=target_date,
        )
        queue_id = target["queue_id"]
        self._confirmed(
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type="queue",
            target_id=queue_id or queue_tag or "next_patient",
            telegram_chat_id=telegram_chat_id,
        )
        try:
            result = self.queue_service.staff_call_next_patient(
                self.db,
                queue_id=queue_id,
                specialist_id=specialist_id,
                queue_tag=queue_tag,
                target_date=target_date,
                actor_user_id=actor_user_id,
                commit=False,
            )
            self._completed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="queue_entry",
                target_id=result.get("entry_id"),
                telegram_chat_id=telegram_chat_id,
                extra={"queue_time_preserved": result.get("queue_time_preserved")},
            )
            self._commit_or_flush(commit)
            return result
        except Exception as exc:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="queue",
                target_id=queue_id or queue_tag or "next_patient",
                telegram_chat_id=telegram_chat_id,
                reason=type(exc).__name__,
            )
            self._commit_or_flush(commit)
            raise

    def staff_skip_queue_entry(
        self,
        *,
        entry_id: int,
        actor_user_id: int,
        telegram_chat_id: int | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        operation_key = "queue_call_or_skip_patient"
        command_key = "/skip"
        self._confirmed(
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type="queue_entry",
            target_id=entry_id,
            telegram_chat_id=telegram_chat_id,
        )
        try:
            result = self.queue_service.staff_skip_queue_entry(
                self.db,
                entry_id=entry_id,
                actor_user_id=actor_user_id,
                commit=False,
            )
            self._completed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="queue_entry",
                target_id=entry_id,
                telegram_chat_id=telegram_chat_id,
                extra={"queue_time_preserved": result.get("queue_time_preserved")},
            )
            self._commit_or_flush(commit)
            return result
        except Exception as exc:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="queue_entry",
                target_id=entry_id,
                telegram_chat_id=telegram_chat_id,
                reason=type(exc).__name__,
            )
            self._commit_or_flush(commit)
            raise

    def staff_cancel_visit(
        self,
        *,
        visit_id: int,
        actor_user_id: int,
        telegram_chat_id: int | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        operation_key = "visit_cancel_or_move"
        command_key = "/cancel_visit"
        self._confirmed(
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type="visit",
            target_id=visit_id,
            telegram_chat_id=telegram_chat_id,
        )
        try:
            visit = self.db.query(Visit).filter(Visit.id == visit_id).first()
            if not visit:
                raise TelegramStaffActionAdapterError("visit_not_found")
            if str(visit.status or "").lower() in {"closed", "canceled", "cancelled"}:
                raise TelegramStaffActionAdapterError("visit_already_closed")

            previous_visit_status = visit.status
            # Issue #06 Phase 3: delegate to VisitLifecycleService for
            # state machine validation + row lock. The cancel policy is
            # now unified across all channels (UI, Telegram, batch).
            # Note: "cancelled" (British) is normalized to "canceled"
            # (American) by the state machine's _normalize_status().
            from app.services.visit_lifecycle_service import VisitLifecycleService

            # Create a lightweight user-like object for audit logging,
            # since the Telegram adapter uses actor_user_id, not a User object.
            class _TelegramActor:
                def __init__(self, user_id: int) -> None:
                    self.id = user_id

            # BUG 5 fix (Codex P1): use commit=False to preserve atomicity
            # between visit cancellation and queue link cleanup. Previously
            # commit=True committed visit cancellation BEFORE
            # staff_cancel_visit_queue_link() ran, breaking atomicity.
            visit = VisitLifecycleService(self.db).cancel_visit(
                visit_id=visit_id,
                current_user=_TelegramActor(actor_user_id),
                reason=f"Cancelled via Telegram by staff user {actor_user_id}",
                commit=False,  # BUG 5: caller owns the transaction
            )
            queue_result = self.queue_service.staff_cancel_visit_queue_link(
                self.db,
                visit_id=visit_id,
                actor_user_id=actor_user_id,
                commit=False,
            )
            self._completed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="visit",
                target_id=visit_id,
                telegram_chat_id=telegram_chat_id,
                extra={
                    "previous_visit_status": previous_visit_status,
                    "visit_status": visit.status,
                    "queue_entry_status": queue_result.get("status"),
                    "queue_time_preserved": queue_result.get("queue_time_preserved"),
                },
            )
            self._commit_or_flush(commit)
            return {
                "success": True,
                "action": "staff_cancel_visit",
                "visit_id": visit.id,
                "previous_visit_status": previous_visit_status,
                "visit_status": visit.status,
                "queue": queue_result,
            }
        except Exception as exc:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="visit",
                target_id=visit_id,
                telegram_chat_id=telegram_chat_id,
                reason=type(exc).__name__,
            )
            self._commit_or_flush(commit)
            raise

    def staff_move_visit(
        self,
        *,
        visit_id: int,
        new_visit_date: date,
        actor_user_id: int,
        telegram_chat_id: int | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        operation_key = "visit_cancel_or_move"
        command_key = "/move_visit"
        self._confirmed(
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type="visit",
            target_id=visit_id,
            telegram_chat_id=telegram_chat_id,
        )
        try:
            visit = self.db.query(Visit).filter(Visit.id == visit_id).first()
            if not visit:
                raise TelegramStaffActionAdapterError("visit_not_found")
            if str(visit.status or "").lower() in {"closed", "canceled", "cancelled"}:
                raise TelegramStaffActionAdapterError("visit_already_closed")
            if new_visit_date < date.today():
                raise TelegramStaffActionAdapterError("new_visit_date_in_past")

            # PR-1 (Codex round 11+13, P1): same lease coordination as the
            # HTTP/service reschedule paths — a schedule mutation must
            # never COMMIT while a reminder delivery holds the lease, or
            # the in-flight old-generation worker dispatches the obsolete
            # details and the reminder is then sent again for the new
            # generation. Wait for the dispatch to resolve; refuse when
            # the lease survives the wait budget; and bind the mutation
            # ITSELF to the no-live-lease predicate (round 13: the wait
            # alone is not atomic — a claim can land between the last
            # poll and the UPDATE). A no-op move preserves the reminder
            # state and needs no coordination.
            previous_visit_date = visit.visit_date
            schedule_changed = new_visit_date != previous_visit_date
            if schedule_changed:
                from sqlalchemy import or_

                from app.tasks.lease import (
                    LEASE_TTL,
                    wait_for_reminder_lease_clear,
                )

                # Read the generation BEFORE the wait and bind the
                # UPDATE to it (Codex round 16, P2): two overlapping moves
                # that both read generation N cannot both pass — the stale
                # writer's UPDATE matches zero rows and is refused, so it
                # can no longer silently restore an older schedule without
                # advancing the generation. A concurrent move that commits
                # DURING the wait invalidates the read and loses the race
                # below.
                generation = (
                    self.db.query(Visit.reminder_generation)
                    .filter(Visit.id == visit_id)
                    .scalar()
                    or 0
                )
                if not wait_for_reminder_lease_clear(self.db, visit_id):
                    raise TelegramStaffActionAdapterError(
                        "reminder_delivery_in_progress"
                    )
                claimed = (
                    self.db.query(Visit)
                    .filter(
                        Visit.id == visit_id,
                        Visit.reminder_generation == generation,
                        or_(
                            Visit.reminder_claimed_at.is_(None),
                            Visit.reminder_claimed_at < datetime.now(UTC) - LEASE_TTL,
                        ),
                    )
                    .update(
                        {
                            "visit_date": new_visit_date,
                            "reminder_sent_at": None,
                            "reminder_generation": generation + 1,
                        },
                        synchronize_session=False,
                    )
                )
                if claimed == 0:
                    # The visit still exists — the conditional UPDATE lost
                    # the race: either to a claim that landed after the
                    # wait loop's last poll (live dispatch) or to a
                    # concurrent move that already bumped the generation.
                    current_gen = (
                        self.db.query(Visit.reminder_generation)
                        .filter(Visit.id == visit_id)
                        .scalar()
                    )
                    if current_gen != generation:
                        raise TelegramStaffActionAdapterError(
                            "visit_schedule_changed_concurrently"
                        )
                    raise TelegramStaffActionAdapterError(
                        "reminder_delivery_in_progress"
                    )
                # Sync the identity-map instance with the atomic UPDATE.
                self.db.refresh(visit)
                # P1 (owner review of 9e6c0f6c1): the bulk query(Visit)
                # .update(..., synchronize_session=False) above writes
                # visit_date — a PROJECTION column of the derma read model —
                # straight to Core SQL: the after_flush listener never sees
                # bulk Query.update() (the same blind-spot class as the
                # reschedule paths, owner fact-check 5625c8f1b), and
                # derma_history_entries silently stayed on the old date
                # while visits.visit_date moved (owner repro: 2026-10-20
                # vs 2026-11-05). Re-project the visit's read-model rows in
                # THE SAME transaction — after refresh(visit), before
                # _commit_or_flush: a rollback of the move rolls the
                # projection back too. No-op for visits without EMR
                # (cheap, safe to always call).
                from app.services.derma_history_projection import (
                    resync_derma_history_for_visits,
                )

                resync_derma_history_for_visits(self.db, [visit_id])
            else:
                visit.visit_date = new_visit_date
            # The lease is never written by mutations — Codex round 8, P1
            # (a delivery in flight keeps its finalize binding;
            # new-generation jobs are deferred by the live lease instead
            # of duplicating it).
            queue_result = self.queue_service.staff_move_visit_queue_link(
                self.db,
                visit_id=visit_id,
                actor_user_id=actor_user_id,
                commit=False,
            )
            self._completed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="visit",
                target_id=visit_id,
                telegram_chat_id=telegram_chat_id,
                extra={
                    "previous_visit_date": (
                        previous_visit_date.isoformat() if previous_visit_date else None
                    ),
                    "visit_date": visit.visit_date.isoformat(),
                    "queue_entry_status": queue_result.get("status"),
                    "queue_time_preserved": queue_result.get("queue_time_preserved"),
                },
            )
            self._commit_or_flush(commit)
            return {
                "success": True,
                "action": "staff_move_visit",
                "visit_id": visit.id,
                "previous_visit_date": previous_visit_date,
                "visit_date": visit.visit_date,
                "queue": queue_result,
            }
        except Exception as exc:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="visit",
                target_id=visit_id,
                telegram_chat_id=telegram_chat_id,
                reason=type(exc).__name__,
            )
            self._commit_or_flush(commit)
            raise

    def staff_change_payment_status(
        self,
        *,
        payment_id: int,
        new_status: str,
        actor_user_id: int,
        telegram_chat_id: int | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        operation_key = "payment_status_change"
        command_key = "/payment_status"
        self._confirmed(
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type="payment",
            target_id=payment_id,
            telegram_chat_id=telegram_chat_id,
        )
        try:
            payment, invariant_service = self._lock_payment_change_context(payment_id)
            if payment is None:
                raise ValueError(f"Платеж {payment_id} не найден")
            target_status = str(new_status).strip().lower()
            if target_status == "refunded":
                raise TelegramStaffActionAdapterError(
                    "payment_refund_requires_refund_action"
                )
            if payment.provider and target_status in {"cancelled", "void"}:
                raise TelegramStaffActionAdapterError(
                    "payment_provider_terminal_status_requires_cashier"
                )
            payment = BillingService(self.db).update_payment_status(
                payment_id,
                target_status,
                meta={
                    "staff_action": "telegram_confirmed_payment_status_change",
                    "actor_user_id": actor_user_id,
                },
                commit=False,
            )
            self._synchronize_payment_change(payment, invariant_service)
            self._completed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="payment",
                target_id=payment_id,
                telegram_chat_id=telegram_chat_id,
                extra={"payment_status": payment.status},
            )
            self._commit_or_flush(commit)
            return {
                "success": True,
                "action": "staff_change_payment_status",
                "payment_id": payment.id,
                "status": payment.status,
            }
        except Exception as exc:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="payment",
                target_id=payment_id,
                telegram_chat_id=telegram_chat_id,
                reason=type(exc).__name__,
            )
            self._commit_or_flush(commit)
            raise

    def staff_refund_payment(
        self,
        *,
        payment_id: int,
        actor_user_id: int,
        amount: Decimal | int | str | None = None,
        reason: str | None = None,
        telegram_chat_id: int | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        operation_key = "refund_issue"
        command_key = "/refund"
        self._confirmed(
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type="payment",
            target_id=payment_id,
            telegram_chat_id=telegram_chat_id,
        )
        try:
            lock_refund_evidence(self.db)
            payment, invariant_service = self._lock_payment_change_context(payment_id)
            if not payment:
                raise TelegramStaffActionAdapterError("payment_not_found")
            if payment.status not in {"paid", "completed"}:
                raise TelegramStaffActionAdapterError("payment_status_not_refundable")
            if local_refund_requires_reconciliation(payment):
                raise TelegramStaffActionAdapterError(
                    "payment_provider_refund_requires_cashier"
                )
            if has_external_refund(self.db, payment_id):
                raise TelegramStaffActionAdapterError("payment_refund_already_routed")

            already_refunded = payment.refunded_amount or Decimal("0")
            available = payment.amount - already_refunded
            try:
                refund_amount = parse_money(available if amount is None else amount)
            except MoneyInputError as exc:
                raise TelegramStaffActionAdapterError(
                    "payment_refund_amount_invalid"
                ) from exc
            if refund_amount <= 0:
                raise TelegramStaffActionAdapterError("refund_amount_not_positive")
            if refund_amount > available:
                raise TelegramStaffActionAdapterError("refund_amount_exceeds_available")

            payment.refunded_amount = already_refunded + refund_amount
            payment.refund_reason = (reason or "Protected staff Telegram action")[:512]
            payment.refunded_at = datetime.now(UTC)
            payment.refunded_by = actor_user_id
            if payment.refunded_amount >= payment.amount:
                # Issue #06 Phase 4b B3: Replaced direct payment.status = "refunded"
                # with billing_service.update_payment_status() to enforce payment
                # state machine validation.
                from app.services.billing_service import BillingService

                payment = BillingService(self.db).update_payment_status(
                    payment_id=payment.id,
                    new_status="refunded",
                    commit=False,
                )

            self._synchronize_payment_change(payment, invariant_service)

            self._completed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="payment",
                target_id=payment_id,
                telegram_chat_id=telegram_chat_id,
                extra={
                    "payment_status": payment.status,
                    "refund_amount": str(refund_amount),
                    "refunded_amount": str(payment.refunded_amount),
                },
            )
            self._commit_or_flush(commit)
            return {
                "success": True,
                "action": "staff_refund_payment",
                "payment_id": payment.id,
                "status": payment.status,
                "refund_amount": refund_amount,
                "refunded_amount": payment.refunded_amount,
                "remaining_amount": payment.amount - payment.refunded_amount,
            }
        except Exception as exc:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="payment",
                target_id=payment_id,
                telegram_chat_id=telegram_chat_id,
                reason=type(exc).__name__,
            )
            self._commit_or_flush(commit)
            raise

    def staff_change_doctor_schedule(
        self,
        *,
        schedule_id: int,
        actor_user_id: int,
        start_time: time | None = None,
        end_time: time | None = None,
        breaks: list[dict[str, str]] | None = None,
        active: bool | None = None,
        telegram_chat_id: int | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        operation_key = "doctor_schedule_change"
        command_key = "/change_schedule"
        self._confirmed(
            actor_user_id=actor_user_id,
            operation_key=operation_key,
            command_key=command_key,
            target_type="schedule",
            target_id=schedule_id,
            telegram_chat_id=telegram_chat_id,
        )
        try:
            schedule = (
                self.db.query(Schedule).filter(Schedule.id == schedule_id).first()
            )
            if not schedule:
                raise TelegramStaffActionAdapterError("schedule_not_found")

            # Serialize this alternate schedule writer with booking
            # confirmation. Re-read the schedule after acquiring the Doctor
            # lock so a concurrent Admin edit cannot leave us with stale row
            # state while applying the Telegram change.
            lock_doctor_for_slot_reservation(self.db, schedule.doctor_id)
            schedule = (
                self.db.query(Schedule)
                .filter(Schedule.id == schedule_id)
                .populate_existing()
                .with_for_update()
                .first()
            )
            if not schedule:
                raise TelegramStaffActionAdapterError("schedule_not_found")
            if (
                start_time is None
                and end_time is None
                and breaks is None
                and active is None
            ):
                raise TelegramStaffActionAdapterError("schedule_change_empty")
            if (
                start_time is not None
                and end_time is not None
                and start_time >= end_time
            ):
                raise TelegramStaffActionAdapterError("schedule_time_range_invalid")

            previous = {
                "start_time": (
                    schedule.start_time.isoformat() if schedule.start_time else None
                ),
                "end_time": (
                    schedule.end_time.isoformat() if schedule.end_time else None
                ),
                "active": schedule.active,
            }
            if start_time is not None:
                schedule.start_time = start_time
            if end_time is not None:
                schedule.end_time = end_time
            if breaks is not None:
                schedule.breaks = breaks
            if active is not None:
                schedule.active = active

            self._completed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="schedule",
                target_id=schedule_id,
                telegram_chat_id=telegram_chat_id,
                extra={
                    "previous": previous,
                    "start_time": (
                        schedule.start_time.isoformat() if schedule.start_time else None
                    ),
                    "end_time": (
                        schedule.end_time.isoformat() if schedule.end_time else None
                    ),
                    "active": schedule.active,
                },
            )
            self._commit_or_flush(commit)
            return {
                "success": True,
                "action": "staff_change_doctor_schedule",
                "schedule_id": schedule.id,
                "start_time": schedule.start_time,
                "end_time": schedule.end_time,
                "active": schedule.active,
            }
        except HTTPException:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="schedule",
                target_id=schedule_id,
                telegram_chat_id=telegram_chat_id,
                reason="HTTPException",
            )
            self._commit_or_flush(commit)
            raise
        except Exception as exc:
            self.db.rollback()
            self._failed(
                actor_user_id=actor_user_id,
                operation_key=operation_key,
                command_key=command_key,
                target_type="schedule",
                target_id=schedule_id,
                telegram_chat_id=telegram_chat_id,
                reason=type(exc).__name__,
            )
            self._commit_or_flush(commit)
            raise

/**
 * Registrar Panel — row action routing hook.
 *
 * PR-UI-13-5: extracted verbatim from RegistrarPanel.tsx — the four
 * row-action routers:
 * - openRecordPreview / openRecordEditor: view vs edit separation
 *   (contract-pinned; the editor's three-setter open sequence preserved)
 * - handleTableAction: EnhancedAppointmentsTable onActionClick switch
 *   (in_cabinet/complete confirm dialogs, payment/print/cancel/reschedule/
 *   more routing)
 * - handleContextMenuAction: the context-menu action switch (view/edit/
 *   in_cabinet/call/complete/payment/print/reschedule/cancel/call_patient
 *   tel-sanitization R-24/force_majeure)
 *
 * The confirm dialogs use the shared useConfirm hook result passed in.
 */
import { useCallback } from 'react';
import logger from '../../utils/logger';
import notify from '../../services/notify';
import { canAddServiceTodayForRow, getAddServiceTodayPatientId, isMultiRecordAggregateRow } from './registrarHelpers';
import type { Appointment } from '../../types/domain/clinic';
import type {
  CancelDialogState,
  ContextMenuState,
  ForceMajeureModalState,
  PaymentDialogState,
  PrintDialogState,
  RecordPreviewDialogState,
} from './useRegistrarDialogs';

export const useRegistrarRowActions = ({
  setRecordPreviewDialog,
  setPaymentDialog,
  setPrintDialog,
  setCancelDialog,
  setContextMenu,
  setForceMajeureModal,
  openRescheduleDialog,
  setWizardEditMode,
  setWizardInitialData,
  setShowWizard,
  confirm,
  updateAppointmentStatus,
  handleStartVisit,
  tI18n,
}: {
  setRecordPreviewDialog: (value: RecordPreviewDialogState) => void;
  setPaymentDialog: (value: PaymentDialogState) => void;
  setPrintDialog: (value: PrintDialogState) => void;
  setCancelDialog: (value: CancelDialogState) => void;
  setContextMenu: (value: ContextMenuState) => void;
  setForceMajeureModal: (value: ForceMajeureModalState) => void;
  openRescheduleDialog: (data: Record<string, unknown>) => void;
  setWizardEditMode: (editMode: boolean) => void;
  setWizardInitialData: (data: Record<string, unknown> | null) => void;
  setShowWizard: (open: boolean) => void;
  confirm: (options: Record<string, unknown>) => Promise<boolean>;
  updateAppointmentStatus: (recordSelectionKey: unknown, status: string, reason?: string, sourceRecord?: Record<string, unknown> | null) => Promise<unknown>;
  handleStartVisit: (appointment: Record<string, unknown>) => Promise<unknown>;
  tI18n: (key: string, options?: Record<string, unknown>) => string;
}) => {
  const openRecordPreview = useCallback((row: unknown) => {
    setRecordPreviewDialog({ open: true, row: row as Appointment });
  }, [setRecordPreviewDialog]);

  const openRecordEditor = useCallback((row: unknown) => {
    const appt = row as Appointment;
    // REG-FE-013 (audit ledger 3803): в диагностику — только безопасные
    // факты (счётчики записей), без ФИО пациента.
    if (isMultiRecordAggregateRow(appt as Record<string, unknown>)) {
      logger.info('[RegistrarPanel] Opening edit wizard for aggregate all-departments row', {
        groupedRecords: appt?.grouped_records?.length || 0,
        recordRefs: appt?.grouped_record_refs?.length || 0,
        aggregatedIds: appt?.aggregated_ids?.length || 0
      });
    }

    // UX Audit R-3.6: убрано логирование patient_fio (PII leak).
    logger.info('[RegistrarPanel] Opening edit wizard for appointment:', appt?.id);
    setWizardEditMode(true);
    setWizardInitialData(appt as Record<string, unknown>);
    setShowWizard(true);
  }, [setWizardEditMode, setWizardInitialData, setShowWizard]);

  // PR-UI-13-4: table row-action routing extracted from the EAT JSX prop into
  // a panel-level callback (verbatim switch body) — passed to WorklistView.
  const handleTableAction = useCallback(async (action: string, row: Record<string, unknown>, event?: unknown) => {
    switch (action) {
        case 'view':
          // REG-FE-013: безопасные факты вместо дампа строки (ФИО/телефон).
          logger.info('[RegistrarPanel] Row action: view', { recordId: row.id });
          openRecordPreview(row as unknown as Appointment);
          break;
        case 'edit':
          // UX Audit R-3.6: убрано логирование patient_fio (PII leak).
          logger.info('[RegistrarPanel] Открытие мастера редактирования для appointment:', row.id);
          openRecordEditor(row);
          break;
        case 'payment':
          logger.info('[RegistrarPanel] Row action: payment', { recordId: row.id });
          setPaymentDialog({ open: true, row: row as unknown as Appointment, paid: false, source: 'table' });
          break;
        case 'in_cabinet': {
          // UX Audit Registrar #2: window.confirm() → useConfirm hook.
          // Раньше: if (!window.confirm(`Отправить пациента "..." в кабинет?`)) break;
          // Теперь: macOS-style ConfirmDialog через useConfirm.
          const inCabinetName = row.patient_fio || row.patient_name || '';
          const inCabinetOk = await confirm({
            title: tI18n('registrar.send_to_cabinet_title'),
            message: tI18n('registrar.send_to_cabinet_message', { name: inCabinetName }),
            confirmLabel: tI18n('registrar.send_to_cabinet_confirm'),
            cancelLabel: tI18n('registrar.cancel'),
            intent: 'primary',
          });
          if (!inCabinetOk) break;
          logger.info('[RegistrarPanel] Row action: in_cabinet', { recordId: row.id });
          updateAppointmentStatus(row.id, 'in_cabinet', '', row as Record<string, unknown>);
          break;
        }
        case 'call':
          logger.info('[RegistrarPanel] Row action: call', { recordId: row.id });
          handleStartVisit(row as Record<string, unknown>);
          break;
        case 'complete': {
          // UX Audit Registrar #2: window.confirm() → useConfirm hook.
          const completeName = row.patient_fio || row.patient_name || '';
          const completeOk = await confirm({
            title: tI18n('registrar.complete_visit_title'),
            message: tI18n('registrar.complete_visit_message', { name: completeName }),
            confirmLabel: tI18n('registrar.complete_visit_confirm'),
            cancelLabel: tI18n('registrar.cancel'),
            intent: 'primary',
          });
          if (!completeOk) break;
          logger.info('[RegistrarPanel] Row action: complete', { recordId: row.id });
          updateAppointmentStatus(row.id, 'done', '', row as Record<string, unknown>);
          break;
        }
        case 'print':
          logger.info('[RegistrarPanel] Row action: print', { recordId: row.id });
          setPrintDialog({ open: true, type: 'ticket', data: row as Record<string, unknown> });
          break;
        // UX Audit Registrar #4: cancel и reschedule теперь доступны
        // как inline кнопки, а не только через context menu.
        case 'reschedule':
          // PR-UI-13-3: former setRescheduleData(row) + setShowSlotsModal(true)
          // consolidated into one reducer action.
          openRescheduleDialog(row as Record<string, unknown>);
          break;
        case 'cancel':
          setCancelDialog({ open: true, row: row as unknown as Appointment, reason: '' });
          break;
        case 'more':{
            // Показать контекстное меню с дополнительными действиями
            const evt = event as { target?: HTMLElement; clientX?: number; clientY?: number } | undefined;
            const rect = evt?.target?.getBoundingClientRect();
            setContextMenu({
              open: true,
              row,
              position: {
                x: rect?.right || evt?.clientX || 0,
                y: rect?.top || evt?.clientY || 0
              }
            });
            break;
          }
        default:
          break;
    }
  }, [openRecordPreview, openRecordEditor, confirm, updateAppointmentStatus, handleStartVisit, setPaymentDialog, setPrintDialog, setCancelDialog, setContextMenu, openRescheduleDialog]);

  const handleContextMenuAction = useCallback(async (action: string, row: Appointment) => {
    switch (action) {
      case 'view':
        openRecordPreview(row as unknown as Appointment);
        break;
      case 'edit':
        openRecordEditor(row);
        logger.info('[RegistrarPanel] Row action: edit (context)', { recordId: row.id });
        break;
      case 'add_service_today': {
        if (!canAddServiceTodayForRow(row as Record<string, unknown>)) break;
        const patientId = getAddServiceTodayPatientId(row as Record<string, unknown>);
        setWizardEditMode(false);
        setWizardInitialData({
          add_service_today: true,
          ...(patientId === null ? { add_service_choose_patient: true } : { patient_id: patientId }),
          patient_fio: row.patient_fio || row.patient_name,
        });
        setShowWizard(true);
        break;
      }
      case 'in_cabinet': {
        // UX Audit R-1.2: добавлен confirm для критичных действий в context menu.
        // Раньше: handleContextMenuAction вызывал updateAppointmentStatus напрямую,
        // без подтверждения. В то же время inline onActionClick в таблице требовал
        // confirm. Это нарушение Nielsen #4 (consistency) + #5 (error prevention).
        const inCabinetName = row.patient_fio || row.patient_name || '';
        const inCabinetOk = await confirm({
          title: tI18n('registrar.send_to_cabinet_title'),
          message: tI18n('registrar.send_to_cabinet_message', { name: inCabinetName }),
          confirmLabel: tI18n('registrar.send_to_cabinet_confirm'),
          cancelLabel: tI18n('registrar.cancel'),
          intent: 'primary',
        });
        if (!inCabinetOk) break;
        // REG-FE-014 (audit 3803): подтверждение принадлежит единственному
        // владельцу — useRegistrarActions (тост только после фактического
        // успеха команды). Меню больше не заявляет успех для отклонённой
        // команды и не дублирует тост при реальном успехе.
        await updateAppointmentStatus(row.id, 'in_cabinet', '', row as Record<string, unknown>);
        break;
      }
      case 'call':
        await handleStartVisit(row as Record<string, unknown>);
        break;
      case 'complete': {
        // UX Audit R-1.2: confirm для завершения приёма в context menu.
        const completeName = row.patient_fio || row.patient_name || '';
        const completeOk = await confirm({
          title: tI18n('registrar.complete_visit_title'),
          message: tI18n('registrar.complete_visit_message', { name: completeName }),
          confirmLabel: tI18n('registrar.complete_visit_confirm'),
          cancelLabel: tI18n('registrar.cancel'),
          intent: 'primary',
        });
        if (!completeOk) break;
        // REG-FE-014 (audit 3803): см. in_cabinet выше — владелец тоста
        // useRegistrarActions, не контекстное меню.
        await updateAppointmentStatus(row.id, 'done', '', row as Record<string, unknown>);
        break;
      }
      case 'payment':
        setPaymentDialog({ open: true, row: row as unknown as Appointment, paid: false, source: 'context' });
        break;
      case 'print':
        setPrintDialog({ open: true, type: 'ticket', data: row as Record<string, unknown> });
        break;
      case 'reschedule':
        // PR-UI-13-3: former setRescheduleData(row) + setShowSlotsModal(true)
        // consolidated into one reducer action.
        openRescheduleDialog(row as Record<string, unknown>);
        break;
      case 'cancel':
        setCancelDialog({ open: true, row: row as unknown as Appointment, reason: '' });
        break;
      case 'call_patient':
        if (row.patient_phone) {
          // R-24 fix: санитизация tel: URL — оставляем только digits и +.
          // Предотвращает injection через специальные символы в phone field.
          const sanitizedPhone = String(row.patient_phone).replace(/[^\d+]/g, '');
          // UX Audit R-2.5: используем нативный <a> anchor вместо window.open().
          // window.open() может блокироваться браузером как pop-up, т.к. этот
          // handler вызывается не из прямого user-gesture (через context menu).
          // Нативный anchor — стандартный паттерн для tel: ссылок.
          const link = document.createElement('a');
          link.href = `tel:${sanitizedPhone}`;
          link.style.display = 'none';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        }
        break;
      case 'force_majeure': {
        // #3808 (CR-01 / REG-FE-025): цель форс-мажора — канонический
        // владелец строки read-модели (queue_owner_kind/queue_owner_id),
        // а НЕ legacy-поля врача. Ресурсная, смешанная или неизвестная
        // очередь не может быть молча перенаправлена на «случайного»
        // врача всей очередью: такое действие видно недоступно, пока у
        // бэкенда нет безопасного ресурсного контракта.
        // Review round 2 (P1 queue identity): daily_queue_id — такой же
        // обязательный факт строки: без него бэкенд не может привязать
        // операцию к конкретной очереди (резолюция специалиста способна
        // выбрать общую ресурсную очередь) — действие тоже недоступно.
        const ownerKind = row.queue_owner_kind ?? null;
        const ownerId = row.queue_owner_id ?? null;
        const dailyQueueId =
          typeof row.daily_queue_id === 'number' && row.daily_queue_id > 0
            ? row.daily_queue_id
            : null;
        const ownerIsUnambiguousDoctor =
          ownerKind === 'doctor' && typeof ownerId === 'number' && ownerId > 0;

        if (ownerIsUnambiguousDoctor && dailyQueueId) {
          const targetDate =
            (typeof row.record_date === 'string' && row.record_date) ||
            (typeof row.date === 'string' && row.date) ||
            null;
          setForceMajeureModal({
            open: true,
            specialistId: ownerId,
            specialistName:
              row.doctor_name || row.specialist_name || row.queue_name || tI18n('registrarPanel.rp_all_specialists'),
            targetDate,
            dailyQueueId,
          });
        } else {
          logger.info('[RegistrarPanel] Force majeure unavailable: row owner is not an unambiguous doctor or the canonical queue identity is missing', {
            ownerKind,
            ownerId,
            dailyQueueId,
          });
          notify.warning(
            tI18n(ownerIsUnambiguousDoctor ? 'misc.fm_queue_unbound' : 'misc.fm_owner_unsupported'),
          );
        }
        break;
      }
      default:
        logger.info('Неизвестное действие:', action);
        break;
    }
  }, [updateAppointmentStatus, handleStartVisit, openRecordPreview, openRecordEditor, confirm, setPaymentDialog, setPrintDialog, setCancelDialog, setForceMajeureModal, openRescheduleDialog, setWizardEditMode, setWizardInitialData, setShowWizard]);

  return {
    openRecordPreview,
    openRecordEditor,
    handleTableAction,
    handleContextMenuAction,
  };
};

export default useRegistrarRowActions;

/**
 * PR-UI-09e-2: EnhancedAppointmentsTable presentation module —
 * cell renderers hook + canonical DataTable column builder.
 *
 * Verbatim move from EnhancedAppointmentsTable.tsx:
 *   - useAppointmentsTableRenderers: renderStatus / renderServices /
 *     renderVisitType / renderPaymentType / renderQueueNumbers (+ the two
 *     SSOT void-blocks). useCallback wrappers preserved; deps arrays list
 *     ONLY closure values (withOpacity / createServiceMapping are now
 *     stable module-scope imports from appointmentsTableContracts —
 *     dropped from deps, documented per react-hooks/exhaustive-deps).
 *   - buildAppointmentsTableColumns: the 13-column configuration (select /
 *     № / patient / phone / birth-year / address / visit-type / services /
 *     payment+lab / date / status / cost / actions). All identifiers are
 *     destructured from the deps object so the moved column bodies stay
 *     byte-identical to the original.
 *
 * File shape follows the RRT precedent (refundRequestsColumns.tsx,
 * PR-UI-14-6): renderers + columns live in ONE presentation module.
 */

import { useCallback } from 'react';
import { Phone, Home, FileText, Eye, Edit, X, MoreHorizontal, CalendarClock, Calendar, Clock, Layers, ArrowRightLeft } from 'lucide-react';
import {
  CheckCircle,
  User,
  CreditCard,
  XCircle,
  AlertCircle, Stethoscope, Activity, HelpCircle } from 'lucide-react';
import { Checkbox, Tooltip } from '../ui/macos';
import type { DataTableColumn } from '../ui/DataTable';
import { QueueActionButtons } from '../queue/QueueManagementCard';
import { getRegistrarTimestampDisplay } from '../../utils/dateUtils';
import type { RegistrarTimestampRecord } from '../../utils/dateUtils';
import { getLocalDateString } from '../../utils/dateUtils';
import { getServiceDisplayName } from '../../utils/serviceCodeResolver';
import { isAllFreeApprovalPending, PAYMENT_RECONCILIATION_REQUIRED } from '../../utils/registrarAggregation';
import { canAddServiceTodayForRow, getRegistrarCancelTargets, getRegistrarRescheduleVisitIds, isMultiRecordAggregateRow } from '../../pages/registrar/registrarHelpers';
import type { Appointment, QueueNumberInfo } from '../../types/domain/clinic';
import { normalizeIssuedQueueTicket } from '../../pages/registrar/registrarHelpers';
import {
  type AppointmentRow,
  type AppointmentsTranslationFn,
  withOpacity,
  createServiceMapping,
  getBackendActionAvailability,
  getSessionColorIndex,
} from './appointmentsTableContracts';

function formatWorklistAmount(amount: number, currency: unknown, t: AppointmentsTranslationFn) {
  return typeof currency === 'string' && currency && currency !== 'UZS'
    ? `${amount.toLocaleString()} ${currency}`
    : t('misc.eat_amount_with_currency', { amount: amount.toLocaleString() });
}

export interface UseAppointmentsTableRenderersParams {
  t: AppointmentsTranslationFn;
  services: Record<string, unknown>;
  data: AppointmentRow[];
  /** Registrar worklist only: never invent an assigned ticket from row order. */
  preferCanonicalQueueNumber?: boolean;
}

export const useAppointmentsTableRenderers = ({ t, services, data, preferCanonicalQueueNumber = false }: UseAppointmentsTableRenderersParams) => {
  // ⭐ SSOT: Display helper for services with queue numbers
  // Format: "K01 (1), D01 (2), L10 (3)"
  void useCallback((rows: Appointment[]) => {
    if (!rows || rows.length === 0) return '—';

    return rows.map((row: Appointment) => {
      let serviceDisplay = '—';
      if (Array.isArray(row.services) && row.services.length > 0) {
        const svc = row.services[0];
        serviceDisplay = typeof svc === 'object' ? svc.code || svc.name || '—' : String(svc);
      } else if (row.service_codes && row.service_codes.length > 0) {
        serviceDisplay = row.service_codes[0];
      }

      const queueNum = row.queue_number ?? row.number ?? '?';
      return `${serviceDisplay} (${queueNum})`;
    }).join(', ');
  }, []);

  // ⭐ SSOT: Display helper for queue numbers
  // Format: "1, 2, 3"
  void useCallback((rows: Appointment[]) => {
    if (!rows || rows.length === 0) return '—';
    return rows.map((r) => r.queue_number ?? r.number ?? '?').join(', ');
  }, []);

  // ✅ Улучшенный рендер статуса (полный контекстный)
  const renderStatus = useCallback((status: string): React.ReactNode => {
    const statusConfig = {
      // Статусы записи
      scheduled: {
        color: 'var(--mac-accent-blue)',
        bg: withOpacity('var(--mac-accent-blue)', 0.12),
        icon: Calendar,
        text: t('misc.eat_status_scheduled'),
        emoji: '📅'
      },
      confirmed: {
        color: 'var(--mac-success)',
        bg: withOpacity('var(--mac-success)', 0.12),
        icon: CheckCircle,
        text: t('misc.eat_status_confirmed'),
        emoji: '✅'
      },

      // Статусы очереди
      waiting: {
        color: 'var(--mac-warning)',
        bg: withOpacity('var(--mac-warning)', 0.12),
        icon: Clock,
        text: t('misc.eat_status_waiting'),
        emoji: '⏳'
      },
      queued: {
        color: 'var(--mac-warning)',
        bg: withOpacity('var(--mac-warning)', 0.12),
        icon: Clock,
        text: t('misc.eat_status_queued'),
        emoji: '⏳'
      },
      called: {
        color: 'var(--mac-accent-blue)',
        bg: withOpacity('var(--mac-accent-blue)', 0.12),
        icon: User,
        text: t('misc.eat_status_called'),
        emoji: '📢'
      },
      in_progress: {
        color: 'var(--mac-accent-blue)',
        bg: withOpacity('var(--mac-accent-blue)', 0.12),
        icon: User,
        text: t('misc.eat_status_in_progress'),
        emoji: '👨‍⚕️'
      },
      in_cabinet: {
        color: 'var(--mac-accent-blue)',
        bg: withOpacity('var(--mac-accent-blue)', 0.12),
        icon: User,
        text: t('misc.eat_status_in_cabinet'),
        emoji: '👤'
      },
      in_visit: {
        color: 'var(--mac-accent-blue)',
        bg: withOpacity('var(--mac-accent-blue)', 0.12),
        icon: User,
        text: t('misc.eat_status_in_visit'),
        emoji: '👨‍⚕️'
      },

      // Завершённые статусы
      served: {
        color: 'var(--mac-success)',
        bg: withOpacity('var(--mac-success)', 0.12),
        icon: CheckCircle,
        text: t('misc.eat_status_served'),
        emoji: '✅'
      },
      done: {
        color: 'var(--mac-success)',
        bg: withOpacity('var(--mac-success)', 0.12),
        icon: CheckCircle,
        text: t('misc.eat_status_done'),
        emoji: '✅'
      },

      // Статусы оплаты
      paid_pending: {
        color: 'var(--mac-warning)',
        bg: withOpacity('var(--mac-warning)', 0.12),
        icon: CreditCard,
        text: t('misc.eat_status_paid_pending'),
        emoji: '⏳'
      },
      payment_paid: {
        color: 'var(--mac-success)',
        bg: withOpacity('var(--mac-success)', 0.12),
        icon: CheckCircle,
        text: t('misc.eat_status_payment_paid'),
        emoji: '✅'
      },
      paid: {
        color: 'var(--mac-success)',
        bg: withOpacity('var(--mac-success)', 0.12),
        icon: CheckCircle,
        text: t('misc.eat_status_paid'),
        emoji: '✅'
      },

      // Отрицательные статусы
      cancelled: {
        color: 'var(--mac-error)',
        bg: withOpacity('var(--mac-error)', 0.12),
        icon: XCircle,
        text: t('misc.eat_status_cancelled'),
        emoji: '❌'
      },
      // ✅ Исправлено: поддержка написания с одной l (как на бэкенде)
      canceled: {
        color: 'var(--mac-error)',
        bg: withOpacity('var(--mac-error)', 0.12),
        icon: XCircle,
        text: t('misc.eat_status_canceled'),
        emoji: '❌'
      },
      no_show: {
        color: 'var(--mac-text-secondary)',
        bg: withOpacity('var(--mac-text-secondary)', 0.12),
        icon: AlertCircle,
        text: t('misc.eat_status_no_show'),
        emoji: '👻'
      },

      // Старые статусы (для совместимости)
      plan: {
        color: 'var(--mac-accent-blue)',
        bg: withOpacity('var(--mac-accent-blue)', 0.12),
        icon: Calendar,
        text: t('misc.eat_status_plan'),
        emoji: '📅'
      },

      // REG-FE-052 (audit ledger 3803): канонические статусы очереди из
      // backend/app/services/queue_status.py (in_service, diagnostics,
      // incomplete, rescheduled) — раньше ЛЮБОЙ неизвестный статус
      // молча рисовался как «Запланирован».
      in_service: {
        color: 'var(--mac-accent-blue, rgb(0 122 255))',
        bg: withOpacity('var(--mac-accent-blue, rgb(0 122 255))', 0.12),
        icon: Stethoscope,
        text: t('misc.eat_status_in_cabinet'),
        emoji: '🩺'
      },
      diagnostics: {
        color: 'var(--mac-accent-purple, rgb(175 82 222))',
        bg: withOpacity('var(--mac-accent-purple, rgb(175 82 222))', 0.12),
        icon: Activity,
        text: t('misc.eat_status_diagnostics'),
        emoji: '🔬'
      },
      incomplete: {
        color: 'var(--mac-warning, rgb(255 149 0))',
        bg: withOpacity('var(--mac-warning, rgb(255 149 0))', 0.12),
        icon: AlertCircle,
        text: t('misc.eat_status_incomplete'),
        emoji: '⚠️'
      },
      rescheduled: {
        color: 'var(--mac-text-secondary, rgb(142 142 147))',
        bg: withOpacity('var(--mac-text-secondary, rgb(142 142 147))', 0.12),
        icon: CalendarClock,
        text: t('misc.eat_status_rescheduled'),
        emoji: '🔁'
      },

      // REGAGG-FE-002 (owner group100, 2026-11-16): агрегат «Все отделения»
      // с разными per-record статусами — честная mixed-пометка, а не статус
      // первой записи. Не клиническое состояние: состав статусов виден в
      // grouped_record_statuses / grouped_records[].status.
      mixed: {
        color: 'var(--mac-accent-purple, rgb(175 82 222))',
        bg: withOpacity('var(--mac-accent-purple, rgb(175 82 222))', 0.12),
        icon: Layers,
        text: t('misc.eat_status_mixed'),
        emoji: '🧩'
      }
    };

    // REG-FE-052: неизвестный статус больше НЕ изобретает «Запланирован» —
    // показываем честный серый бейдж с исходным значением статуса.
    const config = statusConfig[status as keyof typeof statusConfig] || {
      color: 'var(--mac-text-secondary, rgb(142 142 147))',
      bg: withOpacity('var(--mac-text-secondary, rgb(142 142 147))', 0.12),
      icon: HelpCircle,
      text: String(status || '—'),
      emoji: '❔'
    };

    return (
      <div
        className="status-badge"
        title={config.text}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 'var(--mac-spacing-1)',
          padding: 'var(--mac-spacing-1) var(--mac-spacing-2)',
          borderRadius: 'var(--mac-radius-sm)',
          backgroundColor: config.bg,
          color: config.color,
          fontSize: 'var(--mac-font-size-xs)',
          fontWeight: 'var(--mac-font-weight-medium)',
          cursor: 'help',
          border: `1px solid ${withOpacity(config.color, 0.2)}`
        }}>
        <span className="eat-status-emoji">{config.emoji}</span>
        <span>{config.text}</span>
      </div>);

  }, [t]);

  // Рендер услуг с динамическим маппингом
  const renderServices = useCallback((appointmentServices: unknown, allPatientServices: Array<unknown> | null = null) => {
    if (!appointmentServices) {
      return '—';
    }

    const { mapping: serviceMapping, nameToService, codeToService } = createServiceMapping(services);

    // Поддерживаем как массив строк, так и массив объектов
    let servicesList: unknown[] = [];
    if (Array.isArray(appointmentServices)) {
      servicesList = appointmentServices.map((service: unknown) => {
        // Обрабатываем строки-числа (ID услуг)
        if (typeof service === 'string' && /^\d+$/.test(service)) {
          return serviceMapping[service] || t('misc.eat_service_label', { service });
        }
        // Если это просто число
        if (typeof service === 'number') {
          return serviceMapping[service] || serviceMapping[String(service)] || t('misc.eat_service_label', { service });
        }
        // Потом обычные строки
        if (typeof service === 'string') return service;
        // ⭐ ИСПРАВЛЕНО: Если объект имеет code - возвращаем код напрямую (не name!)
        // Это важно, чтобы K11 не превратился в K01 при поиске по name
        if (typeof service === 'object' && service !== null && (service as Record<string, unknown>).code) {
          return String((service as Record<string, unknown>).code).toUpperCase();
        }
        if (typeof service === 'object' && service !== null && (service as Record<string, unknown>).name) return String((service as Record<string, unknown>).name);
        return String(service);
      });
    } else if (typeof appointmentServices === 'string') {
      servicesList = [appointmentServices];
    } else {
      return String(appointmentServices);
    }

    if (servicesList.length === 0) {
      return '—';
    }

    // ✅ Функция проверки, является ли строка кодом (а не названием)
    const isServiceCode = (str: string) => {
      if (!str || typeof str !== 'string') return false;
      // Коды обычно короткие (до 20 символов), без пробелов, могут содержать подчеркивания, дефисы, буквы и цифры
      // Названия обычно длинные (более 20 символов), содержат пробелы и русские буквы
      if (str.length > 30) return false; // Длинные строки - скорее названия
      if (/\s/.test(str)) return false; // Содержит пробелы - скорее название
      // Паттерны кодов: K01, D02, D_PROC03, ECG-001, C01 и т.д.
      return /^[A-Z][A-Z0-9_-]*\d+$/i.test(str) || /^[A-Z]\d{2}$/.test(str);
    };

    // ✅ ИСПОЛЬЗУЕМ НОВЫЕ КОДЫ ИЗ БАЗЫ ДАННЫХ
    // audit/phase-6, BS-61: use nameToService map (O(1)) instead of nested
    // Object.values(services).find() (O(groups × group_size) per service).
    const compactCodes: string[] = servicesList.map((serviceName: unknown) => {
      // Если это уже код (K01, D02, D_PROC03, etc), возвращаем в верхнем регистре
      if (isServiceCode(String(serviceName))) {
        return String(serviceName).toUpperCase();
      }

      // Если это название, ищем услугу через O(1) map lookup
      const foundService = nameToService[String(serviceName).toLowerCase()];
      if (foundService) {
        // Используем service_code если есть, иначе генерируем из category_code
        if (foundService.service_code) {
          return String(foundService.service_code).toUpperCase();
        }
        // Если есть category_code но нет service_code, генерируем временный код
        if (foundService.category_code) {
          return `${String(foundService.category_code).toUpperCase()}${String(foundService.id).padStart(2, '0')}`;
        }
      }

      // Если ничего не найдено и это не код, возвращаем как есть (название)
      return String(serviceName);
    });

    // ✅ Преобразуем коды обратно в названия для tooltip
    // ⭐ SSOT: Используем централизованную функцию getServiceDisplayName
    // audit/phase-6, BS-61: use codeToService map (O(1)) instead of nested find().
    const serviceNamesForTooltip: string[] = compactCodes.map((code: string) => {
      // Если это код, ищем полное название через SSOT
      if (isServiceCode(code)) {
        // ⭐ SSOT: Сначала используем централизованный маппинг
        const ssotName = getServiceDisplayName(code);
        if (ssotName && ssotName !== code) {
          return ssotName;
        }

        // Fallback: O(1) lookup in codeToService map (keyed by uppercase code)
        const foundService = codeToService[code.toUpperCase()];
        if (foundService) {
          return String(foundService.name);
        }

        // Если не нашли название для кода, возвращаем код как есть
        return code;
      }

      // Если это не код (уже название), возвращаем как есть
      return code;
    });

    // Создаем tooltip с полным списком услуг пациента
    let tooltipText = '';

    if (allPatientServices && allPatientServices.length > 0) {
      // ✅ Преобразуем коды всех услуг в названия
      // audit/phase-6, BS-61: use codeToService map (O(1)) instead of two
      // nested find() loops per service.
      const allPatientServiceNames = allPatientServices.map((service: unknown) => {
        // Если это уже название (длинное, с пробелами), возвращаем как есть
        if (typeof service === 'string' && service.length > 20 && /\s/.test(service)) {
          return service;
        }

        // Если это код, ищем название через O(1) map lookup
        if (isServiceCode(service as string)) {
          const foundService = codeToService[String(service).toUpperCase()];
          if (foundService) {
            return String(foundService.name);
          }

          // Если не нашли, возвращаем код
          return String(service);
        }

        // Иначе возвращаем как есть
        return String(service);
      });

      // Показываем все услуги пациента из всех отделений
      tooltipText = `${t('misc.eat_all_services_tooltip', { count: allPatientServiceNames.length })}\n\n`;
      allPatientServiceNames.forEach((service: unknown, idx: number) => {
        tooltipText += `${idx + 1}. ${String(service)}\n`;
      });

      // Добавляем информацию о текущих услугах с полными названиями
      if (serviceNamesForTooltip.length > 0) {
        tooltipText += `\n${t('misc.eat_current_services_tooltip', { count: serviceNamesForTooltip.length })}\n`;
        serviceNamesForTooltip.forEach((serviceName) => {
          tooltipText += `• ${serviceName}\n`;
        });
      }
    } else {
      // Fallback: показываем только текущие услуги с полными названиями
      tooltipText = serviceNamesForTooltip.length > 1 ?
      `${t('misc.eat_services_tooltip')}\n${serviceNamesForTooltip.map((serviceName: string, idx: number) => `${idx + 1}. ${serviceName}`).join('\n')}` :
      serviceNamesForTooltip[0] || '';
    }

    return (
      <div
        className="eat-service-code-wrap"
        title={tooltipText}>

        {compactCodes.map((code: string, idx: number) =>
        <span
          key={idx}
          style={{
            padding: '2px 6px',
            borderRadius: 'var(--mac-radius-sm)',
            fontSize: 'var(--mac-font-size-xs)',
            fontWeight: 'var(--mac-font-weight-bold)',
            backgroundColor: withOpacity('var(--mac-accent-blue)', 0.12),
            color: 'var(--mac-accent-blue)',
            border: `1px solid ${withOpacity('var(--mac-accent-blue)', 0.25)}`
          }}>

            {code}
          </span>
        )}
      </div>);

  }, [services, t]);

  // Рендер типа обращения
  const renderVisitType = useCallback((visitType: string) => {
    const typeColors = {
      paid: 'var(--mac-accent-blue)',
      repeat: 'var(--mac-success)',
      free: 'var(--mac-warning)',
      allfree: '#ff6b35',
      mixed: 'var(--mac-text-secondary)'
    };

    const typeText = t(`misc.eat_${visitType}`, { defaultValue: visitType });
    const color = typeColors[visitType as keyof typeof typeColors] || 'var(--mac-text-secondary)';

    // ✅ ИСПРАВЛЕНО: Для allfree используем rgba напрямую, так как withOpacity работает только с CSS переменными
    const isAllFree = visitType === 'allfree';
    const isMixed = visitType === 'mixed';
    const backgroundColor = isAllFree ?
    'rgba(255, 107, 53, 0.08)' :
    isMixed ?
    'rgba(142, 142, 147, 0.10)' :
    withOpacity(color, 0.08);
    const borderColor = isAllFree ?
    'rgba(255, 107, 53, 0.2)' :
    isMixed ?
    'rgba(142, 142, 147, 0.25)' :
    withOpacity(color, 0.2);

    return (
      <span style={{
        padding: '3px 6px',
        borderRadius: 'var(--mac-radius-md)',
        fontSize: 'var(--mac-font-size-xs)',
        fontWeight: 'var(--mac-font-weight-semibold)',
        backgroundColor: backgroundColor,
        color: color,
        border: `1px solid ${borderColor}`
      }}>
        {typeText}
      </span>);

  }, [t]);

  // Рендер вида оплаты (i18next migration)
  const renderPaymentType = useCallback((paymentType: string, paymentStatus: string) => {
    const paymentIcons = {
      cash: '💵',
      card: '💳',
      online: '🌐',
      free: '🆓',
      approval_pending: '📝',
      pending_payment: '⌛',
      [PAYMENT_RECONCILIATION_REQUIRED]: '⚠️',
      unknown_payment: '💰',
      mixed_payment: '🔀'
    };

    const paymentColors = {
      cash: 'var(--mac-success)',
      card: 'var(--mac-accent-blue)',
      online: 'var(--mac-accent-blue)',
      free: 'var(--mac-warning)',
      approval_pending: 'var(--mac-warning)',
      pending_payment: 'var(--mac-warning)',
      [PAYMENT_RECONCILIATION_REQUIRED]: 'var(--mac-warning)',
      unknown_payment: 'var(--mac-text-secondary)',
      mixed_payment: 'var(--mac-text-secondary)'
    };

    const statusColors = {
      paid: 'var(--mac-success)',
      pending: 'var(--mac-warning)',
      failed: 'var(--mac-error)'
    };

    const paymentLabels = {
      free: t('misc.eat_payment_free'),
      approval_pending: t('misc.eat_approval_pending'),
      pending_payment: t('misc.eat_pending_payment'),
      [PAYMENT_RECONCILIATION_REQUIRED]: t('misc.eat_payment_reconciliation_required'),
      unknown_payment: t('misc.eat_unknown_payment'),
      mixed_payment: t('misc.eat_mixed_payment')
    };
    const typeText = paymentLabels[paymentType as keyof typeof paymentLabels] || t(`misc.eat_${paymentType}`, { defaultValue: paymentType });
    const icon = paymentIcons[paymentType as keyof typeof paymentIcons] || '💰';
    const color = paymentColors[paymentType as keyof typeof paymentColors] || 'var(--mac-text-secondary)';void (
    statusColors[paymentStatus as keyof typeof statusColors] || 'var(--mac-text-secondary)');

    // ✅ Упрощённый вид: вид оплаты + иконка статуса
    return (
      <div className="eat-payment-type-wrap">
        <span style={{
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--mac-spacing-1)',
          padding: '3px 8px',
          borderRadius: 'var(--mac-radius-sm)',
          fontSize: 'var(--mac-font-size-xs)',
          fontWeight: 'var(--mac-font-weight-medium)',
          backgroundColor: withOpacity(color, 0.08),
          color: color,
          border: `1px solid ${withOpacity(color, 0.2)}`
        }}>
          <span>{icon}</span>
          <span>{typeText}</span>
        </span>
        {paymentStatus &&
        <span className="eat-payment-status-icon">
            {paymentStatus === 'paid' ? '✅' :
          paymentStatus === 'pending' ? '⏳' :
          paymentStatus === 'failed' ? '❌' : ''}
          </span>
        }
      </div>);

  }, [t]);

  // Функция для отображения номеров очередей
  const renderQueueNumbers = useCallback((row: Appointment) => {
    // Получаем текущую дату
    const today = getLocalDateString();
    const isTicket = (value: unknown) => normalizeIssuedQueueTicket(value) !== null;
    const visibleQueueNumbers = Array.isArray(row.queue_numbers)
      ? row.queue_numbers.filter((ticket) => !preferCanonicalQueueNumber || isTicket(ticket.number))
      : [];
    // Если запись на текущий день - показываем номер в очереди
    if (preferCanonicalQueueNumber || row.date === today || row.appointment_date === today) {
      // ✅ ИСПРАВЛЕНО: Используем queue_number (уже выбран для текущей вкладки в RegistrarPanel)
      // вместо отображения всех номеров из queue_numbers, что вызывало дублирование
      if (row.queue_number !== undefined && row.queue_number !== null && (!preferCanonicalQueueNumber || isTicket(row.queue_number))) {
        // ✅ ИСПРАВЛЕНО: Используем статус из queue_number_status (соответствует текущей вкладке)
        // или ищем соответствующий queue_number в queue_numbers для получения его статуса
        let queueStatus: string | undefined = row.queue_number_status;
        if (!queueStatus && Array.isArray(row.queue_numbers)) {
          if (preferCanonicalQueueNumber) {
            // Ticket numbers repeat across doctors/resources. Never borrow a
            // different queue's status just because the number is equal.
            const sameNumber = row.queue_numbers.filter((q: QueueNumberInfo) =>
              String(q.number) === String(row.queue_number));
            // REG-FE-057 (audit ledger 3803): идентичность очереди — сначала
            // канонический daily_queue_id (сильнейший факт владельца), затем
            // queue_tag; номер талона локален для очереди и не является
            // глобальным идентификатором.
            const selectedDailyQueueId = (row as { daily_queue_id?: unknown }).daily_queue_id;
            const selectedTag = typeof row.queue_tag === 'string' ? row.queue_tag.trim() : '';
            const sameQueue = typeof selectedDailyQueueId === 'number' && selectedDailyQueueId > 0
              ? sameNumber.filter((q: QueueNumberInfo & { daily_queue_id?: unknown }) =>
                  q.daily_queue_id === selectedDailyQueueId)
              : selectedTag
                ? sameNumber.filter((q: QueueNumberInfo) => q.queue_tag === selectedTag)
                : sameNumber;
            const distinctStatuses = [...new Set(sameQueue.map((q: QueueNumberInfo) => q.status).filter(Boolean))];
            queueStatus = distinctStatuses.length === 1 ? distinctStatuses[0] : undefined;
          } else {
            // Preserve the historic shared-table behavior outside the registrar.
            const matchingQueue = row.queue_numbers.find((q: QueueNumberInfo) => q.number === row.queue_number);
            if (matchingQueue) {
              queueStatus = matchingQueue.status as string | undefined;
            } else if (row.queue_numbers.length > 0) {
              queueStatus = row.queue_numbers[0].status as string | undefined;
            }
          }
        }
        const queueStatusKey = queueStatus || 'unknown';
        const statusConfig = {
          waiting: {
            bg: 'var(--mac-warning, #ff9500)',
            icon: '⏳',
            text: t('misc.eat_q_status_waiting'),
            pulse: true
          },
          called: {
            bg: 'var(--mac-accent-blue, #007aff)',
            icon: '📢',
            text: t('misc.eat_status_called'),
            pulse: true
          },
          served: {
            bg: 'var(--mac-success, #34c759)',
            icon: '✅',
            text: t('misc.eat_status_served'),
            pulse: false
          },
          no_show: {
            bg: 'var(--mac-error, #ff3b30)',
            icon: '❌',
            text: t('misc.eat_status_no_show'),
            pulse: false
          },
          unknown: {
            bg: 'var(--mac-text-secondary, #8e8e93)',
            icon: '?',
            text: t('misc.eat_q_status_unknown'),
            pulse: false
          }
        };

        const config = statusConfig[queueStatusKey as keyof typeof statusConfig] || statusConfig.unknown;

        return (
          <>
          <span
            style={{
              padding: 'var(--mac-spacing-1) var(--mac-spacing-2)',
              backgroundColor: config.bg,
              color: 'var(--mac-text-primary)',
              borderRadius: 'var(--mac-radius-sm)',
              fontSize: 'var(--mac-font-size-base)',
              fontWeight: 'var(--mac-font-weight-bold)',
              minWidth: '32px',
              textAlign: 'center',
              display: 'inline-block',
              boxShadow: 'var(--mac-shadow-sm, 0 2px 4px rgba(0,0,0,0.1))'
            }}
            data-queue-status={queueStatusKey}
            title={`№${String(row.queue_number ?? '')}`}>

            {String(row.queue_number ?? '')}
          </span>

          {/* UX Audit Registrar #8: показываем дополнительные queue numbers
              если у пациента несколько талонов (multi-service запись).
              Раньше показывался только первый номер — остальные игнорировались. */}
          {visibleQueueNumbers.length > 1 && (
            <span
              style={{
                marginLeft: 'var(--mac-spacing-1)',
                padding: '2px 6px',
                backgroundColor: 'color-mix(in srgb, var(--mac-accent-blue, #007aff), transparent 85%)',
                color: 'var(--mac-accent-blue, rgb(0 122 255))',
                borderRadius: 'var(--mac-radius-sm)',
                fontSize: 'var(--mac-font-size-xs)',
                fontWeight: 'var(--mac-font-weight-semibold)',
              }}
              title={visibleQueueNumbers.map((q: QueueNumberInfo) => t('misc.eat_queue_label', { queueName: q.queue_name || t('misc.eat_queue_default'), number: q.number })).join('\n')}
            >
              +{visibleQueueNumbers.length - 1}
            </span>
          )}
          </>
      );
      }

      // Fallback: Если есть номера очередей, но нет queue_number - показываем первый
      if (visibleQueueNumbers.length > 0) {
        const firstQueue = visibleQueueNumbers[0];
        const queueStatusKey = firstQueue.status || 'unknown';
        const statusConfig = {
          waiting: {
            bg: 'var(--mac-warning, #ff9500)',
            icon: '⏳',
            text: t('misc.eat_q_status_waiting'),
            pulse: true
          },
          called: {
            bg: 'var(--mac-accent-blue, #007aff)',
            icon: '📢',
            text: t('misc.eat_status_called'),
            pulse: true
          },
          served: {
            bg: 'var(--mac-success, #34c759)',
            icon: '✅',
            text: t('misc.eat_status_served'),
            pulse: false
          },
          no_show: {
            bg: 'var(--mac-error, #ff3b30)',
            icon: '❌',
            text: t('misc.eat_status_no_show'),
            pulse: false
          },
          unknown: {
            bg: 'var(--mac-text-secondary, #8e8e93)',
            icon: '?',
            text: t('misc.eat_q_status_unknown'),
            pulse: false
          }
        };

        const config = statusConfig[queueStatusKey as keyof typeof statusConfig] || statusConfig.unknown;

        return (
          <>
          <span
            style={{
              padding: 'var(--mac-spacing-1) var(--mac-spacing-2)',
              backgroundColor: config.bg,
              color: 'var(--mac-text-primary)',
              borderRadius: 'var(--mac-radius-sm)',
              fontSize: 'var(--mac-font-size-base)',
              fontWeight: 'var(--mac-font-weight-bold)',
              minWidth: '32px',
              textAlign: 'center',
              display: 'inline-block',
              boxShadow: 'var(--mac-shadow-sm, 0 2px 4px rgba(0,0,0,0.1))'
            }}
            title={t('misc.eat_queue_label', { queueName: firstQueue.queue_name || t('misc.eat_queue_default'), number: firstQueue.number })}>

            {firstQueue.number}
          </span>

          {/* UX Audit Registrar #8: multi-badge  fallback . */}
          {visibleQueueNumbers.length > 1 && (
            <span
              style={{
                marginLeft: 'var(--mac-spacing-1)',
                padding: '2px 6px',
                backgroundColor: 'color-mix(in srgb, var(--mac-accent-blue, #007aff), transparent 85%)',
                color: 'var(--mac-accent-blue, rgb(0 122 255))',
                borderRadius: 'var(--mac-radius-sm)',
                fontSize: 'var(--mac-font-size-xs)',
                fontWeight: 'var(--mac-font-weight-semibold)',
              }}
              title={visibleQueueNumbers.map((q: QueueNumberInfo) => t('misc.eat_queue_label', { queueName: q.queue_name || t('misc.eat_queue_default'), number: q.number })).join('\n')}
            >
              +{visibleQueueNumbers.length - 1}
            </span>
          )}
          </>
      );
      }

      // On the registrar worklist only, an absent ticket is truly absent.
      if (preferCanonicalQueueNumber) return <span>{t('registrarPanel.rp_queue_no_ticket')}</span>;

      // Если нет номеров очередей, но запись на сегодня - показываем порядковый номер
      // Для этого нужно найти позицию записи среди всех записей на сегодня
      const todayAppointments = data.filter((item) =>
      item.date === today || item.appointment_date === today
      );
      const todayIndex = todayAppointments.findIndex((item: AppointmentRow) => item.id === row.id) + 1;

      return (
        <span style={{
          padding: 'var(--mac-spacing-1) var(--mac-spacing-2)',
          backgroundColor: 'var(--mac-accent-blue)',
          color: 'var(--mac-text-primary)',
          borderRadius: 'var(--mac-radius-sm)',
          fontSize: 'var(--mac-font-size-base)',
          fontWeight: 'var(--mac-font-weight-bold)',
          minWidth: '32px',
          textAlign: 'center',
          display: 'inline-block',
          boxShadow: 'var(--mac-shadow-sm, 0 2px 4px rgba(0,0,0,0.1))'
        }}>
          {todayIndex}
        </span>);

    }

    // Для записей не на сегодня показываем дефолтный номер
    const fallbackIndex = data.findIndex((item) => item.id === row.id) + 1;
    return (
      <span style={{
        color: 'var(--mac-text-secondary)',
        fontSize: 'var(--mac-font-size-xs)',
        padding: '2px 6px',
        backgroundColor: withOpacity('var(--mac-text-secondary)', 0.06),
        borderRadius: 'var(--mac-radius-sm)'
      }}>
        #{fallbackIndex}
      </span>);

  }, [data, t, preferCanonicalQueueNumber]);

  return {
    renderStatus,
    renderServices,
    renderVisitType,
    renderPaymentType,
    renderQueueNumbers,
  };
};

export interface AppointmentsTableColumnsDeps {
  t: AppointmentsTranslationFn;
  isDoctorView: boolean;
  canEditRegistration?: boolean;
  compactRegistrarWorklist?: boolean;
  registrarWorklist?: boolean;
  viewOnly?: boolean;
  showCheckboxes: boolean;
  selectedRows: Set<unknown>;
  paginatedData: AppointmentRow[];
  handleRowSelect: (id: string | number, checked: boolean) => void;
  handleSelectAll: (checked: boolean) => void;
  onActionClick?: (action: string, row: AppointmentRow, event?: unknown) => void;
  renderStatus: (status: string) => React.ReactNode;
  renderServices: (appointmentServices: unknown, allPatientServices?: Array<unknown> | null) => React.ReactNode;
  renderVisitType: (visitType: string) => React.ReactNode;
  renderPaymentType: (paymentType: string, paymentStatus: string) => React.ReactNode;
  renderQueueNumbers: (row: Appointment) => React.ReactNode;
  formatPhoneNumber: (phone: string) => string;
  getDisplayAmount: (row: Appointment) => number;
}

export const buildAppointmentsTableColumns = ({
  t,
  isDoctorView,
  canEditRegistration = false,
  registrarWorklist = false,
  compactRegistrarWorklist = false,
  viewOnly = false,
  showCheckboxes,
  selectedRows,
  paginatedData,
  handleRowSelect,
  handleSelectAll,
  onActionClick,
  renderStatus,
  renderServices,
  renderVisitType,
  renderPaymentType,
  renderQueueNumbers,
  formatPhoneNumber,
  getDisplayAmount,
}: AppointmentsTableColumnsDeps): DataTableColumn<AppointmentRow>[] => {
  // PR-UI-09c-4: canonical DataTable column config — internal refactor of the
  // bespoke native <table> onto ui/DataTable (Rule 1: ONE design system).
  // Public props / behavior contract unchanged for all 6 consumers.
  // Layout note: canonical DataTable (09a foundation) does not yet apply
  // per-column width/align to its generated th/td — the legacy 13-column
  // registrar layout is approximated via minWidth wrappers in column titles
  // and content wrappers in renderers. The visual delta is intentional and
  // re-baselined per Rule 13 step A-D (visual-regression.spec.ts 09d/09c-4 note).
  const columns: DataTableColumn<AppointmentRow>[] = [];

  if (showCheckboxes) {
    columns.push({
      key: 'select',
      sortable: false,
      title: (
        <Checkbox
          aria-label={t('misc.eat_select_all')}
          checked={selectedRows.size === paginatedData.length && paginatedData.length > 0}
          onChange={(checked: boolean) => handleSelectAll(checked)} />
      ),
      render: (_value: unknown, row: AppointmentRow) => (
        // Codex P2 fix (09c-4): stop keydown bubbling so Space/Enter on the
        // checkbox toggles selection WITHOUT also activating the row's new
        // keyboard handler (legacy rows had no row keyboard handler; click
        // bubbling is intentionally preserved to match legacy behavior).
        <span
          role="presentation"
          onKeyDown={(e: React.KeyboardEvent<HTMLElement>) => {
            e.stopPropagation();
          }}>
          <Checkbox
            aria-label={`${t('misc.eat_select_all')}: ${row.patient_fio || row.patient_name || row.id}`}
            checked={selectedRows.has(row.id)}
            onChange={(checked: boolean) => {
              handleRowSelect(row.id ?? '', checked);
            }} />
        </span>
      )
    });
  }

  // № — sortable; first content cell carries the session-color and
  // selected-row markers driving the CSS :has() row styling (canonical
  // DataTable has no row-level className/style prop — same CSS-only
  // technique as QueueTable 09c-2, PR-2860).
  columns.push({
    key: 'queue_number',
    sortable: true,
    title: <div className="eat-th-content" style={{ minWidth: '60px' }}>{t('misc.eat_number')}</div>,
    render: (_value: unknown, row: AppointmentRow) => {
      const sessionIdx = getSessionColorIndex(row.session_id ?? '');
      return (
        <span
          className="eat-cell eat-cell--center eat-cell--secondary"
          title={row.session_id ? t('misc.eat_session_label', { sessionId: row.session_id }) : undefined}>
          {sessionIdx >= 0 && <span className={`eat-session-marker eat-session-${sessionIdx}`} aria-hidden="true" />}
          {selectedRows.has(row.id) && <span className="eat-row-selected-marker" aria-hidden="true" />}
          {renderQueueNumbers(row as unknown as Appointment)}
        </span>
      );
    }
  });

  // Пациент
  columns.push({
    key: 'patient_fio',
    sortable: true,
    title: <div className="eat-th-content" style={{ minWidth: compactRegistrarWorklist ? 0 : isDoctorView ? '15%' : '200px' }}>{t('misc.eat_patient')}</div>,
    render: (_value: unknown, row: AppointmentRow) => (
      <div
        className="eat-cell eat-cell--patient eat-cell--nowrap"
        style={{ minWidth: compactRegistrarWorklist ? 0 : isDoctorView ? '15%' : '200px' }}
        title={isDoctorView ? `${row.patient_fio || '—'}\n📞 ${formatPhoneNumber(row.patient_phone ?? '')}\n🏠 ${row.address || '—'}` : undefined}>
        <div>
          <div className="eat-td-flex">
            <span>{row.patient_fio || '—'}</span>
            {/* SSOT: source='online' → QR badge */}
            {row.source === 'online' &&
              <span
                style={{
                  fontSize: 'var(--mac-font-size-xs)',
                  padding: '2px 6px',
                  borderRadius: 'var(--mac-radius-sm)',
                  background: 'linear-gradient(135deg, var(--mac-accent-purple) 0%, var(--mac-accent-purple) 100%)',
                  color: 'white',
                  fontWeight: 'var(--mac-font-weight-semibold)',
                  whiteSpace: 'nowrap'
                }}
                title={t('misc.eat_qr_priority_title')}>
                QR
              </span>
            }
            {row.source === 'desk' &&
              <span
                style={{
                  fontSize: 'var(--mac-font-size-xs)',
                  padding: '2px 6px',
                  borderRadius: 'var(--mac-radius-sm)',
                  background: 'var(--mac-separator)',
                  color: 'var(--mac-text-secondary)',
                  fontWeight: 'var(--mac-font-weight-semibold)',
                  whiteSpace: 'nowrap'
                }}>
                {t('terms.registrar')}
              </span>
            }
          </div>
          {!compactRegistrarWorklist && typeof row.patient_birth_year === 'number' && row.patient_birth_year > 0 &&
            <div className="eat-patient-age">
              {t('misc.eat_years_old', { count: new Date().getFullYear() - row.patient_birth_year })}
            </div>
          }
          {compactRegistrarWorklist && <small className="eat-identity">
            {[row.patient_birth_year, row.patient_phone && '••• ' + String(row.patient_phone).replace(/\D/g, '').slice(-3)]
              .filter(Boolean).join(' · ')}
          </small>}
          {compactRegistrarWorklist && (() => {
            const groupedRecords = Array.isArray(row.grouped_records)
              ? row.grouped_records as Array<Record<string, unknown>>
              : [];
            const detailRecords = groupedRecords.length > 0
              ? groupedRecords
              : [row as Record<string, unknown>];
            const hasPatientDetails = Boolean(row.patient_phone || row.address || row.patient_birth_year);
            const hasRecordDetails = detailRecords.some((record) =>
              (Array.isArray(record.services) && record.services.length > 0)
              || Boolean(record.service_name)
              || (Array.isArray(record.service_codes) && record.service_codes.length > 0)
              || Boolean(record.record_date || record.date || record.appointment_date || record.appointment_time || record.time)
              || groupedRecords.length > 1,
            );
            if (!hasRecordDetails && !hasPatientDetails) return null;
            return (
              <details
                className="eat-worklist-disclosure"
                onClick={(event: React.MouseEvent<HTMLElement>) => event.stopPropagation()}
                onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => event.stopPropagation()}>
                <summary>
                  {t('misc.eat_more')}{groupedRecords.length > 1 ? ` · ${groupedRecords.length}` : ''}
                </summary>
                <div className="eat-worklist-disclosure-body">
                  {Array.isArray(row.queue_numbers) && row.queue_numbers.map((ticket, index) => {
                    const stamp = getRegistrarTimestampDisplay(ticket as RegistrarTimestampRecord);
                    return stamp.primaryTime ? <div key={index}>{stamp.primaryLabel} {stamp.primaryTime}</div> : null;
                  })}
                  {hasPatientDetails && (
                    <div className="eat-worklist-patient-details">
                      {row.patient_phone && <span>{t('misc.eat_phone')}: {formatPhoneNumber(String(row.patient_phone))}</span>}
                      {row.patient_birth_year && <span>{t('misc.eat_birth_year')}: {row.patient_birth_year}</span>}
                      {Boolean(row.address) && <span>{t('misc.eat_address')}: {String(row.address)}</span>}
                    </div>
                  )}
                  {hasRecordDetails && (
                    <div className="eat-worklist-record-list">
                      {detailRecords.map((record, index) => {
                        const queueName = String(record.queue_name || record.queue_tag || '');
                        const doctorName = String(record.doctor_name || '');
                        const cabinet = record.queue_cabinet == null ? '' : String(record.queue_cabinet);
                        const queueNumberValue = record.queue_number ?? record.number;
                        const queueLabel = queueNumberValue == null
                          ? queueName
                          : `${queueName ? `${queueName}: ` : ''}№${String(queueNumberValue)}`;
                        const recordDate = record.record_date ?? record.date ?? record.appointment_date;
                        const recordDateText = recordDate == null ? '' : String(recordDate);
                        const appointmentTime = record.appointment_time ?? record.time;
                        const appointmentTimeText = appointmentTime == null ? '' : String(appointmentTime);
                        const status = typeof record.status === 'string' ? record.status : '';
                        const paymentStatus = typeof record.payment_status === 'string' ? record.payment_status : '';
                        const paymentType = typeof record.payment_type === 'string'
                          ? record.payment_type
                          : 'pending_payment';
                        const amount = Number(record.cost || 0);
                        return (
                          <div className="eat-worklist-record" key={`${String(record.visit_id ?? index)}:${index}`}>
                            {queueLabel && <strong>{queueLabel}</strong>}
                            {(doctorName || cabinet) && (
                              <span>
                                {doctorName}
                                {doctorName && cabinet ? ' · ' : ''}
                                {cabinet ? t('misc.aw_doctor_cabinet', { cabinet }) : ''}
                              </span>
                            )}
                            {(() => {
                              const recordServices = Array.isArray(record.services) && record.services.length > 0
                                ? record.services
                                : Array.isArray(record.service_codes) && record.service_codes.length > 0
                                  ? record.service_codes
                                  : record.service_name ? [record.service_name] : [];
                              return recordServices.length > 0 ? <span>{renderServices(recordServices)}</span> : null;
                            })()}
                            {(recordDateText || appointmentTimeText) && (
                              <span>{recordDateText}{recordDateText && appointmentTimeText ? ' · ' : ''}{appointmentTimeText}</span>
                            )}
                            {record.remaining_amount != null && <span>
                              {t('registrarPanel.balanceDetails', {
                                total: Number(record.total_amount).toLocaleString(), paid: Number(record.paid_amount).toLocaleString(),
                                remaining: Number(record.remaining_amount).toLocaleString(), currency: record.currency,
                              })}
                            </span>}
                            <span className="eat-worklist-record-status">
                              {status ? renderStatus(status) : null}
                              {paymentStatus ? <span>{renderPaymentType(paymentType, paymentStatus)}</span> : null}
                              {amount > 0 && <span>{formatWorklistAmount(amount, record.currency, t)}</span>}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </details>
            );
          })()}
        </div>
      </div>
    )
  });

  // Телефон (только registrar view)
  if (!isDoctorView) {
    columns.push({
      key: 'patient_phone',
      sortable: false,
      title: <div className="eat-th-content" style={{ minWidth: '170px' }}>{t('misc.eat_phone')}</div>,
      render: (_value: unknown, row: AppointmentRow) => (
        <div className="eat-cell eat-cell--primary eat-cell--nowrap" style={{ minWidth: '170px' }}>
          <div className="eat-phone-cell">
            <Phone size={18} className="eat-phone-icon" />
            {formatPhoneNumber(row.patient_phone ?? '')}
          </div>
        </div>
      )
    });
  }

  // Год рождения
  columns.push({
    key: 'patient_birth_year',
    sortable: true,
    title: <div className="eat-th-content eat-cell--center" style={{ minWidth: '60px' }}>{t('misc.eat_birth_year')}</div>,
    render: (_value: unknown, row: AppointmentRow) => (
      <span className="eat-cell eat-cell--center eat-cell--primary">
        {String(row.patient_birth_year ?? '—')}
      </span>
    )
  });

  // Адрес доступен регистратору в прокручиваемой таблице и на узком экране.
  if (!isDoctorView) {
    columns.push({
      key: 'patient_address',
      sortable: false,
      title: <div className="eat-th-content" style={{ minWidth: '140px' }}>{t('misc.eat_address')}</div>,
      render: (_value: unknown, row: AppointmentRow) => (
        <div
          className="eat-cell eat-cell--primary"
          style={{ minWidth: '140px', whiteSpace: 'normal', lineHeight: '1.4' }}
          title={String(row.address ?? '')}>
          {row.address ?
            <div className="eat-phone-cell">
              <Home size={18} style={{
                color: 'var(--mac-accent-blue)',
                fontWeight: 'var(--mac-font-weight-bold)',
                filter: 'drop-shadow(0 1px 2px rgba(0,0,0,0.1))',
                flexShrink: 0
              }} />
              <span className="eat-address-text">
                {String(row.address ?? '')}
              </span>
            </div> :
            '—'}
        </div>
      )
    });
  }

  // Тип визита
  columns.push({
    key: 'visit_type',
    sortable: false,
    title: <div className="eat-th-content eat-cell--center" style={{ minWidth: isDoctorView ? '70px' : '80px' }}>{t('misc.eat_visit_type')}</div>,
    render: (_value: unknown, row: AppointmentRow) => (
      <span className="eat-cell eat-cell--center" style={{ minWidth: isDoctorView ? '70px' : '80px' }}>
        {renderVisitType((() => {
          // Проверяем и discount_mode, и approval_status для all_free
          const discountMode = row.discount_mode;
          if (discountMode === 'mixed') return 'mixed';
          const isAllFreeApproved = discountMode === 'all_free' && row.approval_status === 'approved';
          if (discountMode === 'benefit') return 'free';
          if (discountMode === 'repeat') return 'repeat';
          if (isAllFreeApproved || discountMode === 'all_free') return 'allfree';
          return 'paid';
        })())}
      </span>
    )
  });

  // Услуги
  columns.push({
    key: 'services',
    sortable: false,
    title: <div className="eat-th-content" style={{ minWidth: isDoctorView ? '12%' : '180px' }}>{t('misc.eat_services')}</div>,
    render: (_value: unknown, row: AppointmentRow) => (
      <div className="eat-cell" style={{ minWidth: isDoctorView ? '12%' : '180px' }}>
        {/* Fallback-цепочка: services → service_name → queue_numbers[0].service_name → specialty */}
        {renderServices(
          (() => {
            if (row.services && (Array.isArray(row.services) ? row.services.length > 0 : true)) {
              return row.services;
            }
            if (row.service_name) {
              return [row.service_name];
            }
            if (row.queue_numbers && row.queue_numbers.length > 0 && row.queue_numbers[0].service_name) {
              return [row.queue_numbers[0].service_name];
            }
            const directionCodes = (row.queue_numbers ?? []).flatMap((ticket) => (
              'online_direction_code' in ticket && typeof ticket.online_direction_code === 'string'
                && ticket.online_direction_code.trim()
                ? [ticket.online_direction_code]
                : []
            ));
            if (directionCodes.length > 0) {
              return [...new Set(directionCodes)];
            }
            if (row.queue_numbers && row.queue_numbers.length > 0 && row.queue_numbers[0].specialty) {
              return [row.queue_numbers[0].specialty];
            }
            return row.services;
          })(),
          (Array.isArray(row.all_patient_services) ? row.all_patient_services : null)
        )}
      </div>
    )
  });

  // Тип оплаты (+ lab report badge — в 09c-4 свёрнута в эту ячейку:
  // условный построчный <td> в legacy-разметке смещал колонки)
  columns.push({
    key: 'payment_type',
    sortable: false,
    title: <div className="eat-th-content eat-cell--center" style={{ minWidth: isDoctorView ? '8%' : '100px' }}>{t('misc.eat_payment_type')}</div>,
    render: (_value: unknown, row: AppointmentRow) => (
      <div className="eat-cell eat-cell--center" style={{ minWidth: isDoctorView ? '8%' : '100px' }}>
        {renderPaymentType(
          String((() => {
            const paymentStatus = String(row.payment_status || '').toLowerCase();
            if (paymentStatus === PAYMENT_RECONCILIATION_REQUIRED) {
              return PAYMENT_RECONCILIATION_REQUIRED;
            }
            if (row.payment_type === 'mixed_payment') {
              return 'mixed_payment';
            }
            if (row.payment_type === 'approval_pending') {
              return 'approval_pending';
            }
            if (row.payment_type === 'free') {
              return 'free';
            }
            const discountMode = row.discount_mode;
            const amount = getDisplayAmount(row as unknown as Appointment);
            const isApprovedAllFree = discountMode === 'all_free' && row.approval_status === 'approved';
            const isPendingAllFree = isAllFreeApprovalPending(discountMode, row.approval_status);
            const isZeroCostDiscount = ['repeat', 'benefit'].includes(String(discountMode)) && amount <= 0 && paymentStatus !== 'paid';

            if (isPendingAllFree) {
              return 'approval_pending';
            }
            if (isApprovedAllFree || isZeroCostDiscount) {
              return 'free';
            }
            return row.payment_type || (paymentStatus === 'paid' ? 'unknown_payment' : 'pending_payment');
          })()),
          String(row.payment_status ?? '')
        )}
        {Boolean(row.latest_lab_report) && (() => {
          const labReport = row.latest_lab_report as { status?: string; flagged_findings_count?: number; template_name?: string; [k: string]: unknown } | undefined;
          const labStatus = labReport?.status || '';
          const isReady = labStatus === 'FINALIZED' || labStatus === 'PRINTED';
          const flagCount = labReport?.flagged_findings_count || 0;
          return (
            <span
              title={`${labReport?.template_name || t('misc.eat_lab_report_default')} — ${isReady ? t('misc.eat_lab_ready') : t('misc.eat_lab_in_progress')}${flagCount > 0 ? t('misc.eat_lab_flagged', { count: flagCount }) : ''}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                marginTop: '2px',
                padding: '2px 8px',
                borderRadius: '10px',
                fontSize: '11px',
                fontWeight: 600,
                background: isReady ? 'rgba(52, 199, 89, 0.12)' : 'rgba(255, 149, 0, 0.12)',
                color: isReady ? 'var(--mac-success)' : 'var(--mac-warning)',
              }}>
              {isReady ? t('misc.eat_lab_ready_badge') : t('misc.eat_lab_in_progress_badge')}
              {flagCount > 0 && ` ⚠${flagCount}`}
            </span>
          );
        })()}
      </div>
    )
  });

  // Дата / время
  columns.push({
    key: 'appointment_date',
    sortable: true,
    title: <div className="eat-th-content eat-cell--center" style={{ minWidth: isDoctorView ? '9%' : '100px' }}>{t('misc.eat_date')}</div>,
    render: (_value: unknown, row: AppointmentRow) => (
      <div className="eat-cell eat-cell--center" style={{ minWidth: isDoctorView ? '9%' : '100px' }}>
        {/* SSOT: aggregated registrar rows keep every backend queue timestamp visible. */}
        {(() => {
          const queueTimestampDisplays = Array.isArray(row.queue_numbers) && row.queue_numbers.length > 1
            ? row.queue_numbers.map((queueNumber, index) => {
                const queueTimestamp = queueNumber as QueueNumberInfo & RegistrarTimestampRecord;
                return {
                  key: `${queueNumber.queue_tag || queueNumber.queue_name || queueNumber.number || 'queue'}-${index}`,
                  label: t('misc.eat_queue_label', {
                    queueName: queueNumber.queue_name || queueNumber.queue_tag || t('misc.eat_queue_default'),
                    number: queueNumber.number ?? '—',
                  }),
                  display: getRegistrarTimestampDisplay(queueTimestamp),
                };
              })
            : [];

          if (queueTimestampDisplays.length > 1) {
            return (
              <div>
                {queueTimestampDisplays.map(({ key, label, display }) => (
                  <div key={key} title={t('misc.eat_timezone_label', { timeZone: display.timeZone })}>
                    <div className="eat-time-label">{label}</div>
                    <div className="eat-th-content">
                      <Calendar size={12} className="eat-calendar-icon" />
                      {display.primaryDate || '—'}
                    </div>
                    <div className="eat-time-row">
                      <Clock size={10} />
                      {display.primaryTime || '—'}
                    </div>
                    {display.showChanged &&
                      <div className="eat-time-changed">
                        {display.changedLabel}: {display.changedDate} {display.changedTime}
                      </div>
                    }
                  </div>
                ))}
              </div>
            );
          }

          // Non-aggregated registrar and doctor rows render their backend-owned fact directly.
          const timeDisplay = getRegistrarTimestampDisplay(row as unknown as RegistrarTimestampRecord);

          if (timeDisplay.primaryDate || timeDisplay.primaryTime) {
            return (
              <div title={t('misc.eat_timezone_label', { timeZone: timeDisplay.timeZone })}>
                <div className="eat-time-label">
                  {timeDisplay.primaryLabel}
                </div>
                <div className="eat-th-content">
                  <Calendar size={12} className="eat-calendar-icon" />
                  {timeDisplay.primaryDate}
                </div>
                <div className="eat-time-row">
                  <Clock size={10} />
                  {timeDisplay.primaryTime}
                </div>
                {timeDisplay.showChanged &&
                  <div className="eat-time-changed">
                    {timeDisplay.changedLabel}: {timeDisplay.changedDate} {timeDisplay.changedTime}
                  </div>
                }
              </div>);
          }

          // Fallback: use appointment_date/time for legacy records without queue_time
          if (row.appointment_date || row.appointment_time) {
            return (
              <div>
                <div className="eat-th-content">
                  <Calendar size={12} className="eat-calendar-icon" />
                  {row.appointment_date || '—'}
                </div>
                {row.appointment_time &&
                  <div className="eat-time-row">
                    <Clock size={10} />
                    {String(row.appointment_time ?? '')}
                  </div>
                }
              </div>);
          }

          return '-';
        })()}
      </div>
    )
  });

  // Статус визита; in the compact registrar worklist payment has its own column.
  columns.push({
    key: 'status',
    sortable: true,
    title: <div className="eat-th-content eat-cell--center" style={{ minWidth: isDoctorView ? '7%' : '80px' }}>{t('misc.eat_status')}</div>,
    render: (_value: unknown, row: AppointmentRow) => (
      <div className="eat-cell eat-cell--center eat-cell--nowrap" style={{ minWidth: isDoctorView ? '7%' : '80px' }}>
        {/* UX Audit R-4.4: visit status (основной) + payment badge (если есть). */}
        {renderStatus(String(row.status ?? ''))}
        {!compactRegistrarWorklist && row.payment_status && row.payment_status !== 'paid' && (
          <div style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '2px',
            marginTop: '2px',
            padding: '1px 4px',
            borderRadius: 'var(--mac-radius-sm)',
            backgroundColor: 'var(--mac-accent-orange-soft, rgba(255, 149, 0, 0.12))',
            color: 'var(--mac-accent-orange, #ff9500)',
            fontSize: '9px',
            fontWeight: 'var(--mac-font-weight-medium)',
          }}>
            💰 {row.payment_status === 'partial' ? t('admin2.bill_status_partially_paid') : row.payment_status === 'paid_pending' ? t('misc.eat_pending_payment') : String(row.payment_status ?? '')}
          </div>
        )}
      </div>
    )
  });

  // Стоимость
  columns.push({
    key: 'cost',
    sortable: true,
    title: <div className="eat-th-content eat-cell--end" style={{ minWidth: isDoctorView ? '8%' : '90px' }}>{t('misc.eat_cost')}</div>,
    render: (_value: unknown, row: AppointmentRow) => {
      const amount = getDisplayAmount(row as unknown as Appointment);
      const pendingApproval = isAllFreeApprovalPending(row.discount_mode, row.approval_status);
      const zeroCostRegistration = amount <= 0 &&
        ['all_free', 'repeat', 'benefit', 'mixed'].includes(String(row.discount_mode));
      const showFree = !pendingApproval && (row.cost_display === 'free' || zeroCostRegistration);
      const color = showFree
        ? 'var(--mac-warning)'
        : amount > 0 ? 'var(--mac-success, #34c759)' : 'var(--mac-text-secondary)';
      const display = showFree
        ? t('misc.eat_payment_free')
        : amount > 0 ? formatWorklistAmount(amount, row.currency, t) : '—';
      return (
        <span
          className="eat-cell eat-cell--end"
          style={{
            minWidth: isDoctorView ? '8%' : '90px',
            color,
            fontSize: 'var(--mac-font-size-base)',
            fontWeight: 'var(--mac-font-weight-semibold)'
          }}>
          {display}
        </span>
      );
    }
  });

  // Действия
  columns.push({
    key: 'actions',
    sortable: false,
    title: <div className="eat-th-content eat-cell--center" style={{ minWidth: isDoctorView ? '15%' : '200px' }}>{t('misc.eat_actions')}</div>,
    render: (_value: unknown, row: AppointmentRow) => {
      if (viewOnly) {
        return (
          <button type="button" className="action-button" aria-label={t('misc.eat_view')}
            onClick={event => {
              event.stopPropagation();
              onActionClick?.('view', row, event);
            }}>
            <Eye size={14} aria-hidden="true" />
          </button>
        );
      }
      const rowRecord = row as Record<string, unknown>;
      const backendCanPay = getBackendActionAvailability(rowRecord, 'payment', 'can_mark_paid');
      const backendCanCall = getBackendActionAvailability(rowRecord, 'call', 'can_start_visit');
      const backendCanPrint = getBackendActionAvailability(rowRecord, 'print', 'can_print_ticket');
      const backendCanComplete = getBackendActionAvailability(rowRecord, 'complete', 'can_complete');
      const backendCanViewEmr = getBackendActionAvailability(rowRecord, 'view_emr', 'can_view_emr');
      const backendCanScheduleNext = getBackendActionAvailability(rowRecord, 'schedule_next', 'can_schedule_next');
      const canPay = !isDoctorView && backendCanPay === true;
      const canCall = isDoctorView && backendCanCall === true;
      const canPrint = backendCanPrint === true;
      const canComplete = isDoctorView && backendCanComplete === true;
      const canViewEmr = isDoctorView && backendCanViewEmr === true;
      const canScheduleNext = isDoctorView && backendCanScheduleNext === true;
      const canCancel = !isDoctorView && getRegistrarCancelTargets(rowRecord).length > 0;
      const canReschedule = !isDoctorView && getRegistrarRescheduleVisitIds(rowRecord).length > 0;
      const queueTickets = Array.isArray(rowRecord.queue_numbers)
        ? rowRecord.queue_numbers as Array<Record<string, unknown>>
        : [];
      const groupedRecords = Array.isArray(rowRecord.grouped_records)
        ? rowRecord.grouped_records as Array<Record<string, unknown>>
        : [];
      const canTransferQueue = !isDoctorView && (registrarWorklist || compactRegistrarWorklist) && (
        [...queueTickets, ...groupedRecords].some((ticket) => Array.isArray(ticket.available_actions)
          && ticket.available_actions.some((action: unknown) => String(action).trim().toLowerCase() === 'transfer_queue'))
        || getBackendActionAvailability(rowRecord, 'transfer_queue', 'can_transfer_queue') === true
      );
      if (compactRegistrarWorklist && !isDoctorView) {
        const multiple = groupedRecords.length > 1;
        const actions: [string, string][] = [];
        if (multiple) actions.push(['expand', t('registrarPanel.expandRecords')]);
        if (canPay && Number(row.remaining_amount) > 0) actions.push(['payment', t('misc.eat_payment')]);
        if (canPrint && !multiple) actions.push(['print', t('misc.eat_print')]);
        actions.push(['view', t('misc.eat_view')]);
        if (canAddServiceTodayForRow(rowRecord)) {
          actions.push(['add_service_today', t('misc.acm_add_service_today')]);
        } else if (/^[1-9]\d*$/.test(String(row.patient_id)) && Number.isSafeInteger(Number(row.patient_id)) && !isMultiRecordAggregateRow(rowRecord)) {
          actions.push(['add_today', t('registrarPanel.addToday')]);
        }
        if (row.patient_phone) actions.push(['phone', t('misc.eat_phone')]);
        if (canEditRegistration && !multiple) actions.push(['edit', t('misc.eat_edit')]);
        if (canTransferQueue) actions.push(['transfer_queue', t('registrarPanel.rp_transfer_action')]);
        if (canReschedule) actions.push(['reschedule', t('misc.eat_reschedule_aria')]);
        if (canCancel) actions.push(['cancel', t('misc.eat_cancel_aria')]);
        if (!multiple) actions.push(['force_majeure', t('misc.acm_fors_mazhor')]);
        const button = ([action, label]: [string, string]) => (
          <button type="button" key={action} className="action-button" onClick={event => {
            event.stopPropagation();
            const menu = event.currentTarget.closest('details');
            if (action === 'payment') {
              // A closed menu hides the payment button. Return focus to its visible disclosure.
              const opener = menu?.querySelector('summary') ?? event.currentTarget;
              opener.focus({ preventScroll: true });
            }
            if (menu) menu.open = false;
            if (action === 'expand') {
              const disclosure = event.currentTarget.closest('tr')?.querySelector<HTMLDetailsElement>('.eat-worklist-disclosure');
              if (disclosure) disclosure.open = !disclosure.open;
            } else onActionClick?.(action, row, event);
          }}>{label}</button>
        );
        return <div className="eat-daily-actions" role="presentation" onClick={event => event.stopPropagation()}
          onKeyDown={event => {
            event.stopPropagation();
            const menu = event.currentTarget.querySelector('details');
            if (event.key === 'Escape' && menu?.open) {
              menu.open = false;
              menu.querySelector('summary')?.focus();
            }
          }}>
          {button(actions[0])}
          <details onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}>
            <summary aria-label={t('misc.eat_more')}>⋮</summary>
            <div>{actions.slice(1).map(button)}</div>
          </details>
        </div>;
      }
      return (
        <div
          className="eat-actions-cell"
          role="presentation"
          onClick={(e: React.MouseEvent<HTMLElement>) => {
            // Блокируем клик на строку при клике в ячейке действий
            e?.stopPropagation();
          }}
          onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
            // Блокируем mousedown на строку при клике в ячейке действий
            e?.stopPropagation();
          }}
          onKeyDown={(e: React.KeyboardEvent<HTMLElement>) => {
            // Клавиатурная активность кнопок не должна активировать строку
            e.stopPropagation();
          }}>
          {canPay ? (
            <button
              className="action-button action-button--success"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                // Mouse down is suppressed to avoid row selection. Give the dialog a focus origin.
                if (registrarWorklist) e.currentTarget.focus({ preventScroll: true });
                onActionClick?.('payment', row as unknown as AppointmentRow, e);
              }}
              title={t('misc.eat_payment')}>
              {t('misc.eat_payment')}
            </button>
          ) : null}

          {canCall ? (
            <button
              className="action-button action-button--primary"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                onActionClick?.('call', row as unknown as AppointmentRow, e);
              }}
              title={t('misc.eat_call_action')}>
              {t('misc.eat_call_action')}
            </button>
          ) : null}

          {canPrint ? (
            <Tooltip content={t('misc.eat_print')}>
              <button
              className="action-button"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                onActionClick?.('print', row as unknown as AppointmentRow, e);
              }}
              aria-label={t('misc.eat_print')}>
              <FileText size={14} />
            </button>
            </Tooltip>
          ) : null}

          {canComplete ? (
            <button
              className="action-button"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                onActionClick?.('complete', row as unknown as AppointmentRow, e);
              }}
              title={t('misc.eat_complete')}>
              {t('misc.eat_complete')}
            </button>
          ) : null}

          {/* Doctor view: очередь — queue action buttons */}
          {isDoctorView && row.queue_entry_id ? (
            <QueueActionButtons
              entry={{
                queue_entry_id: row.queue_entry_id,
                status: row.status,
                queue_status: row.queue_status,
                available_actions: row.available_actions,
                can_no_show: row.can_no_show,
                can_send_to_diagnostics: row.can_send_to_diagnostics,
                can_notify_diagnostics_return: row.can_notify_diagnostics_return,
                can_restore_next: row.can_restore_next,
                can_incomplete: row.can_incomplete,
                can_complete: getBackendActionAvailability(row as Record<string, unknown>, 'complete', 'can_complete')
              }}
              onStatusChange={(action) => {
                // Передаём событие наружу для обновления списка
                onActionClick?.(`queue_${action}`, row as unknown as AppointmentRow, null);
              }}
              compact={true} />
          ) : null}

          <Tooltip content={t('misc.eat_view')}>
            <button
            className="action-button"
            onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
              e.preventDefault();
              e?.stopPropagation();
            }}
            onClick={(e: React.MouseEvent<HTMLElement>) => {
              e.preventDefault();
              e?.stopPropagation();
              onActionClick?.('view', row as unknown as AppointmentRow, e);
            }}
            aria-label={t('misc.eat_view')}>
            <Eye size={14} />
          </button>
          </Tooltip>

          {canEditRegistration && (
            <Tooltip content={t('misc.eat_edit')}>
              <button
                type="button"
                className="action-button"
                onMouseDown={event => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={event => {
                  event.preventDefault();
                  event.stopPropagation();
                  onActionClick?.('edit', row, event);
                }}
                aria-label={t('misc.eat_edit')}>
                <Edit size={14} />
              </button>
            </Tooltip>
          )}

          {/* EMR (doctor view) */}
          {canViewEmr ? (
            <Tooltip content={t('misc.eat_view_emr')}>
              <button
              className="action-button action-button--primary"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                onActionClick?.('view_emr', row as unknown as AppointmentRow, e);
              }}
              aria-label={t('misc.eat_view_emr')}>
              <FileText size={14} />
            </button>
            </Tooltip>
          ) : null}

          {/* UX Audit Registrar #4: inline кнопки Cancel и Reschedule.
              Раньше только через context menu — недоступно на touch-устройствах. */}
          {canReschedule ? (
            <Tooltip content={t('misc.eat_reschedule')}>
              <button
              className="action-button"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                onActionClick?.('reschedule', row as unknown as AppointmentRow, e);
              }}
              aria-label={t('misc.eat_reschedule_aria')}>
              <CalendarClock size={14} />
            </button>
            </Tooltip>
          ) : null}

          {canTransferQueue ? (
            <Tooltip content={t('registrarPanel.rp_transfer_action')}>
              <button
                className="action-button"
                onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e: React.MouseEvent<HTMLElement>) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onActionClick?.('transfer_queue', row as unknown as AppointmentRow, e);
                }}
                aria-label={t('registrarPanel.rp_transfer_action')}
                title={t('registrarPanel.rp_transfer_action')}>
                <ArrowRightLeft size={14} />
              </button>
            </Tooltip>
          ) : null}

          {canCancel ? (
            <Tooltip content={t('misc.eat_cancel')}>
              <button
              className="action-button"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                onActionClick?.('cancel', row as unknown as AppointmentRow, e);
              }}
              aria-label={t('misc.eat_cancel_aria')}>
              <X size={14} />
            </button>
            </Tooltip>
          ) : null}

          <Tooltip content={t('misc.eat_more')}>
            <button
            className="action-button"
            onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
              e.preventDefault();
              e?.stopPropagation();
            }}
            onClick={(e: React.MouseEvent<HTMLElement>) => {
              e.preventDefault();
              e?.stopPropagation();
              onActionClick?.('more', row as unknown as AppointmentRow, e);
            }}
            aria-label={t('misc.eat_more')}>
            <MoreHorizontal size={14} />
          </button>
          </Tooltip>

          {canScheduleNext ? (
            <button
              className="action-button action-button--primary"
              onMouseDown={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
              }}
              onClick={(e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                e?.stopPropagation();
                onActionClick?.('schedule_next', row as unknown as AppointmentRow, e);
              }}
              title={t('misc.eat_schedule_next_title')}>
              {t('misc.eat_schedule_next')}
            </button>
          ) : null}
        </div>
      );
    }
  });
  if (!compactRegistrarWorklist || isDoctorView) return columns;

  const columnsByKey = new Map(columns.map((column) => [column.key, column]));
  const paymentColumn = columnsByKey.get('payment_type');
  const costColumn = columnsByKey.get('cost');
  const actionsColumn = columnsByKey.get('actions');
  const compactPaymentCostColumn: DataTableColumn<AppointmentRow> | undefined = paymentColumn && costColumn ? {
    ...costColumn,
    key: 'payment_type',
    sortable: false,
    title: (
      <div className="eat-th-content eat-cell--center">
        {t('misc.eat_payment_type')}
      </div>
    ),
    render: (_value: unknown, row: AppointmentRow, rowIndex: number) => (
      <div className="eat-worklist-payment-cost">
        <div>{paymentColumn.render?.(row.payment_type, row, rowIndex)}</div>
        {(() => {
          const paymentStatus = String(row.payment_status || '').toLowerCase();
          const statusLabel = paymentStatus === 'partial'
            ? t('admin2.bill_status_partially_paid')
            : paymentStatus === 'paid_pending' || paymentStatus === 'pending'
              ? t('misc.eat_pending_payment')
              : paymentStatus === 'paid'
                ? t('misc.eat_status_paid')
                : paymentStatus === 'failed' ? t('misc.pay_dlg_payment_failed') : '';
          const remainingAmount = row.remaining_amount;
          const hasRemainingAmount = typeof remainingAmount === 'number'
            ? Number.isFinite(remainingAmount)
            : typeof remainingAmount === 'string' && remainingAmount.trim() !== '' && Number.isFinite(Number(remainingAmount));
          return (
            <>
              {statusLabel && <span className="eat-worklist-payment-status">{statusLabel}</span>}
              {hasRemainingAmount && Number(remainingAmount) > 0 && (
                <span className="eat-worklist-payment-balance">
                  {typeof row.currency === 'string' && row.currency && row.currency !== 'UZS'
                    ? `${t('admin2.bill_balance_due')} ${formatWorklistAmount(Number(remainingAmount), row.currency, t)}`
                    : t('misc.eat_remaining_amount', { amount: Number(remainingAmount).toLocaleString() })}
                </span>
              )}
            </>
          );
        })()}
        {row.remaining_amount == null && row.payment_type !== 'free' && row.payment_type !== 'approval_pending'
          ? <span>{t('registrarPanel.verifyAmount')}</span>
          : <div>{costColumn.render?.(row.cost, row, rowIndex)}</div>}
      </div>
    ),
  } : costColumn;
  const doctorRoomColumn: DataTableColumn<AppointmentRow> = {
    key: 'queue_doctor_name',
    sortable: false,
    title: <div className="eat-th-content">{t('misc.eat_doctor')}</div>,
    render: (_value: unknown, row: AppointmentRow) => {
      const doctorName = row.queue_doctor_name || row.doctor_name || row.specialist_name
        || (row.queue_owner_kind === 'resource' ? row.queue_name : null);
      const cabinet = row.queue_cabinet ?? row.doctor_cabinet ?? row.effective_cabinet;
      return (
        <div className="eat-worklist-doctor-room" title={doctorName ? String(doctorName) : undefined}>
          <span>{doctorName ? String(doctorName) : '—'}</span>
          {cabinet != null && String(cabinet).trim() !== '' && <small>{t('misc.aw_doctor_cabinet', { cabinet })}</small>}
        </div>
      );
    },
  };

  const compactActionsColumn: DataTableColumn<AppointmentRow> | undefined = actionsColumn ? {
    ...actionsColumn,
    title: <div className="eat-th-content eat-cell--center">{t('misc.eat_actions')}</div>,
  } : undefined;

  return [
    ...(columnsByKey.has('select') ? [columnsByKey.get('select') as DataTableColumn<AppointmentRow>] : []),
    columnsByKey.get('queue_number'),
    columnsByKey.get('patient_fio'),
    doctorRoomColumn,
    columnsByKey.get('status'),
    compactPaymentCostColumn,
    compactActionsColumn,
  ].filter((column): column is DataTableColumn<AppointmentRow> => Boolean(column));
};

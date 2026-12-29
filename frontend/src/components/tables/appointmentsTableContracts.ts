/**
 * PR-UI-09e-2: EnhancedAppointmentsTable decomposition — pure contracts.
 *
 * Types, constants and pure helpers moved verbatim from
 * EnhancedAppointmentsTable.tsx (plan §PR-UI-09 AC2 "EAT ≤ 400 LOC";
 * registrar/RRT extraction pattern — §4.1.9 deferral record).
 *
 * Pure by construction: no React, no state, no network.
 * EnhancedAppointmentsTable.tsx stays the single public entry point
 * and re-exports AppointmentRow for existing consumers.
 */

import type { Appointment, QueueNumberInfo } from '../../types/domain/clinic';
import { hasBackendAction, normalizeIssuedQueueTicket } from '../../pages/registrar/registrarHelpers';

/** Translation fn shape (same contract as RefundTranslationFn, PR-UI-14-6). */
export type AppointmentsTranslationFn = (key: string, options?: Record<string, unknown>) => string;

export interface AppointmentsTableSortConfig {
  key: string | null;
  direction: string;
}

export interface AppointmentsTableFilterConfig {
  search: string;
  status: string;
  dateFrom: string;
  dateTo: string;
  doctor: string;
  department: string;
}

const SESSION_COLORS = [
  'var(--mac-accent-blue)', // blue
  'var(--mac-success)', // emerald
  'var(--mac-warning)', // amber
  'var(--mac-error)', // red
  '#8B5CF6', // violet
  '#EC4899', // pink
  'var(--mac-accent-blue-light)', // cyan
  '#84CC16' // lime
];

const ACTION_ALIASES = {
  payment: ['payment', 'mark_paid', 'mark-paid'],
  call: ['call', 'start_visit', 'start-visit'],
  print: ['print', 'print_ticket', 'print-ticket'],
  complete: ['complete', 'complete_visit', 'complete-visit'],
  view_emr: ['view_emr', 'view-emr'],
  schedule_next: ['schedule_next', 'schedule-next']
} as const;

type ActionAliasKey = keyof typeof ACTION_ALIASES;

export const getBackendActionAvailability = (row: Record<string, unknown> | null | undefined, action: string, flagName?: string) => {
  if (action === 'payment' && Array.isArray(row?.grouped_records) && row.grouped_records.length > 0) {
    return hasBackendAction(row, 'mark_paid');
  }
  if (row && flagName && Object.prototype.hasOwnProperty.call(row, flagName)) {
    return Boolean(row[flagName]);
  }

  if (!Array.isArray(row?.available_actions)) {
    return null;
  }

  const actions = new Set(row.available_actions.map((item: unknown) => String(item).trim().toLowerCase()));
  const aliasesRaw = ACTION_ALIASES[action as ActionAliasKey];
  const aliases: string[] = aliasesRaw ? Array.from(aliasesRaw) : [action];
  return aliases.some((alias: string) => actions.has(alias));
};

export const getEnhancedAppointmentRowKey = (row: Appointment, index: number) => {
  // REG-FE-055 (audit ledger 3803): ключ строки стабилен при сортировке/
  // фильтрации/пагинации — page-relative index больше НЕ входит в ключ записи
  // с каноническим идентификатором (иначе та же запись ремоунтится на каждой
  // перестановке, теряя фокус/inline-состояние). Индекс остаётся только для
  // строк без какого-либо канонического id — там он единственный дискриминатор.
  // A QR entry and an unrelated visit may have the same numeric ID.
  // An entry identifies one ticket. A daily queue is shared by many rows.
  const canonicalId = row?.appointment_id ?? row?.visit_id ?? row?.payment_id ?? row?.id ?? null;
  const identity = row?.queue_entry_id != null
    ? `entry-${row.queue_entry_id}`
    : canonicalId ?? `no-id-${index}`;
  const parts = [
    row?.record_type || row?.source_type || row?.source || row?.entity_type || 'appointment',
    identity,
    row?.session_id || row?.queue_number || row?.number || '',
    row?.doctor_id || row?.specialist_id || row?.department_id || row?.department || '',
    row?.appointment_time || row?.visit_time || row?.time || row?.start_time || '',
  ];

  return parts.map((part) => String(part)).join(':');
};

export interface AppointmentRow {
  id?: string | number | import('../../types/domain/branded').AppointmentId;
  patient_id?: string | number | import('../../types/domain/branded').PatientId;
  patient_fio?: string;
  patient_name?: string;
  patient_phone?: string;
  patient_birth_year?: number;
  patient_address?: string;
  doctor_id?: string | number | import('../../types/domain/branded').DoctorId;
  doctor_name?: string;
  department?: string;
  status?: string;
  payment_status?: string;
  date?: string;
  appointment_date?: string;
  time?: string;
  appointment_time?: string;
  cost?: number;
  payment_amount?: number;
  queue_numbers?: QueueNumberInfo[];
  session_id?: string;
  service?: string;
  services?: Array<{ name?: string; [k: string]: unknown }>;
  template_name?: string;
  flagged_findings_count?: number;
  [k: string]: unknown;
}

export interface EnhancedAppointmentsTableProps {
  data?: AppointmentRow[];
  loading?: boolean;
  onRowClick?: (row: AppointmentRow) => void;
  onActionClick?: (action: string, row: AppointmentRow, event?: unknown) => void;
  theme?: string;
  language?: string;
  selectedRows?: Set<unknown>;
  onRowSelect?: (id: unknown, checked?: boolean) => void;
  services?: Record<string, unknown>;
  outerBorder?: boolean;
  showCheckboxes?: boolean;
  /** Explicit opt-in for backend-only ticket numbers in the registrar worklist. */
  preferCanonicalQueueNumber?: boolean;
  /** Compact, daily-action layout used only by the registrar's main worklist. */
  compactRegistrarWorklist?: boolean;
  registrarWorklist?: boolean;
  /** Retained registrar rows may be previewed while fresh data is unavailable. */
  viewOnly?: boolean;
  /** Caller-controlled CSV contract, using table-filtered rows across pages. */
  filteredExport?: {
    label: string;
    disabled?: boolean;
    onExport: (rows: AppointmentRow[]) => void;
  };
  view?: string;
  rawEntries?: AppointmentRow[];
  appointments?: AppointmentRow[];
  appointmentsSelected?: Set<unknown>;
  setAppointmentsSelected?: (rows: Set<unknown>) => void;
  updateAppointmentStatus?: (id: unknown, status: unknown) => void;
  setShowWizard?: (show: boolean) => void;
}

// Вспомогательная функция для добавления прозрачности к CSS переменной
export const withOpacity = (cssVar: string, opacity: number) => {
  // Используем color-mix если доступен, иначе fallback
  return `color-mix(in srgb, ${cssVar} ${opacity * 100}%, transparent)`;
};

// PR-UI-09c-4: hash -> stable SESSION_COLORS index. The color VALUE lives in
// EnhancedAppointmentsTable.css (.eat-session-N rules) because the canonical
// DataTable has no row-level style/className prop (CSS :has() marker
// technique, same as QueueTable 09c-2 / PR-2860).
export const getSessionColorIndex = (sessionId: string) => {
  if (!sessionId) return -1;
  // Simple hash to get consistent color for same session_id
  let hash = 0;
  for (let i = 0; i < sessionId.length; i++) {
    hash = (hash << 5) - hash + sessionId.charCodeAt(i);
    hash = hash & hash; // Convert to 32bit integer
  }
  return Math.abs(hash) % SESSION_COLORS.length;
};

// ✅ УНИВЕРСАЛЬНЫЙ МАППИНГ УСЛУГ (работает с любыми данными из админ панели)
// audit/phase-6, BS-61: extended to also build nameToService + codeToService
// maps so the per-row renderServices() can do O(1) lookups instead of
// nested Object.values(services).find() — was O(rows × groups × group_size).
export const createServiceMapping = (services: Record<string, unknown>) => {
  const mapping: Record<string, string> = {};
  const categoryMapping: Record<string, string> = {};
  const nameToService: Record<string, Record<string, unknown>> = {};
  const codeToService: Record<string, Record<string, unknown>> = {};

  // Преобразуем структуру services в плоские маппинги
  Object.entries(services).forEach(([category, group]) => {
    if (Array.isArray(group)) {
      group.forEach((service: Record<string, unknown>) => {
        if (service.id && service.name) {
          const id = String(service.id);
          mapping[id] = String(service.name);
          categoryMapping[id] = category;

          // Дополнительные алиасы для совместимости
          if (service.service_id) {
            mapping[String(service.service_id)] = String(service.name);
            categoryMapping[String(service.service_id)] = category;
          }

          // audit/phase-6, BS-61: index by name (lowercase for case-insensitive lookup)
          nameToService[String(service.name).toLowerCase()] = service;

          // index by service_code + code (uppercase for case-insensitive lookup)
          if (service.service_code) {
            codeToService[String(service.service_code).toUpperCase()] = service;
          }
          if (service.code) {
            codeToService[String(service.code).toUpperCase()] = service;
          }
        }
      });
    }
  });

  return { mapping, categoryMapping, nameToService, codeToService };
};

export const getDisplayAmount = (row: Appointment) => {
  if (row?.has_shared_invoice) {
    return Number(row?.cost || 0);
  }
  return Number(row?.cost || row?.invoice_amount || row?.payment_amount || 0);
};

// Функция для форматирования номера телефона (i18next migration)
export const formatPhoneNumber = (phone: string) => {
  if (!phone) return '—';

  // Убираем все нецифровые символы
  const digits = phone.replace(/\D/g, '');

  // REG-FE-061 (audit ledger 3803): фиксированную группировку получает
  // только полный номер. Неполный 998-префикс ('99890') раньше рисовался
  // как «полный» номер с прочерками на месте отсутствующих групп —
  // обманчивая разметка вместо честного «сырого» значения.
  // Полный узбекский номер: 998 + 9 цифр = 12.
  if (digits.startsWith('998') && digits.length === 12) {
    return `+998 (${digits.slice(3, 5)}) ${digits.slice(5, 8)}-${digits.slice(8, 10)}-${digits.slice(10, 12)}`;
  }

  // Номер без кода страны: ровно 9 цифр, начинается с 9.
  if (digits.startsWith('9') && digits.length === 9) {
    return `+998 (${digits.slice(0, 2)}) ${digits.slice(2, 5)}-${digits.slice(5, 7)}-${digits.slice(7, 9)}`;
  }

  // Если номер короткий или нестандартный, возвращаем как есть
  return phone;
};

// Сортировка данных (sortedData memo body from EnhancedAppointmentsTable, verbatim)
// In registrar mode the visible ticket is the backend-selected row.queue_number.
// Shared-table default sorting must remain unchanged for other consumers.
const registrarTicketValue = (row: AppointmentRow): number | null => {
  const tickets = Array.isArray(row.queue_numbers) ? row.queue_numbers : [];
  const candidates = [row.queue_number, ...tickets.map((ticket) => ticket.number)];
  for (const candidate of candidates) {
    const issued = normalizeIssuedQueueTicket(candidate);
    if (!issued) continue;
    const numeric = Number(issued.match(/\d+$/u)?.[0]);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
  }
  return null;
};

export const sortAppointmentsData = (
  data: AppointmentRow[],
  sortConfig: AppointmentsTableSortConfig,
  preferCanonicalQueueNumber = false,
): AppointmentRow[] => {
  if (!sortConfig.key) return data;

  return [...data].sort((a, b) => {
    if (sortConfig.key === 'queue_number' && preferCanonicalQueueNumber) {
      const aTicket = registrarTicketValue(a);
      const bTicket = registrarTicketValue(b);
      if (aTicket === null) return bTicket === null ? 0 : 1;
      if (bTicket === null) return -1;
      return sortConfig.direction === 'asc' ? aTicket - bTicket : bTicket - aTicket;
    }

    const sortKey = sortConfig.key;
    let aVal: unknown = sortKey ? a[sortKey] : undefined;
    let bVal: unknown = sortKey ? b[sortKey] : undefined;

    // Специальная обработка для стоимости
    if (sortConfig.key === 'cost') {
      aVal = a.cost || a.payment_amount || 0;
      bVal = b.cost || b.payment_amount || 0;
    }

    // ✅ Специальная обработка для номера очереди
    if (sortConfig.key === 'queue_number') {
      // Извлекаем первый номер очереди из массива queue_numbers
      aVal = a.queue_numbers && a.queue_numbers.length > 0 ? a.queue_numbers[0].number : 999999;
      bVal = b.queue_numbers && b.queue_numbers.length > 0 ? b.queue_numbers[0].number : 999999;
    }

    // REG-FE-050 (audit ledger 3803): типизированный компаратор. Прежний
    // numeric-only Number(val) превращал ФИО/дату/статус в NaN — колонки
    // объявлены sortable, но фактически не сортировались. Числа сравниваются
    // численно, остальное — localeCompare; отсутствующие значения уходят в
    // конец независимо от направления.
    const direction = sortConfig.direction === 'asc' ? 1 : -1;
    const aMissing = aVal === null || aVal === undefined || String(aVal).trim() === '';
    const bMissing = bVal === null || bVal === undefined || String(bVal).trim() === '';
    if (aMissing && bMissing) return 0;
    if (aMissing) return 1;
    if (bMissing) return -1;

    const aNum = Number(aVal);
    const bNum = Number(bVal);
    const bothNumeric = aVal !== '' && bVal !== '' && Number.isFinite(aNum) && Number.isFinite(bNum);
    if (bothNumeric) return (aNum - bNum) * direction;

    const cmp = String(aVal).localeCompare(String(bVal), 'ru', { numeric: true, sensitivity: 'base' });
    return cmp * direction;
  });
};

// Фильтрация данных (filteredData memo body from EnhancedAppointmentsTable, verbatim)
export const filterAppointmentsData = (
  sortedData: AppointmentRow[],
  filterConfig: AppointmentsTableFilterConfig,
): AppointmentRow[] => {
  // REG-FE-053 (audit ledger 3803): поиск по видимым данным, а не по
  // '[object Object]'. Вложенные объекты услуг (name/code) и массивы
  // сериализуются в читаемые строки до сопоставления.
  const serializeSearchValue = (val: unknown): string => {
    if (val === null || val === undefined) return '';
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    if (Array.isArray(val)) return val.map((item) => serializeSearchValue(item)).join(' ');
    if (typeof val === 'object') {
      const record = val as Record<string, unknown>;
      // Все скалярные «подписи» объекта: имя услуги И её код оба видимы
      // пользователю — поиск должен матчить и то, и другое.
      return [record.name, record.code, record.title, record.label, record.specialty]
        .filter((label) => typeof label === 'string' && label !== '')
        .join(' ');
    }
    return '';
  };

  return sortedData.filter((row: AppointmentRow) => {
    const searchMatch = !filterConfig.search ||
    Object.values(row).some((val) =>
    serializeSearchValue(val).toLowerCase().includes(filterConfig.search.toLowerCase())
    );

    const statusMatch = !filterConfig.status || row.status === filterConfig.status;
    const doctorMatch = !filterConfig.doctor || String(row.doctor_id) === filterConfig.doctor;
    const departmentMatch = !filterConfig.department || row.department === filterConfig.department;

    return searchMatch && statusMatch && doctorMatch && departmentMatch;
  });
};

/**
 * Registrar Panel — pure helper functions (no React, no state).
 *
 * Decomposition step: extracted from RegistrarPanel.jsx (lines 27-363).
 * These functions are pure: given input, return output, no side effects.
 * Safe to extract because they don't depend on React hooks or component state.
 *
 * Related: audit §5.12 Scalability, §8 Strategic Changes Direction 1 (Decomposition).
 */

import { getApiOrigin } from '../../api/runtime';

/**
 * Permissive shape for registrar record payloads received from the backend.
 * All fields are optional because different endpoints return different subsets.
 */
export interface RegistrarRecordLike {
  record_kind?: string;
  source_kind?: string;
  record_type?: string;
  type?: string;
  record_id?: string | number;
  recordId?: string | number;
  canonical_record_id?: string | number;
  visit_id?: string | number;
  queue_entry_id?: string | number;
  appointment_id?: string | number;
  id?: string | number;
  grouped_record_refs?: unknown[];
  grouped_records?: Array<Record<string, unknown>>;
  available_actions?: unknown[];
  can_mark_paid?: boolean;
  blocks_group_payment?: boolean;
  can_start_visit?: boolean;
  can_print_ticket?: boolean;
  can_complete?: boolean;
  can_cancel?: boolean;
  can_reschedule?: boolean;
  [k: string]: unknown;
}

interface RegistrarRecordRef {
  record_kind: string;
  record_id: number;
}

/**
 * Backend API base URL. Used by all fetch calls in registrar panel.
 */
export const API_BASE = getApiOrigin();

/**
 * Map of department tab IDs to i18n keys for tab labels.
 * Used by ModernTabs to render localized tab names.
 */
export const REGISTRAR_TAB_LABEL_KEYS = {
  appointments: 'tabs_appointments',
  cardio: 'tabs_cardio',
  echokg: 'tabs_echokg',
  derma: 'tabs_derma',
  dental: 'tabs_dental',
  lab: 'tabs_lab',
  procedures: 'tabs_procedures',
};

/**
 * Permissive profile shape consumed by resolveRegistrarTabLabel. At runtime
 * the panel passes the TabItem objects loaded by navigation/Tabs (they carry
 * a localized `label`); the breadcrumb contract historically declared the
 * raw backend `title` field. Both are accepted.
 */
export interface RegistrarTabTitleProfile {
  key?: string;
  label?: string;
  title?: string;
}

/**
 * RQ-20 (срез RQ-20.a): shared registrar tab title resolution for the
 * worklist header (Рабочий список: {label}) and the breadcrumb department
 * crumb, so both always show the SAME title as the selected tab button.
 *
 * Resolution order:
 * 1. the loaded queue profile's localized `label` (Tabs SSOT — what the tab
 *    button renders from /queues/profiles);
 * 2. the profile's raw backend `title` (permissive shape);
 * 3. the legacy param-era key map (tabs_appointments/cardio/... — hotkeys
 *    switch to these keys and they must stay localized while profiles load);
 * 4. the raw key (truthful fallback for an arbitrary profile that is not
 *    loaded yet). The previous hardcoded-map implementation returned the
 *    generic all-departments label here, masking arbitrary profiles.
 *
 * @param activeTab    selected tab key (null = all departments)
 * @param queueProfiles loaded profiles (Tabs SSOT via onProfilesLoaded)
 * @param translate    registrarPanel.* key translator WITHOUT the prefix
 *                     (callers wrap: (key) => tI18n('registrarPanel.' + key))
 */
export const resolveRegistrarTabLabel = (
  activeTab: string | null,
  queueProfiles: RegistrarTabTitleProfile[],
  translate: (key: string) => string,
): string => {
  if (!activeTab) return translate('tabs_appointments');
  const profile = queueProfiles.find((candidate) => candidate.key === activeTab);
  const profileTitle = profile?.label || profile?.title;
  if (typeof profileTitle === 'string' && profileTitle.trim() !== '') return profileTitle;
  const knownKey = REGISTRAR_TAB_LABEL_KEYS[activeTab as keyof typeof REGISTRAR_TAB_LABEL_KEYS];
  return knownKey ? translate(knownKey) : activeTab;
};

/**
 * Map of status filter values to i18n keys for status labels.
 * Used by status filter dropdown and context menu.
 */
export const REGISTRAR_STATUS_LABEL_KEYS = {
  scheduled: 'status_scheduled',
  confirmed: 'status_confirmed',
  queued: 'status_queued',
  in_cabinet: 'status_in_cabinet',
  done: 'status_done',
  cancelled: 'status_cancelled',
  no_show: 'status_no_show',
  paid_pending: 'status_paid_pending',
  paid: 'status_paid',
};

/**
 * Set of valid registrar record kinds.
 * Used to filter out invalid record refs from grouped_records.
 */
export const REGISTRAR_RECORD_KINDS = new Set(['visit', 'online_queue', 'appointment']);

/**
 * Workflow header styles (shared between welcome and worklist views).
 * Using macOS design system tokens (canonical).
 */
// Phase 3: registrarWorkflowHeaderStyle, registrarWorkflowTitleStyle,
// registrarWorkflowMetaStyle constants removed — replaced by
// .registrar-workflow-header, .registrar-workflow-title, .registrar-workflow-meta
// CSS classes in registrar.css.

// Phase 3: registrarWorkflowActionsStyle removed — replaced by
// .registrar-workflow-actions CSS class in registrar.css.

// ───────────────────────────────────────────────────────────
// Contract normalization helpers
// ───────────────────────────────────────────────────────────

export const normalizeRegistrarContractValue = (value: unknown) => {
  if (value === null || value === undefined) return '';
  return String(value).trim().toLowerCase();
};

export const getRegistrarRecordKind = (record: RegistrarRecordLike | null | undefined) => normalizeRegistrarContractValue(
  record?.record_kind ?? record?.source_kind ?? record?.record_type ?? record?.type
);

export const getAddServiceTodayPatientId = (row: Record<string, unknown>): number | null => {
  if (normalizeRegistrarContractValue(row.source_kind ?? row.source) !== 'online') return null;
  const id = row.patient_id;
  if (typeof id !== 'number' && typeof id !== 'string') return null;
  if (typeof id === 'string' && !/^\d+$/.test(id)) return null;
  const patientId = Number(id);
  return Number.isSafeInteger(patientId) && patientId > 0 ? patientId : null;
};

export const getRegistrarRecordId = (
  record: RegistrarRecordLike | null | undefined,
  recordKind = getRegistrarRecordKind(record)
) => {
  if (!record) return null;
  if (record.canonical_record_id !== undefined && record.canonical_record_id !== null) {
    return record.canonical_record_id;
  }
  if (recordKind === 'visit' && record.visit_id !== undefined && record.visit_id !== null) {
    return record.visit_id;
  }
  if (recordKind === 'online_queue' && record.queue_entry_id !== undefined && record.queue_entry_id !== null) {
    return record.queue_entry_id;
  }
  if (recordKind === 'appointment' && record.appointment_id !== undefined && record.appointment_id !== null) {
    return record.appointment_id;
  }
  return record.id ?? null;
};

export const getRegistrarRecordRefs = (record: RegistrarRecordLike | null | undefined): RegistrarRecordRef[] => {
  if (!record) return [];

  const candidates: RegistrarRecordLike[] = [];
  if (Array.isArray(record.grouped_record_refs)) {
    candidates.push(...(record.grouped_record_refs as RegistrarRecordLike[]));
  }
  if (Array.isArray(record.grouped_records)) {
    record.grouped_records.forEach((groupedRecord) => {
      if (groupedRecord?.record_ref) {
        candidates.push(groupedRecord.record_ref as RegistrarRecordLike);
      }
    });
  }

  const recordKind = getRegistrarRecordKind(record);
  const recordId = getRegistrarRecordId(record, recordKind);
  if (recordKind && recordId !== null && recordId !== undefined) {
    candidates.push({ record_kind: recordKind, record_id: recordId });
  }

  const seen = new Set<string>();
  return candidates.reduce<RegistrarRecordRef[]>((refs, candidate) => {
    const kind = getRegistrarRecordKind(candidate);
    const id = candidate?.record_id ?? candidate?.recordId ?? getRegistrarRecordId(candidate, kind);
    const numericId = Number(id);
    if (!REGISTRAR_RECORD_KINDS.has(kind) || !Number.isFinite(numericId) || numericId <= 0) {
      return refs;
    }
    const key = `${kind}:${numericId}`;
    if (seen.has(key)) {
      return refs;
    }
    seen.add(key);
    refs.push({ record_kind: kind, record_id: numericId });
    return refs;
  }, []);
};

// Payment targets are a set on the server. Keep the dialog and request bytes
// stable across worklist refreshes without changing other actions or row order.
export const getRegistrarPaymentRefs = (record: RegistrarRecordLike): RegistrarRecordRef[] =>
  getRegistrarRecordRefs(record).sort((a, b) => {
    if (a.record_kind === b.record_kind) return a.record_id - b.record_id;
    return a.record_kind < b.record_kind ? -1 : 1;
  });

export const getRegistrarSelectionKey = (record: RegistrarRecordLike | null | undefined): string | null => {
  const refs = getRegistrarRecordRefs(record);
  if (refs.length > 0) {
    return refs.map((ref) => `${ref.record_kind}:${ref.record_id}`).join('|');
  }
  return record?.id !== undefined && record?.id !== null ? `legacy:${record.id}` : null;
};

export const findRegistrarRecordBySelectionKey = (
  records: RegistrarRecordLike[] | null | undefined,
  selectionKey: string | null | undefined
): RegistrarRecordLike | null => {
  if (!selectionKey) return null;
  return (records || []).find((record) => getRegistrarSelectionKey(record) === selectionKey) || null;
};

// ───────────────────────────────────────────────────────────
// Backend action availability helpers
// ───────────────────────────────────────────────────────────

const hasOwn = (object: Record<string, unknown> | null | undefined, key: string) =>
  Object.prototype.hasOwnProperty.call(object || {}, key);

export const hasBackendAction = (record: RegistrarRecordLike | null | undefined, action: unknown): boolean => {
  if (!record) return false;
  const normalizedAction = String(action || '').trim();
  const isPayment = normalizedAction.replace('-', '_') === 'mark_paid';
  if (isPayment && record.blocks_group_payment === true) {
    return false;
  }
  const equivalentActions = new Set([
    normalizedAction,
    normalizedAction.replace('_', '-'),
    normalizedAction.replace('-', '_'),
  ]);
  if (Array.isArray(record.grouped_records) && record.grouped_records.length > 0) {
    const exposesAction = (groupedRecord: RegistrarRecordLike) => hasBackendAction(groupedRecord, normalizedAction);
    // The grouped payment command skips settled visits and receives money only
    // against debt. Keep every record ref; the server validates the group/snapshot.
    if (isPayment) {
      return !record.grouped_records.some((row) => row.blocks_group_payment === true)
        && record.grouped_records.some(exposesAction);
    }
    return record.grouped_records.every(exposesAction);
  }
  if (Array.isArray(record.available_actions)) {
    return record.available_actions.some((availableAction) =>
      equivalentActions.has(String(availableAction || '').trim())
    );
  }

  const actionFlagByName: Record<string, string> = {
    mark_paid: 'can_mark_paid',
    start_visit: 'can_start_visit',
    print_ticket: 'can_print_ticket',
    complete: 'can_complete',
    cancel: 'can_cancel',
    reschedule: 'can_reschedule',
  };
  const flagName = actionFlagByName[normalizedAction.replace('-', '_')];
  if (flagName && record[flagName] !== undefined) {
    return Boolean(record[flagName]);
  }

  return false;
};

export const getRegistrarActionForStatus = (status: unknown): string | null => {
  const normalizedStatus = normalizeRegistrarContractValue(status).replace('-', '_');
  if (normalizedStatus === 'complete' || normalizedStatus === 'done') return 'complete';
  if (normalizedStatus === 'paid' || normalizedStatus === 'mark_paid') return 'mark_paid';
  if (normalizedStatus === 'in_cabinet') return 'start_visit';
  if (normalizedStatus === 'cancelled' || normalizedStatus === 'canceled' || normalizedStatus === 'no_show') return 'cancel';
  return null;
};

// ───────────────────────────────────────────────────────────
// Patient display contract helpers
// ───────────────────────────────────────────────────────────

export const hasBackendPatientDisplayContract = (record: RegistrarRecordLike | null | undefined) => {
  if (!record) return false;
  const hasName = Boolean(record.patient_fio || record.patient_name);
  const hasPhone = hasOwn(record, 'patient_phone') || hasOwn(record, 'phone');
  const hasBirthYear = hasOwn(record, 'patient_birth_year') || hasOwn(record, 'birth_year');
  const hasAddress = hasOwn(record, 'address');
  return hasName && hasPhone && hasBirthYear && hasAddress;
};

export const normalizePatientGender = (record: RegistrarRecordLike | null | undefined) => (
  record?.patient_gender ??
  record?.patient_sex ??
  record?.gender ??
  record?.sex ??
  null
);

export const hasBackendPatientGenderContract = (record: RegistrarRecordLike | null | undefined) => {
  if (!record) return false;
  // Adapted legacy rows contain a synthesized patient_gender:null. Only the
  // adapter's presence marker makes a nullable backend value authoritative.
  if (hasOwn(record, '__patient_gender_contract_present')) {
    if (record.__patient_gender_contract_present === true) return true;
  } else if (hasOwn(record, 'patient_gender') && record.patient_gender !== undefined) {
    return true;
  }
  const gender = normalizePatientGender(record);
  return gender !== null && gender !== undefined && String(gender).trim() !== '';
};

// ───────────────────────────────────────────────────────────
// Preview formatting
// ───────────────────────────────────────────────────────────

export const formatPreviewList = (value: unknown) => {
  if (Array.isArray(value)) {
    return value.map((item: Record<string, unknown>) => {
      if (typeof item === 'string') return item;
      return item?.name || item?.service_name || item?.code || item?.queue_name || item?.queue_tag || '';
    }).filter(Boolean).join(', ');
  }
  return value || '';
};

// Ticket IDs are display facts, not counters, cabinet labels or internal IDs.
export const normalizeIssuedQueueTicket = (value: unknown): string | null => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const normalized = String(value).trim();
  const match = /^(?:[A-ZА-Я]{1,4}-?)?(\d+)$/iu.exec(normalized);
  const ordinal = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(ordinal) && ordinal > 0 ? normalized : null;
};

// After payment only an issued ticket may be offered. The general printer also
// supports visit slips, so exclude unassigned visits before passing the group on.
export function getPaymentTicketSource(row: RegistrarRecordLike): RegistrarRecordLike | null {
  if (!hasBackendAction(row, 'print_ticket')) return null;
  for (const collection of [row.print_tickets, row.queue_numbers]) {
    if (!Array.isArray(collection)) continue;
    const issued = collection.filter(ticket =>
      ticket && normalizeIssuedQueueTicket(ticket.queue_number ?? ticket.number ?? ticket.ticket_number),
    );
    if (issued.length) return { ...row, print_tickets: issued };
  }
  if (!normalizeIssuedQueueTicket(row.queue_number)) return null;
  return { ...row, print_tickets: [], queue_numbers: [] };
}

// REG-FE-083 (follow-up audit 2026-11-02): выделенный форматер НОМЕРОВ
// ТАЛОНОВ очереди. Прежде «Очередь» в предпросмотре записи печаталась
// через formatPreviewList — он выбирает name/service_name/code/queue_name/
// queue_tag и НИКОГДА не читает `number`, поэтому выданные номера талонов
// (registrarQueueAdapter кладёт их в queue_numbers.number) терялись:
// предпросмотр показывал «Кардиология» вместо «№17 — Кардиология».
// Универсальный formatPreviewList (услуги) не меняется: у услуг нет `number`.
// Инвариант честности: запись БЕЗ номера показывает честный плейсхолдер
// unallocatedLabel («без номера») рядом с меткой очереди и НИКОГДА не
// изобретает порядковый номер строки.
export const formatPreviewQueueTickets = (value: unknown, unallocatedLabel: string) => {
  if (Array.isArray(value)) {
    return value.map((item: Record<string, unknown>) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      const label = item.queue_name || item.queue_tag || item.name || item.service_name || item.code || '';
      const number = normalizeIssuedQueueTicket(item.number);
      if (!number) {
        // Без номера — только метка очереди + честный плейсхолдер:
        // никакого выдуманного «№индекс».
        return label ? `${label} (${unallocatedLabel})` : `(${unallocatedLabel})`;
      }
      return label ? `№${String(number)} — ${label}` : `№${String(number)}`;
    }).filter(Boolean).join(', ');
  }
  return value || '';
};

// ───────────────────────────────────────────────────────────
// Wizard queue assignment normalization
// ───────────────────────────────────────────────────────────

const hasQueueIdentityValue = (value: unknown) => value !== null && value !== undefined && value !== '';

export const resolveWizardQueueEntryId = (assignment: Record<string, unknown> | null | undefined) => {
  if (!assignment || typeof assignment !== 'object') return null;
  const explicitQueueEntryId = assignment.queue_entry_id ??
    assignment.original_queue_id ??
    assignment.doctor_queue_entry_id ??
    null;
  if (hasQueueIdentityValue(explicitQueueEntryId)) return explicitQueueEntryId;

  if (hasQueueIdentityValue(assignment.queue_id)) return null;

  return hasQueueIdentityValue(assignment.id) ? assignment.id : null;
};

export const normalizeWizardQueueAssignment = (
  assignment: Record<string, unknown> | null | undefined,
  visitId: string | number | null | undefined = null
) => {
  if (!assignment || typeof assignment !== 'object') return null;
  const queueEntryId = resolveWizardQueueEntryId(assignment);
  const queueNumber = assignment.queue_number ??
    assignment.number ??
    assignment.ticket_number ??
    assignment.queue_position ??
    assignment.queue_no ??
    null;

  return {
    ...assignment,
    id: assignment.queue_id ?? queueEntryId ?? assignment.id ?? null,
    queue_entry_id: queueEntryId,
    visit_id: assignment.visit_id ?? (visitId !== null && visitId !== undefined && visitId !== '' ? Number(visitId) : null),
    queue_number: queueNumber,
    number: queueNumber,
  };
};

export const flattenWizardQueueNumbers = (queueNumbers: unknown) => {
  if (!queueNumbers) return [];

  if (Array.isArray(queueNumbers)) {
    return queueNumbers
      .map((assignment) => normalizeWizardQueueAssignment(assignment as Record<string, unknown>, (assignment as Record<string, unknown>)?.visit_id as string | number | null | undefined))
      .filter(Boolean);
  }

  if (typeof queueNumbers !== 'object') return [];

  return Object.entries(queueNumbers as Record<string, unknown>).flatMap(([visitId, assignments]) => {
    const assignmentList = Array.isArray(assignments) ? assignments : [assignments];
    return assignmentList
      .map((assignment) => normalizeWizardQueueAssignment(assignment as Record<string, unknown>, visitId))
      .filter(Boolean);
  });
};

// ───────────────────────────────────────────────────────────
// Post-wizard payment row builder
// ───────────────────────────────────────────────────────────

export const buildPostWizardPaymentRow = (wizardResult: Record<string, unknown> | null | undefined) => {
  if (!wizardResult?.success) return null;

  const visitIds = Array.isArray(wizardResult.visit_ids) ? (wizardResult.visit_ids as unknown[]).filter(Boolean) : [];
  if (visitIds.length === 0) return null;

  const createdVisits = Array.isArray(wizardResult.created_visits) ? (wizardResult.created_visits as Array<Record<string, unknown>>) : [];
  const firstVisit = createdVisits[0] || {};
  const services = createdVisits.flatMap((visit) =>
    (Array.isArray(visit.services) ? (visit.services as Array<Record<string, unknown>>) : [])
      .map((service) => service?.name || service?.code)
      .filter(Boolean)
  );
  const visitDetails = new Map(createdVisits
    .filter((visit) => hasQueueIdentityValue(visit.visit_id))
    .map((visit) => [String(visit.visit_id), visit]));
  const withVisitDetails = (ticket: Record<string, unknown>): Record<string, unknown> => {
    const visit = visitDetails.get(String(ticket.visit_id));
    return {
      doctor_name: visit?.doctor_name,
      department: visit?.department,
      visit_date: visit?.visit_date,
      visit_time: visit?.visit_time,
      ...ticket,
    };
  };
  const queueNumbers = flattenWizardQueueNumbers(wizardResult.queue_numbers)
    .flatMap((assignment) => assignment ? [withVisitDetails(assignment)] : []);
  const issuedAssignments = queueNumbers.filter((assignment) =>
    normalizeIssuedQueueTicket(assignment.queue_number) !== null);
  const firstQueueNumber = issuedAssignments[0];
  const usedAssignments = new Set<Record<string, unknown>>();
  const printTickets = (Array.isArray(wizardResult.print_tickets)
    ? wizardResult.print_tickets as Array<Record<string, unknown>>
    : []).flatMap((ticket) => {
    if (!ticket || typeof ticket !== 'object') return [];
    const explicitNumber = normalizeIssuedQueueTicket(ticket.queue_number ?? ticket.number ?? ticket.ticket_number);
    const candidates = hasQueueIdentityValue(ticket.visit_id) ? issuedAssignments.filter((assignment) =>
      String(assignment.visit_id) === String(ticket.visit_id) &&
      (!hasQueueIdentityValue(ticket.queue_id) || String(assignment.queue_id) === String(ticket.queue_id)) &&
      (!hasQueueIdentityValue(ticket.queue_tag) || String(assignment.queue_tag) === String(ticket.queue_tag)) &&
      (!explicitNumber || normalizeIssuedQueueTicket(assignment.queue_number) === explicitNumber)
    ) : [];
    const assignment = candidates.length === 1 ? candidates[0] : undefined;
    if (assignment) usedAssignments.add(assignment);
    const queueNumber = explicitNumber ?? assignment?.queue_number;
    // A partially shaped print item may only inherit from its own assignment.
    if (!queueNumber) return [];
    return [withVisitDetails({ ...assignment, ...ticket, queue_number: queueNumber })];
  });
  if (printTickets.length > 0) {
    printTickets.push(...issuedAssignments.filter((assignment) => !usedAssignments.has(assignment)));
  }
  const rawTotal = wizardResult.total_amount;
  const totalAmount = Number(rawTotal ?? 0);
  const knownSingleVisitPrice = visitIds.length === 1
    && (typeof rawTotal === 'number' || (typeof rawTotal === 'string' && /^\d+(?:\.\d+)?$/.test(rawTotal.trim())))
    && Number.isFinite(totalAmount) && totalAmount >= 0;

  return {
    id: visitIds[0],
    canonical_record_id: visitIds[0],
    record_kind: 'visit',
    visit_id: visitIds[0],
    visit_ids: visitIds,
    grouped_record_refs: visitIds.map((visitId) => ({ record_kind: 'visit', record_id: Number(visitId) })),
    available_actions: ['mark_paid', 'print_ticket'],
    can_mark_paid: totalAmount > 0,
    can_print_ticket: true,
    invoice_id: wizardResult.invoice_id ?? null,
    patient_fio: firstVisit.patient_name || 'Пациент',
    services,
    queue_number: firstQueueNumber?.queue_number ?? null,
    number: firstQueueNumber?.queue_number ?? null,
    cost: totalAmount,
    print_cost_known: knownSingleVisitPrice,
    payment_amount: totalAmount,
    payment_status: totalAmount > 0 ? 'pending' : 'paid',
    payment_type: null,
    queue_numbers: queueNumbers,
    print_tickets: printTickets,
    created_visits: createdVisits,
  };
};

// ───────────────────────────────────────────────────────────
// Multi-record aggregate row helpers
// ───────────────────────────────────────────────────────────

export const canAddServiceTodayForRow = (row: Record<string, unknown>): boolean => {
  // A summary can contain several source records, so none of them is a safe
  // implicit patient context for this one-record action.
  if (isMultiRecordAggregateRow(row)) return false;
  if (getAddServiceTodayPatientId(row) !== null) return true;
  // Only one actual QR entry can ask for a card. A missing link is not the same
  // as a malformed link, and a summary row is not a patient identity.
  const recordId = getRegistrarRecordId(row);
  const validRecordId = (typeof recordId === 'number' || (typeof recordId === 'string' && /^\d+$/.test(recordId)))
    && Number.isSafeInteger(Number(recordId)) && Number(recordId) > 0;
  return row.patient_id == null
    && normalizeRegistrarContractValue(row.source_kind ?? row.source) === 'online'
    && getRegistrarRecordKind(row) === 'online_queue'
    && validRecordId;
};

const hasMultipleRecordRefs = (value: unknown) => Array.isArray(value) && value.filter(Boolean).length > 1;

export const isMultiRecordAggregateRow = (row: Record<string, unknown>) => (
  hasMultipleRecordRefs(row?.grouped_record_refs) ||
  hasMultipleRecordRefs(row?.grouped_records) ||
  hasMultipleRecordRefs(row?.aggregated_ids)
);

const getRegistrarActionRecords = (row: RegistrarRecordLike): RegistrarRecordLike[] => {
  if (Array.isArray(row.grouped_records) && row.grouped_records.length) return row.grouped_records;
  if (isMultiRecordAggregateRow(row) || hasMultipleRecordRefs(row.visit_ids)) return [];
  return [row];
};

export const getRegistrarCancelTargets = (row: RegistrarRecordLike) => {
  const targets = new Map<string, { key: string; ref: RegistrarRecordRef; record: RegistrarRecordLike }>();
  for (const record of getRegistrarActionRecords(row)) {
    if (record.can_cancel === false || !hasBackendAction(record, 'cancel')) continue;
    const refs = record === row
      ? getRegistrarRecordRefs(record)
      : getRegistrarRecordRefs({ grouped_record_refs: [record.record_ref] });
    if (refs.length !== 1) continue;
    const [ref] = refs;
    const key = `${ref.record_kind}:${ref.record_id}`;
    if (!targets.has(key)) targets.set(key, { key, ref, record });
  }
  return [...targets.values()];
};

export const getRegistrarRescheduleVisitIds = (row: RegistrarRecordLike): number[] => {
  const ids = new Set<number>();
  for (const record of getRegistrarActionRecords(row)) {
    if (record.can_reschedule === false || !hasBackendAction(record, 'reschedule')) continue;
    const id = record.visit_id ?? record.visitId;
    if (typeof id !== 'number' && typeof id !== 'string') continue;
    const visitId = Number(id);
    if (Number.isSafeInteger(visitId) && visitId > 0) ids.add(visitId);
  }
  return [...ids];
};

export const describeRegistrarRecord = (record: RegistrarRecordLike) => {
  const services = Array.isArray(record.services) ? record.services : [];
  const names = services.map((service: unknown) => {
    if (typeof service === 'string') return service;
    const details = service as { name?: string; code?: string } | null;
    return details?.name ?? details?.code ?? '';
  }).filter(Boolean).join(', ');
  return [
    record.doctor_name || record.specialist_name,
    names,
    [record.record_date || record.date, record.appointment_time || record.time].filter(Boolean).join(' '),
  ].filter(Boolean).join(' · ');
};

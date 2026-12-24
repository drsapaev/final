
import { useState, useEffect } from 'react';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Alert, Input } from '../ui/macos';
import {
  formatLabStatus,
  formatPaymentStatus,
  formatSeverityLabel,
  formatSpecialtyLabel,
  getLabStatusVariant
} from './labUiLabels';
// STRAT#14: t18() для i18n — filter/sort/title/badge labels мигрированы.
// STRAT#28: QueueCard extracted and wrapped in React.memo for performance.
import QueueCard from './QueueCard';
// STRAT#27: VirtualizedQueueList for 1000+ entries via @tanstack/react-virtual.
import VirtualizedQueueList from './VirtualizedQueueList';
import LabWorklistFilters from './LabWorklistFilters';
import type { LabWorklistPage, LabWorklistQuery } from '../../types/features/labWorkspace';
import { useTranslation } from '../../i18n/useTranslation';
import i18n from '../../i18n';
import React from 'react';
import { Eye, EyeOff, History, RotateCw, Search, TestTube2 } from 'lucide-react';
const t18 = i18n.t as unknown as (key: string, options?: Record<string, unknown>) => string;

// P-05 fix: маскирование PII (номера телефона) в карточках очереди.
// Лабораторное помещение — публичное пространство, экран видят другие
// пациенты и сотрудники. Раскрытие — по клику, с обратной маской.
// Маска сохраняет последние 2 цифры (для опознания пациента) и страну.
function maskPhone(phone: string) {
  if (!phone || typeof phone !== 'string') return '';
  const trimmed = phone.trim();
  if (!trimmed) return '';
  // Сохраняем +country code (до первого пробела) и последние 2 цифры
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 4) return '***';
  const lastTwo = digits.slice(-2);
  // Если есть +country — сохраняем её
  const countryMatch = trimmed.match(/^\+\d{1,3}/);
  const country = countryMatch ? countryMatch[0] : '+';
  return `${country} ***-**-${lastTwo}`;
}

// P-05 fix: компонент-обёртка для переключения маска/открыто.
// L-H-4 fix: миграция inline-стилей в CSS (.lqw-masked-phone*).
// Раскрытие может быть ограничено ролью через prop canReveal.
//
// UX-AUDIT-FIX11: усилена аффорданса кликабельности. Ранее пользователь
// не понимал, что маску можно раскрыть кликом — title появлялся только
// при hover, на тач-устройствах не показывался вовсе. Теперь:
//   1) Добавлена иконка eye/eye.slash перед номером — визуальный cue
//      «здесь есть действие».
//   2) CSS-класс .lqw-masked-phone с hover-эффектом (color shift).
//   3) :focus-visible для keyboard-навигации.
//   4) title показывает действие («Показать» / «Скрыть»).
// Соответствует Nielsen Heuristic #6 (Recognition rather than Recall).
function MaskedPhone({ phone, canReveal = true }: { phone: string; canReveal?: boolean }) {
  const [revealed, setRevealed] = useState(false);
  if (!phone) return <span className="lqw-masked-phone-empty">{t18('pii.phone_not_set')}</span>;
  if (!canReveal) {
    return (
      <span className="lqw-masked-phone-readonly" title={t18('pii.phone_restricted')}>
        <EyeOff size={12} aria-hidden="true" />
        <span className="lqw-masked-phone-text">{maskPhone(phone)}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={(e: React.MouseEvent<HTMLElement>) => {
        e.stopPropagation();
        setRevealed((v) => !v);
      }}
      title={revealed ? t18('pii.hide_phone') : t18('pii.show_phone')}
      aria-label={revealed ? t18('pii.hide_phone_aria') : t18('pii.show_phone_aria')}
      aria-pressed={revealed}
      className={`lqw-masked-phone ${revealed ? 'lqw-masked-phone-revealed' : ''}`}
    >
      {revealed ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
      <span className="lqw-masked-phone-text">{revealed ? phone : maskPhone(phone)}</span>
    </button>
  );
}


const activeQueueStatuses = new Set([
  'waiting',
  'confirmed',
  'pending',
  'called',
  'in_progress'
]);

function formatServices(appointment: Record<string, any>) {
  const serviceDetails = appointment?.service_details || [];
  if (serviceDetails.length > 0) {
    return serviceDetails
      .map((item: Record<string, unknown>) => item?.name || item?.code)
      .filter(Boolean)
      .join(', ');
  }
  const services = appointment?.all_patient_services?.length
    ? appointment.all_patient_services
    : appointment?.services || [];
  if (!services.length) {
    return t18('pii.no_services');
  }
  return services.join(', ');
}

function historySeverityBadge(item: Record<string, any>) {
  if ((item.critical_findings_count || 0) > 0) {
    return { label: 'critical', variant: 'danger' };
  }
  if ((item.max_flag_severity || 0) >= 200) {
    return { label: 'flagged', variant: 'warning' };
  }
  if ((item.max_flag_severity || 0) >= 100) {
    return { label: 'warning', variant: 'warning' };
  }
  return { label: 'clean', variant: 'success' };
}

interface LabQueueWorkbenchAppointment {
  id?: string | number;
  patient_fio?: string;
  patient_phone?: string;
  patient_id?: string | number;
  visit_id?: string | number;
  appointment_time?: string;
  status?: string;
  service_details?: Array<{ name?: string; code?: string }>;
  all_patient_services?: string[];
  services?: string[];
  [key: string]: unknown;
}

interface LabQueueWorkbenchReportHistoryItem {
  id: string | number;
  template?: { name?: string };
  created_at: string;
  status: string;
  flagged_findings_count: number;
  critical_findings_count: number;
  max_flag_severity?: number;
  [key: string]: unknown;
}

interface LabQueueWorkbenchProps {
  appointments: LabQueueWorkbenchAppointment[];
  loading?: boolean;
  onRefresh?: () => void;
  onOpenAppointment: (appointment: LabQueueWorkbenchAppointment) => void;
  selectedAppointment?: LabQueueWorkbenchAppointment | null;
  reportHistory?: LabQueueWorkbenchReportHistoryItem[];
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  queueTotal?: number;
  worklist?: LabWorklistPage | null;
  worklistQuery?: LabWorklistQuery;
  scanned?: boolean;
  error?: boolean;
  onQueryChange?: (query: LabWorklistQuery) => void;
}

export default function LabQueueWorkbench({
  appointments,
  loading = false,
  onRefresh,
  onOpenAppointment,
  selectedAppointment = null,
  reportHistory = [],
  // STRAT#8: server-side pagination props (от LabPanel, добавлены в STRAT#7).
  // Когда hasMore=true, кнопка «Показать ещё» вызывает onLoadMore (server-side).
  // Когда hasMore=false, fallback на client-side visibleCount (FIX#13).
  onLoadMore,
  hasMore = false,
  loadingMore = false,
  queueTotal = 0,
  worklist,
  worklistQuery,
  scanned = false,
  error = false,
  onQueryChange,
}: LabQueueWorkbenchProps) {
  const { t: rawT } = useTranslation(); const t = rawT;
  // A refreshing queue owns its new generation; pagination cannot start yet.
  const paginationBusy = loading || loadingMore;
  // QW-8 fix: локальный state поиска и фильтра статусов.
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  // PR-64 / Medium-14: client-side sorting
  const [sortBy, setSortBy] = useState('default'); // default | name | time

  // UX-AUDIT-FIX13: пагинация очереди. Ранее sortedAppointments.map(...)
  // рендерил ВСЕ записи одновременно — при 100+ анализов в день это
  // вызывало тормоза рендера и высокий memory footprint. Теперь
  // показываем по PAGE_SIZE=20 записей, с кнопкой «Показать ещё».
  // Сбрасываем visibleCount при изменении фильтра/поиска/sortBy.
  const PAGE_SIZE = 20;
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  // Сбрасываем пагинацию при изменении любого фильтра.
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [searchQuery, statusFilter, sortBy]);

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredAppointments = worklist ? appointments : appointments.filter((appointment) => {
    // Фильтр по статусу
    if (statusFilter === 'active' && !activeQueueStatuses.has(appointment.status || '')) {
      return false;
    }
    if (statusFilter === 'completed' && !['completed', 'done'].includes(appointment.status || '')) {
      return false;
    }
    // Фильтр по поиску (ФИО, телефон, ID)
    if (normalizedSearch) {
      const haystack = [
        appointment.patient_fio,
        appointment.patient_phone,
        String(appointment.patient_id || ''),
        String(appointment.visit_id || ''),
      ].filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(normalizedSearch)) return false;
    }
    return true;
  });

  // PR-64 / Medium-14: client-side sorting
  const sortedAppointments = worklist ? filteredAppointments : [...filteredAppointments].sort((a, b) => {
    if (sortBy === 'name') {
      return (a.patient_fio || '').localeCompare(b.patient_fio || '', 'ru');
    }
    if (sortBy === 'time') {
      return (a.appointment_time || '').localeCompare(b.appointment_time || '');
    }
    return 0; // default = backend order
  });

  return (
    <div className="lqw-root">
      <Card variant="filled" padding="none">
        <header className="lqw-card-header">
          <CardTitle className="lqw-card-title">
            <TestTube2 size={20} aria-hidden="true" />
            {worklist ? t('labWorkspace.title') : t18('queue.title')}
          </CardTitle>
          <div className="lqw-meta-row">
            {(!worklist || (!loading && !error)) && (
              <Badge variant="info">{t18('queue.total')}: {worklist ? queueTotal : appointments.length}</Badge>
            )}
            {!worklist && (
              <Badge variant="warning">
                {t18('queue.in_progress')}: {appointments.filter((item) => activeQueueStatuses.has(item.status || '')).length}
              </Badge>
            )}
            <Button variant="outline" onClick={onRefresh} disabled={loading}>
              <RotateCw size={16} aria-hidden="true" />
              {t18('common.refresh')}
            </Button>
          </div>
          {worklist && onQueryChange ? (
            <LabWorklistFilters counts={loading || error ? null : worklist.counts} onChange={onQueryChange} />
          ) : (<>
          {/* QW-8 fix: панель поиска и фильтра статусов. L-H-4: CSS-классы. */}
          {/* PR7: честный scope поиска/фильтра — при серверной пагинации
              поиск действует только по уже загруженным записям. */}
          {hasMore && appointments.length < queueTotal && (searchQuery.trim() !== '' || statusFilter !== 'all') && (
            <div className="lqw-search-scope-hint" role="note">
              Поиск и фильтр действуют по загруженным записям: {appointments.length} из {queueTotal}. Загрузите остальные, чтобы искать по всему дню.
            </div>
          )}
          <div className="lqw-search-filter-row">
            <div className="lqw-search-wrapper">
              <Search size={14} className="lqw-search-icon" aria-hidden="true" />
              <Input
                type="search"
                value={searchQuery}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setSearchQuery(e.target.value)}
                placeholder={t18('queue.search_placeholder')}
                aria-label={t18('queue.search_aria')}
                className="lqw-search-input"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t18('queue.search_clear')}
                  className="lqw-search-clear"
                >
                  ×
                </button>
              )}
            </div>
            <div
              role="group"
              aria-label={t18('queue.filter_group_aria')}
              className="lqw-status-filter-group"
            >
              {[
                { key: 'all',        label: t18('queue.filter_all') },
                { key: 'active',     label: t18('queue.filter_active') },
                { key: 'completed',  label: t18('queue.filter_completed') },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setStatusFilter(opt.key)}
                  aria-pressed={statusFilter === opt.key}
                  className={`lqw-status-filter-btn ${statusFilter === opt.key ? 'lqw-status-filter-btn-active' : ''}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          {/* PR-64 / Medium-14: sort controls */}
          <div className="lqw-sort-row">
            <span className="lqw-sort-label">{t18('queue.sort_label')}</span>
            <select
              value={sortBy}
              onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setSortBy(e.target.value)}
              aria-label={t18('queue.sort_aria')}
              className="macos-input lqw-sort-select"
            >
              <option value="default">{t18('queue.sort_default')}</option>
              <option value="name">{t18('queue.sort_name')}</option>
              <option value="time">{t18('queue.sort_time')}</option>
            </select>
          </div>
          {/* QW-8 fix: индикатор количества отфильтрованных записей. */}
          {(searchQuery || statusFilter !== 'all') && (
            <div className="lqw-filter-count">
              {t18('queue.filter_count')}: {filteredAppointments.length} / {appointments.length}
              {searchQuery && ` · ${t18('queue.filter_count_search')}: «${searchQuery}»`}
              {statusFilter !== 'all' && ` · ${t18('queue.filter_count_filter')}: ${
                { active: t18('queue.filter_active').toLowerCase(), completed: t18('queue.filter_completed').toLowerCase() }[statusFilter]
              }`}
            </div>
          )}
          </>)}
        </header>
        {worklist && scanned && appointments.length > 0 && (
          <div className="lab-worklist-scan-match" role="status">
            <div>
              <strong>{appointments.length === 1 ? t('labWorkspace.barcodeMatch') : t('labWorkspace.barcodeMultipleMatches')}</strong>
              {appointments.length === 1 && (
                <span>{appointments[0].patient_fio} · {t('labWorkspace.orderId')} #{String(appointments[0].order_id ?? appointments[0].visit_id ?? '')}</span>
              )}
            </div>
            {appointments.length === 1 && (
              <Button type="button" variant="primary" onClick={() => onOpenAppointment(appointments[0])}>
                {t('labWorkspace.openOrder')}
              </Button>
            )}
          </div>
        )}
        <CardContent className="lqw-card-content" aria-busy={loading}>
          {loading && appointments.length === 0 ? (
            // QW-3 fix: skeleton-загрузка вместо текста «Загрузка…».
            // L-H-4: используется CSS-класс .lqw-skeleton с @media (prefers-reduced-motion).
            // L-M-4 fix: при prefers-reduced-motion skeleton остаётся статичным
            // (без мигания), но структура всё ещё видна — лучше, чем белый экран.
            <div className="lqw-card-grid" aria-busy="true" aria-live="polite">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="lqw-queue-card"
                  style={{ background: 'var(--mac-bg-tertiary)' }}
                >
                  <div className="lqw-card-top">
                    <div className="lqw-card-info" style={{ flex: 1 }}>
                      <div className="lqw-skeleton" style={{ height: '18px', width: '60%' }} />
                      <div className="lqw-skeleton" style={{ height: '14px', width: '80%' }} />
                      <div className="lqw-skeleton" style={{ height: '14px', width: '50%' }} />
                    </div>
                    <div className="lqw-skeleton" style={{ height: '22px', width: '80px', borderRadius: '11px' }} />
                  </div>
                </div>
              ))}
            </div>
          ) : filteredAppointments.length === 0 ? (
            <>
              {!error && (
                <div className="lab-worklist-empty-state">
                  <Alert severity="info">
                    {worklist
                      ? scanned
                        ? t('labWorkspace.barcodeNotFound')
                        : worklistQuery?.q
                          ? t('labWorkspace.searchNoMatches')
                          : worklistQuery?.view === 'overdue'
                            ? t('labWorkspace.empty_overdue')
                            : worklistQuery?.view === 'awaiting_specimen'
                              ? t('labWorkspace.empty_awaitingSpecimen')
                              : worklistQuery?.view === 'in_review'
                                ? t('labWorkspace.empty_inReview')
                                : worklistQuery?.view === 'ready'
                                  ? t('labWorkspace.empty_ready')
                                  : worklistQuery?.fromDate || worklistQuery?.toDate
                                    ? t('labWorkspace.empty_dateRange')
                                    : t('labWorkspace.empty_actionable')
                      : appointments.length === 0
                        ? t18('queue.no_entries')
                        : t18('queue.no_matches')}
                  </Alert>
                </div>
              )}
              {hasMore && onLoadMore && (
                <div className="lqw-load-more">
                  <Button type="button" variant="outline" onClick={onLoadMore} disabled={paginationBusy}>
                    {paginationBusy ? t('queue.loading') : t('queue.show_more')}
                  </Button>
                </div>
              )}
            </>
          ) : (
            /* STRAT#27: virtualized rendering replaces .slice().map() + load-more IIFE.
               VirtualizedQueueList handles both performance (only visible cards render)
               and server-side pagination (infinite scroll + manual load-more button). */
            <VirtualizedQueueList
              appointments={sortedAppointments}
              selectedAppointment={selectedAppointment}
              onOpenAppointment={onOpenAppointment}
              onLoadMore={onLoadMore}
              hasMore={hasMore}
              loadingMore={paginationBusy}
              queueTotal={queueTotal}
              worklist={Boolean(worklist)}
            />
          )}
        </CardContent>
      </Card>

      {!worklist && selectedAppointment && (
        <Card variant="filled" padding="none">
          <CardHeader className="lqw-card-header">
            <CardTitle className="lqw-card-title">
              <History size={20} aria-hidden="true" />
              {t18('queue.history_title')}
            </CardTitle>
          </CardHeader>
          <CardContent className="lqw-card-content">
            {reportHistory.length === 0 ? (
              <Alert severity="info">{t18('queue.history_empty')}</Alert>
            ) : (
              <div className="lqw-card-grid">
                {reportHistory.map((item) => (
                  <div key={item.id} className="lqw-history-card">
                    <div className="lqw-history-info">
                      <div className="lqw-history-title">
                        {item.template?.name || `${t18('queue.history_report_number')} #${item.id}`}
                      </div>
                      <div className="lqw-history-meta">
                        {t18('queue.history_created')}: {new Date(item.created_at).toLocaleString()} | {t18('queue.history_status')}: {formatLabStatus(item.status, t)}
                      </div>
                    </div>
                    <div className="lqw-history-badges">
                      <Badge variant={getLabStatusVariant(item.status)}>
                        {formatLabStatus(item.status, t)}
                      </Badge>
                      <Badge variant={historySeverityBadge(item).variant as unknown as 'default' | 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info' | 'outline'}>
                        {formatSeverityLabel(historySeverityBadge(item).label)}
                      </Badge>
                      {item.flagged_findings_count > 0 && <Badge variant="info">{item.flagged_findings_count} {t18('queue.history_flags')}</Badge>}
                      {item.critical_findings_count > 0 && <Badge variant="danger">{item.critical_findings_count} {t18('queue.history_critical')}</Badge>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

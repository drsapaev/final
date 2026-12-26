import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { getVisit, listPatientVisits } from '../api/visits';
import { getPatient, searchPatients } from '../api/patients';
import type { UserProfile } from '../types/domain/auth';
import type { Patient } from '../types/domain/clinic';
import { DOCTOR_ROLES, STAFF_ROLES } from '../types/roles';
import { destination, validId } from '../components/search/searchDestination';
import { AppEmpty, AppError, Button, Input } from '../components/ui/macos';
import { useTranslation } from '../i18n/useTranslation';
import auth from '../stores/auth';
import { formatRegistrarDate } from '../utils/dateUtils';

type PatientCard = Omit<Patient, 'id'> & { id: number };

interface VisitCard {
  id: number;
  patient_id: number;
  patient_name?: string | null;
  status: string;
  planned_date?: string | null;
  created_at?: string | null;
  notes?: string | null;
}

function patientName(patient: PatientCard) {
  return [patient.last_name, patient.first_name, patient.middle_name].filter(Boolean).join(' ');
}

// A numeric query can be both a visit number and a patient number. Keep
// independent lookups separate and verify each response against its request.
async function searchVisits(numericId: number | null, patients: PatientCard[], profile: UserProfile, signal: AbortSignal) {
  const patientIds = new Set<number>(patients.slice(0, 5).map(patient => patient.id));
  if (numericId) patientIds.add(numericId);
  const primaryRole = profile.role?.trim().toLowerCase();
  const doctor = DOCTOR_ROLES.some(role => role.toLowerCase() === primaryRole);
  // Match the list endpoint's primary-role scope. An unknown role must
  // never default to the unrestricted staff query.
  const staff = primaryRole === 'admin' || STAFF_ROLES.some(role => role.toLowerCase() === primaryRole);
  const doctorId = doctor && validId(profile.doctor_id) ? profile.doctor_id : undefined;
  if (!staff && !doctorId) {
    // Never substitute User.id or silently broaden the list query.
    return { visits: [], incomplete: patientIds.size > 0 };
  }
  const lookups = Array.from(patientIds, async patientId => {
    const rows = await listPatientVisits(patientId, doctorId, patientId === numericId ? 20 : 5, signal);
    if (rows.some(row => row?.patient_id !== patientId)) throw new Error('Visit patient mismatch');
    return rows;
  });
  if (numericId) {
    lookups.unshift(getVisit(numericId, signal).then(({ visit }) => {
      if (visit?.id !== numericId) throw new Error('Visit identity mismatch');
      return [visit];
    }, error => {
      if (error?.response?.status === 404) return [];
      throw error;
    }));
  }

  let incomplete = false;
  const visits = new Map<number, VisitCard>();
  const conflicts = new Set<number>();
  for (const result of await Promise.allSettled(lookups)) {
    if (result.status === 'rejected') {
      incomplete = true;
      continue;
    }
    for (const visit of result.value) {
      if (!validId(visit.id) || !validId(visit.patient_id)
          || typeof visit.status !== 'string'
          || [visit.notes, visit.patient_name, visit.patient_fio, visit.planned_date, visit.created_at]
            .some(value => value != null && typeof value !== 'string')
          || (visit.patient?.id != null && visit.patient.id !== visit.patient_id)
          || (doctorId !== undefined && visit.doctor_id != null && visit.doctor_id !== doctorId)) {
        incomplete = true;
        continue;
      }
      const prior = visits.get(visit.id);
      if (prior && prior.patient_id !== visit.patient_id) {
        incomplete = true;
        conflicts.add(visit.id);
        visits.delete(visit.id);
      } else if (!conflicts.has(visit.id)) {
        const { id, patient_id, status, created_at, planned_date, notes } = visit;
        visits.set(id, {
          id, patient_id, status, created_at, planned_date, notes,
          patient_name: visit.patient_name || visit.patient_fio,
        });
      }
    }
  }
  return { visits: [...visits.values()], incomplete };
}

export default function Search() {
  const [session, setSession] = useState(auth.getState);
  useEffect(() => auth.subscribe(setSession), []);
  const { profile } = session;
  if (!profile) return null;
  // A session or workspace change must also retire all pending result actions.
  const owner = JSON.stringify([profile.id, profile.role, profile.specialty, profile.doctor_id, profile.roles, profile.is_superuser]);
  return <SearchPage key={owner} profile={profile} />;
}

function SearchPage({ profile }: { profile: UserProfile }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [patients, setPatients] = useState<PatientCard[]>([]);
  const [visits, setVisits] = useState<VisitCard[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<'patients' | 'visits' | null>(null);
  const [activeTab, setActiveTab] = useState('all');
  const [searchPerformed, setSearchPerformed] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const resetResults = () => {
    request.current?.abort();
    setPatients([]);
    setVisits([]);
    setSearchPerformed(false);
    setActiveTab('all');
    setError(null);
    setLoading(false);
  };

  const performSearch = async () => {
    const value = query.trim();
    if (value.length < 2 || loading) return;
    resetResults();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const rows = await searchPatients(value, { signal });
      if (signal.aborted) return;
      const matched = rows.flatMap(row => {
        const id: unknown = row.id;
        return validId(id) ? [{ ...row, id }] : [];
      });
      if (rows.length && !matched.length) {
        setError('patients');
        return;
      }
      setPatients(matched);
      const numericId = /^[1-9]\d*$/.test(value) && validId(Number(value)) ? Number(value) : null;
      // /patients/?q= searches names, phones and documents, not Patient.id.
      // A denied or missing patient is not a failed independent visit lookup.
      const [result, exact] = await Promise.all([
        searchVisits(numericId, matched, profile, signal),
        numericId && !matched.some(patient => patient.id === numericId)
          ? getPatient(numericId, signal).then(
            patient => {
              const id: unknown = patient.id;
              return validId(id) && id === numericId ? { ...patient, id } : 'failed' as const;
            },
            error => [403, 404].includes(error?.response?.status) ? null : 'failed' as const,
          )
          : null,
      ]);
      if (signal.aborted) return;
      if (exact && exact !== 'failed') setPatients([exact, ...matched]);
      setVisits(result.visits);
      setSearchPerformed(true);
      if (exact === 'failed') setError('patients');
      else if (result.incomplete) setError('visits');
    } catch {
      if (!signal.aborted) setError('patients');
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  };

  const handleSearch = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void performSearch();
  };

  const resultProps = (type: 'patient' | 'visit', item: PatientCard | VisitCard, label: string) => {
    const target = destination(type, item, profile);
    if (!target) return { style: { ...styles.card, cursor: 'default' } };
    const open = () => {
      if (request.current && !request.current.signal.aborted && destination(type, item) === target) navigate(target);
    };
    return {
      role: 'button',
      'aria-label': label,
      tabIndex: 0,
      onClick: open,
      onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      },
      onMouseEnter: (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.transform = 'translateY(-2px)'; },
      onMouseLeave: (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.transform = 'translateY(0)'; },
      style: styles.card,
    };
  };

  // Get status badge color
  const getStatusColor = (status: string | undefined | null) => {
    const colors = {
      open: { bg: 'var(--mac-accent-bg)', color: 'var(--mac-accent)', label: t('misc.srch_status_open') },
      waiting: { bg: 'var(--mac-warning-bg)', color: 'var(--mac-warning)', label: t('misc.srch_status_waiting') },
      in_progress: { bg: 'var(--mac-warning-bg)', color: 'var(--mac-warning)', label: t('misc.srch_status_in_progress') },
      in_visit: { bg: 'var(--mac-success-bg)', color: 'var(--mac-success)', label: t('misc.srch_status_in_visit') },
      completed: { bg: 'var(--mac-success-bg)', color: 'var(--mac-success)', label: t('misc.srch_status_completed') },
      closed: { bg: 'var(--mac-bg-secondary)', color: 'var(--mac-text-secondary)', label: t('misc.srch_status_closed') },
      canceled: { bg: 'var(--mac-error-bg)', color: 'var(--mac-error)', label: t('misc.srch_status_canceled') },
      paid: { bg: 'var(--mac-success-bg)', color: 'var(--mac-success)', label: t('misc.srch_status_paid') },
    };
    return colors[status as keyof typeof colors] || { bg: 'var(--mac-bg-secondary)', color: 'var(--mac-text-secondary)', label: status || '—' };
  };

  // Format date
  const formatDate = (dateStr: string | undefined | null): string => {
    if (!dateStr) return '—';
    try {
      const d = new Date(dateStr);
      return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
    } catch {
      return dateStr;
    }
  };

  const patientNames = new Map<number, string>(patients.map(patient => [patient.id, patientName(patient)]));
  // Filtered results based on active tab
  const showPatients = activeTab === 'all' || activeTab === 'patients';
  const showVisits = activeTab === 'all' || activeTab === 'visits';
  const searchInputId = 'global-search-query';
  const searchHintId = 'global-search-query-hint';
  const isSearchDisabled = loading || query.trim().length < 2;

  return (
    <div style={styles.container}>
      {/* Header */}
      <div style={styles.header}>
        <h1 style={styles.title}>
          <span style={styles.icon}>🔍</span>
          {t('misc.srch_title')}
        </h1>
        <p style={styles.subtitle}>
          {t('misc.srch_subtitle')}
        </p>
      </div>

      {/* Search Form */}
      <form onSubmit={handleSearch} style={styles.searchForm}>
        <div style={styles.searchBox}>
          <label htmlFor={searchInputId} style={styles.visuallyHidden}>
            {t('misc.srch_label_search')}
          </label>
          <Input
            id={searchInputId}
            type="text"
            value={query}
            onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
              resetResults();
              setQuery(e.target.value);
            }}
            placeholder={t('misc.srch_input_placeholder')}
            style={styles.searchInput}
            aria-label={t('misc.srch_label_search')}
            aria-describedby={query.length > 0 && query.length < 2 ? searchHintId : undefined}
            autoFocus
          />
          <button
            type="submit"
            disabled={isSearchDisabled}
            aria-label={loading ? t('misc.srch_aria_search_in_progress') : t('misc.srch_aria_search_patients_visits')}
            aria-describedby={query.length > 0 && query.length < 2 ? searchHintId : undefined}
            style={{
              ...styles.searchButton,
              opacity: isSearchDisabled ? 0.6 : 1,
            }}
          >
            {loading ? (
              <span style={styles.spinner}>⏳</span>
            ) : (
              t('misc.srch_btn_search')
            )}
          </button>
        </div>
        {query.length > 0 && query.length < 2 && (
          <p id={searchHintId} style={styles.hint}>{t('misc.srch_hint_min_chars')}</p>
        )}
      </form>

      {/* Error Message */}
      {error && (
        <AppError
          title={t('misc.srch_error_title')}
          description={error === 'visits' ? t('misc.srch_visits_incomplete') : t('misc.srch_error_search_failed')}
          action={
            <Button
              type="button"
              onClick={() => void performSearch()}
              disabled={isSearchDisabled}
              loading={loading}
              size="small"
              variant="outline"
              aria-label={t('misc.srch_aria_retry_search')}>
              {t('misc.srch_btn_retry')}
            </Button>
          }
          style={styles.errorBox}
        />
      )}

      {/* Results Tabs */}
      {searchPerformed && (
        <div style={styles.tabs} role="group" aria-label={t('misc.srch_aria_filter_group')}>
          <button
            type="button"
            onClick={() => setActiveTab('all')}
            aria-pressed={activeTab === 'all'}
            aria-label={t('misc.srch_aria_show_all_results')}
            style={{
              ...styles.tab,
              ...(activeTab === 'all' ? styles.tabActive : {}),
            }}
          >
            {t('misc.srch_tab_all', { count: error ? '—' : patients.length + visits.length })}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('patients')}
            aria-pressed={activeTab === 'patients'}
            aria-label={t('misc.srch_aria_show_patients_only')}
            style={{
              ...styles.tab,
              ...(activeTab === 'patients' ? styles.tabActive : {}),
            }}
          >
            {t('misc.srch_tab_patients', { count: patients.length })}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('visits')}
            aria-pressed={activeTab === 'visits'}
            aria-label={t('misc.srch_aria_show_visits_only')}
            style={{
              ...styles.tab,
              ...(activeTab === 'visits' ? styles.tabActive : {}),
            }}
          >
            {t('misc.srch_tab_visits', { count: error ? '—' : visits.length })}
          </button>
        </div>
      )}

      {/* Results */}
      <div style={styles.results}>
        {/* Patients Section */}
        {showPatients && patients.length > 0 && (
          <div style={styles.section}>
            <h2 style={styles.sectionTitle}>
              <span style={styles.sectionIcon}>👤</span>
              {t('misc.srch_section_patients')}
              <span style={styles.count}>{patients.length}</span>
            </h2>
            <div style={styles.grid}>
              {patients.map(patient => {
                const card = resultProps('patient', patient,
                  t('misc.srch_aria_open_patient', { name: patientName(patient) || `#${patient.id}` }));
                return (
                <div key={patient.id} {...card}>
                  <div style={styles.cardHeader}>
                    <span style={styles.patientId}>#{patient.id}</span>
                    {card.onClick ? <span style={styles.cardArrow}>→</span> : <span>{t('misc.gsb_unavailable')}</span>}
                  </div>
                  <div style={styles.patientName}>
                    {patient.last_name} {patient.first_name} {patient.middle_name || ''}
                  </div>
                  <div style={styles.patientInfo}>
                    {patient.phone && (
                      <span style={styles.infoItem}>
                        📞 {patient.phone}
                      </span>
                    )}
                    {patient.birth_date && (
                      <span style={styles.infoItem}>
                        🎂 {formatDate(patient.birth_date)}
                      </span>
                    )}
                  </div>
                </div>
              );})}
            </div>
          </div>
        )}

        {/* Visits Section */}
        {showVisits && visits.length > 0 && (
          <div style={styles.section}>
            <h2 style={styles.sectionTitle}>
              <span style={styles.sectionIcon}>📋</span>
              {t('misc.srch_section_visits')}
              <span style={styles.count}>{visits.length}</span>
            </h2>
            <div style={styles.grid}>
              {visits.map(visit => {
                const statusInfo = getStatusColor(visit.status);
                const visitDate = formatRegistrarDate(visit.planned_date);
                const createdDate = formatRegistrarDate(visit.created_at);
                const visitPatientName = patientNames.get(visit.patient_id)
                  || visit.patient_name
                  || t('misc.srch_visit_patient_fallback', { patientId: visit.patient_id });
                const card = resultProps('visit', visit,
                  t('misc.srch_aria_open_visit', { visitId: visit.id, patientName: visitPatientName }));
                return (
                  <div key={visit.id} {...card}>
                    <div style={styles.cardHeader}>
                      <span style={styles.visitId}>{t('misc.srch_visit_id', { visitId: visit.id })}</span>
                      {card.onClick ? <span style={styles.cardArrow}>→</span> : <span>{t('misc.gsb_unavailable')}</span>}
                    </div>
                    <div style={styles.visitPatient}>
                      {visitPatientName}
                    </div>
                    <div style={styles.visitMeta}>
                      <span
                        style={{
                          ...styles.statusBadge,
                          backgroundColor: statusInfo.bg,
                          color: statusInfo.color,
                        }}
                      >
                        {statusInfo.label}
                      </span>
                      <span style={styles.visitDate}>
                        📅 {visitDate || (createdDate ? `${t('misc.ue_field_created_at')}: ${createdDate}` : '—')}
                      </span>
                    </div>
                    {visit.notes && (
                      <div style={styles.visitNotes}>
                        💬 {visit.notes.substring(0, 50)}{visit.notes.length > 50 ? '...' : ''}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* No Results */}
        {searchPerformed && !error && !loading && patients.length === 0 && visits.length === 0 && (
          <AppEmpty
            title={t('misc.srch_no_results_title')}
            description={t('misc.srch_no_results_description')}
            style={styles.noResults}
          />
        )}

        {/* Initial State */}
        {!searchPerformed && !error && !loading && (
          <AppEmpty
            title={t('misc.srch_initial_title')}
            description={t('misc.srch_initial_description')}
            action={
              <div style={styles.tips}>
                <div style={styles.tip}>
                  <strong>{t('misc.srch_examples_title')}</strong>
                </div>
                <div style={styles.tip}>{t('misc.srch_example_name')}</div>
                <div style={styles.tip}>{t('misc.srch_example_phone')}</div>
                <div style={styles.tip}>{t('misc.srch_example_id')}</div>
              </div>
            }
            style={styles.initialState}
          />
        )}
      </div>
    </div >
  );
}

// Styles
const styles: Record<string, CSSProperties> = {
  container: {
    maxWidth: 1200,
    margin: '0 auto',
    padding: 'var(--mac-spacing-6)',
    minHeight: '100vh',
    background: 'var(--mac-bg-secondary)',
  },
  header: {
    textAlign: 'center',
    marginBottom: 32,
  },
  title: {
    fontSize: 32,
    fontWeight: 'var(--mac-font-weight-bold)',
    color: 'var(--mac-text-primary)',
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  icon: {
    fontSize: 36,
  },
  subtitle: {
    fontSize: 16,
    color: 'var(--mac-text-secondary)',
    marginTop: 8,
  },
  searchForm: {
    marginBottom: 24,
  },
  searchBox: {
    display: 'flex',
    gap: 12,
    maxWidth: 800,
    margin: '0 auto',
  },
  visuallyHidden: {
    position: 'absolute',
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    border: 0,
  },
  searchInput: {
    flex: 1,
    padding: '16px 20px',
    fontSize: 16,
    border: '2px solid var(--mac-border)',
    borderRadius: 12,
    outline: 'none',
    transition: 'all 0.2s',
    backgroundColor: 'var(--mac-bg-primary)',
    boxShadow: 'var(--mac-shadow-sm)',
  },
  searchButton: {
    padding: '16px 32px',
    fontSize: 16,
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-bg-primary)',
    background: 'var(--mac-accent-blue)',
    border: 'none',
    borderRadius: 12,
    cursor: 'pointer',
    transition: 'all 0.2s',
    boxShadow: '0 4px 6px -1px color-mix(in srgb, var(--mac-accent-blue) 40%, transparent)',
  },
  spinner: {
    animation: 'spin 1s linear infinite',
  },
  hint: {
    textAlign: 'center',
    color: 'var(--mac-text-tertiary)',
    fontSize: 14,
    marginTop: 8,
  },
  errorBox: {
    maxWidth: 800,
    margin: '0 auto 24px',
    padding: '16px 20px',
    backgroundColor: 'var(--mac-error-bg)',
    color: 'var(--mac-error)',
    borderRadius: 12,
    border: '1px solid var(--mac-error-border, color-mix(in srgb, var(--mac-error), transparent 70%))',
  },
  tabs: {
    display: 'flex',
    gap: 8,
    justifyContent: 'center',
    marginBottom: 24,
    flexWrap: 'wrap',
  },
  tab: {
    padding: '10px 20px',
    fontSize: 14,
    fontWeight: 'var(--mac-font-weight-medium)',
    color: 'var(--mac-text-secondary)',
    backgroundColor: 'var(--mac-bg-primary)',
    border: '1px solid var(--mac-border)',
    borderRadius: 8,
    cursor: 'pointer',
    transition: 'all 0.2s',
  },
  tabActive: {
    color: 'var(--mac-bg-primary)',
    backgroundColor: 'var(--mac-accent-blue, #3b82f6)',
    borderColor: 'var(--mac-accent-blue, #3b82f6)',
  },
  results: {
    maxWidth: 1000,
    margin: '0 auto',
  },
  section: {
    marginBottom: 32,
  },
  sectionTitle: {
    fontSize: 20,
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-text-primary)',
    marginBottom: 16,
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },
  sectionIcon: {
    fontSize: 24,
  },
  count: {
    fontSize: 14,
    fontWeight: 'var(--mac-font-weight-medium)',
    color: 'var(--mac-text-secondary)',
    backgroundColor: 'var(--mac-bg-tertiary)',
    padding: '4px 10px',
    borderRadius: 12,
    marginLeft: 8,
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
    gap: 16,
  },
  card: {
    padding: 20,
    backgroundColor: 'var(--mac-bg-primary)',
    borderRadius: 12,
    border: '1px solid var(--mac-border)',
    cursor: 'pointer',
    transition: 'all 0.2s',
    boxShadow: 'var(--mac-shadow-sm)',
  },
  cardHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  patientId: {
    fontSize: 12,
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-accent-blue, #3b82f6)',
    backgroundColor: 'var(--mac-accent-bg)',
    padding: 'var(--mac-spacing-1) var(--mac-spacing-2)',
    borderRadius: 6,
  },
  visitId: {
    fontSize: 12,
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-accent-purple)',
    backgroundColor: 'color-mix(in srgb, var(--mac-accent-purple) 9%, var(--mac-bg-primary))',
    padding: 'var(--mac-spacing-1) var(--mac-spacing-2)',
    borderRadius: 6,
  },
  cardArrow: {
    fontSize: 16,
    color: 'var(--mac-text-tertiary)',
    transition: 'transform 0.2s',
  },
  patientName: {
    fontSize: 16,
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-text-primary)',
    marginBottom: 8,
  },
  patientInfo: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 12,
  },
  infoItem: {
    fontSize: 13,
    color: 'var(--mac-text-secondary)',
  },
  visitPatient: {
    fontSize: 15,
    fontWeight: 'var(--mac-font-weight-medium)',
    color: 'var(--mac-text-primary)',
    marginBottom: 10,
  },
  visitMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
  },
  statusBadge: {
    fontSize: 12,
    fontWeight: 'var(--mac-font-weight-medium)',
    padding: '4px 10px',
    borderRadius: 6,
  },
  visitDate: {
    fontSize: 13,
    color: 'var(--mac-text-secondary)',
  },
  visitNotes: {
    fontSize: 13,
    color: 'var(--mac-text-secondary)',
    marginTop: 8,
    fontStyle: 'italic',
  },
  noResults: {
    textAlign: 'center',
    padding: '60px 20px',
  },
  noResultsIcon: {
    fontSize: 48,
    marginBottom: 16,
    opacity: 0.5,
  },
  noResultsText: {
    fontSize: 20,
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-text-secondary)',
    marginBottom: 8,
  },
  noResultsHint: {
    fontSize: 14,
    color: 'var(--mac-text-tertiary)',
  },
  initialState: {
    textAlign: 'center',
    padding: '60px 20px',
  },
  initialIcon: {
    fontSize: 48,
    marginBottom: 16,
  },
  initialText: {
    fontSize: 20,
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-text-secondary)',
    marginBottom: 8,
  },
  initialHint: {
    fontSize: 14,
    color: 'var(--mac-text-tertiary)',
    marginBottom: 24,
  },
  tips: {
    display: 'inline-block',
    textAlign: 'left',
    backgroundColor: 'var(--mac-bg-secondary)',
    padding: 'var(--mac-spacing-4) var(--mac-spacing-6)',
    borderRadius: 12,
    border: '1px solid var(--mac-border)',
  },
  tip: {
    fontSize: 14,
    color: 'var(--mac-text-secondary)',
    marginBottom: 4,
  },
};

import { VisitIdentity } from '../common/VisitIdentity';
import { useTranslation } from '../../i18n/useTranslation';
/**
 * DentalVisitScreen — Phase 4+ minimalist visit screen for dentistry.
 *
 * Goal: 3 клика от очереди до закрытого визита.
 *   1. Очередь → клик на пациента → открывается этот экран
 *   2. Врач пишет 1-2 строки анамнеза
 *   3. Кликает на зуб в схеме → ToothModal → сохранение
 *   4. "Завершить визит" → confirm (C1) + critical diagnosis check (C3)
 *
 * Layout:
 *   ┌─────────────────────────────────────────────────┐
 *   │  Пациент: ...           [Завершить визит]       │
 *   ├─────────────────────────────────────────────────┤
 *   │  Жалобы/Анамнез (1-2 строки, всегда виден)      │
 *   ├─────────────────────────────────────────────────┤
 *   │  Схема зубов (TeethChart) — всегда виден        │
 *   │  Клик на зуб → ToothModal                       │
 *   ├─────────────────────────────────────────────────┤
 *   │  ▸ Дополнительно (свернуто: Гигиена/Пародонт/   │
 *   │    Прикус/Рентген) — разворачивается по желанию │
 *   ├─────────────────────────────────────────────────┤
 *   │  История визитов пациента (read-only)           │
 *   └─────────────────────────────────────────────────┘
 *
 * Все данные persist в EMR v2 через POST /v2/emr/{visitId}.
 * Поле specialty_data.tooth_status[toothNumber] обновляется через ToothModal.
 * Поля anamnesis_morbi / examination / diagnosis сохраняются через saveEMR().
 *
 * AI integration (исправление главной проблемы эффективности):
 *   - ICD-10 suggestion по жалобе → записывает код в visitPayload.icd10
 *   - Встроен в экран, не отдельная вкладка
 */

import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { useLabDirtyGuard } from '../laboratory/LabDirtyGuardContext';
import { isRejectedEMRWrite } from '../emr-v2/emrWriteResult';
import {
  Button, Card, Badge, Input, Textarea, Label,
  Dialog, DialogTitle, DialogContent, DialogActions,
  Typography, Box, Alert, Skeleton,
} from '../ui/macos';
import {
  ArrowLeft, Stethoscope, CheckCircle, ChevronDown, ChevronUp,
  Brain, Plus, Trash2,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import LabResultsSection from '../emr-v2/sections/LabResultsSection';
import { EMRVisitReview } from '../emr-v2/EMRVisitReview';
import '../emr-v2/workspace/EMRWorkspace.css';
import logger from '../../utils/logger';
import { normalizeVisitProtocolRecord } from './VisitProtocol';
import notify from '../../services/notify';
import TeethChart from '../dental/TeethChart';
import ToothModal from '../dental/ToothModal';
import {
  TOOTH_STATUS_LABELS,
  TOOTH_STATUS_COLORS,
  getToothName,
} from '../dental/dentalConstants';
import AIAssistant from '../ai/AIAssistant';

// =============================================================================
// Helpers
// =============================================================================

const EMPTY_EMR_DATA = {
  complaints: '',
  anamnesis_morbi: '',
  examination: '',
  diagnosis: '',
  icd10_code: '',
  specialty: 'dentistry',
  specialty_data: {
    tooth_status: {},
    hygiene_indices: {},
    periodontal_pockets: {},
    measurements: {},
    radiographs: {},
    visit_protocol: {},
  },
  recommendations: '',
  notes: '',
};

const loadExistingEMR = async (visitId: string | number) => {
  if (!visitId) return null;
  const response = await apiClient.get(`/v2/emr/${visitId}`, {
    silent: true,
    validateStatus: (status: number) => status === 404 || (status >= 200 && status < 300),
  } as Record<string, unknown>);
  if (response.status === 404) return null;
  // DENTIDENT-FE-001 (audit 3892): keep the canonical patient/visit identity
  // fields of the response so the editor can fail closed on a mismatch.
  // DENTVISIT-FE-001 (audit 3892): keep the record status so a signed EMR
  // renders read-only instead of failing opaquely at autosave time.
  return response.data as {
    data?: Record<string, unknown>;
    row_version?: number;
    patient_id?: string | number;
    visit_id?: string | number;
    status?: string;
  };
};

const saveEMR = async (
  visitId: string | number,
  patientId: string | number | null,
  data: typeof EMPTY_EMR_DATA,
  rowVersion: number,
  isDraft = true,
) => {
  const response = await apiClient.post(`/v2/emr/${visitId}`, {
    data,
    row_version: rowVersion,
    is_draft: isDraft,
  });
  const ack = response.data as {
    row_version?: unknown; patient_id?: unknown; visit_id?: unknown; finalized?: boolean;
  };
  if (isRejectedEMRWrite(ack) || ack.finalized === true ||
      (ack.visit_id != null && String(ack.visit_id) !== String(visitId)) ||
      (ack.patient_id != null && patientId != null && String(ack.patient_id) !== String(patientId)) ||
      typeof ack.row_version !== 'number' || !Number.isInteger(ack.row_version)) {
    throw new Error('EMR draft save was not acknowledged');
  }
  return ack.row_version;
};

const isSameVisit = (left: string | number | null | undefined, right: string | number | null | undefined) =>
  left !== null && left !== undefined && right !== null && right !== undefined && String(left) === String(right);

// A stale queue selection can pair the same visit number with a different patient.
// Normalize numeric and string IDs just as isSameVisit does.
const dentalDraftKey = (visit: string | number, owner: string | number | null) =>
  JSON.stringify([String(visit), owner === null ? null : String(owner)]);

// DENTDIAG-FE-001 (audit 3892): the canonical EMR contract allows a
// structured diagnosis object {main, icd10_code, secondary[]} in data.diagnosis.
type StructuredDiagnosis = { main?: unknown; icd10_code?: unknown; secondary?: unknown; [k: string]: unknown };

const isStructuredDiagnosis = (value: unknown): value is StructuredDiagnosis =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const diagnosisMainText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (isStructuredDiagnosis(value) && typeof value.main === 'string') return value.main;
  return '';
};

const getHttpStatus = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const response = (error as { response?: { status?: unknown } }).response;
  return typeof response?.status === 'number' ? response.status : undefined;
};

// Both final states require the versioned amendment path, including repeat corrections.
const isFinalRecord = (status: string | null | undefined): boolean =>
  ['signed', 'amended'].includes(String(status ?? '').trim().toLowerCase());

const isAmendedRecord = (status: string | null | undefined): boolean =>
  String(status ?? '').trim().toLowerCase() === 'amended';

// A final EMR and an active queue entry have independent lifecycles. Only the
// dentist's current queue can authorize completion of an already signed chart.
const getCompletableEntryId = async (visitId: string | number, patientId: string | number) => {
  const response = await apiClient.get('/doctor/dentistry/queue/today', { silent: true } as Record<string, unknown>);
  const queue = response.data as { doctor?: { id?: number }; entries?: {
    id: number; patient_id: number; visit_id: number; status: string; can_complete: boolean; available_actions?: string[];
  }[] };
  if (!queue?.doctor?.id || !Array.isArray(queue.entries)) return null;
  const matches = queue.entries.filter(entry =>
    entry && isSameVisit(entry.patient_id, patientId) && isSameVisit(entry.visit_id, visitId)
    && (entry.status === 'in_progress' || entry.status === 'diagnostics'));
  const entry = matches[0];
  if (matches.length !== 1 || !Number.isSafeInteger(entry.id) || entry.id <= 0 || entry.can_complete !== true
    || (entry.available_actions !== undefined && (!Array.isArray(entry.available_actions) || !entry.available_actions.includes('complete')))) return null;
  return entry.id;
};

// =============================================================================
// Sub-components
// =============================================================================

interface PatientHeaderProps {
  patient: Record<string, unknown> | null;
  onCompleteVisit: () => void | Promise<void>;
  onBackToQueue?: () => void | Promise<void>;
  backDisabled?: boolean;
  loading?: boolean;
  // Completion of a locked chart requires a separate queue authorization.
  completeDisabled?: boolean;
  statusBadge?: string | null;
}

const PatientHeader = ({ patient, onCompleteVisit, onBackToQueue, backDisabled, loading, completeDisabled, statusBadge }: PatientHeaderProps) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  const person = patient?.patient as Record<string, unknown> | undefined;
  const patientName = patient?.patient_name || person?.full_name || patient?.name;
  const phone = person?.phone || patient?.phone;
  const patientId = person?.id ?? patient?.patient_id;
  const age = person?.age ?? patient?.age;
  const visitId = patient?.visit_id;

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 16,
        flexWrap: 'wrap',
        padding: '16px 20px',
        borderBottom: '1px solid var(--mac-border)',
      }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
        <Stethoscope size={24} aria-hidden="true" style={{ color: 'var(--mac-accent-blue)' }} />
        <VisitIdentity
          name={typeof patientName === 'string' ? patientName : undefined}
          patientId={typeof patientId === 'number' || typeof patientId === 'string' ? patientId : null}
          phone={typeof phone === 'string' ? phone : null}
          age={typeof age === 'number' ? age : null}
          visitId={typeof visitId === 'number' || typeof visitId === 'string' ? visitId : null}
          specialty="dentistry"
        />
      </div>
      <div className="dental-flex dental-gap-12" style={{ flexWrap: 'wrap' }}>
        {statusBadge && (
          <Badge variant="primary" size="small">{statusBadge}</Badge>
        )}
        {onBackToQueue && (
          <Button
            variant="outline"
            onClick={() => { void onBackToQueue(); }}
            disabled={backDisabled}
            aria-label={t('doctor.tab_queue')}>
            <ArrowLeft size={16} aria-hidden="true" />
            {t('doctor.tab_queue')}
          </Button>
        )}
        <Button
          variant="primary"
          onClick={() => { void onCompleteVisit(); }}
          disabled={loading || completeDisabled}
          aria-label={t('dental.dental_dvs_aria_complete')}>
          <CheckCircle size={16} style={{ marginRight: 6 }} aria-hidden="true" />
          {loading ? t('dental.dental_dvs_saving') : t('dental.dental_dvs_complete_visit')}
        </Button>
      </div>
    </div>
  );
};


interface AnamnesisSectionProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

const AnamnesisSection = ({ value, onChange, disabled }: AnamnesisSectionProps) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  return (
    <div style={{ marginBottom: 16 }}>
      <Label htmlFor="dental-anamnesis" style={{ display: 'block', marginBottom: 6 }}>
        {t('dental.dental_dvs_anamnesis_label')}
      </Label>
      <Textarea
        id="dental-anamnesis"
        aria-label={t('dental.dental_dvs_anamnesis_aria')}
        value={value}
        onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onChange(e.target.value)}
        placeholder={t('dental.dental_dvs_anamnesis_placeholder')}
        minRows={2}
        disabled={disabled}
        style={{ width: '100%', boxSizing: 'border-box' }}
      />
      <Typography variant="caption" color="textSecondary" style={{ marginTop: 4, display: 'block' }}>
        {t('dental.dental_dvs_anamnesis_hint')}
      </Typography>
    </div>
  );
};


interface ToothSummaryProps {
  toothStatus?: Record<string, unknown> | null;
}

const ToothSummary = ({ toothStatus }: ToothSummaryProps) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  const teeth = Object.entries(toothStatus || {});
  if (teeth.length === 0) {
    return (
      <Typography variant="body2" color="textSecondary" style={{ fontStyle: 'italic' }}>
        {t('dental.dental_dvs_no_teeth')}
      </Typography>
    );
  }

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
      {teeth.map(([toothNum, data]: [string, any]) => {
        const status = (data?.status || 'healthy') as keyof typeof TOOTH_STATUS_LABELS | string;
        const label = (TOOTH_STATUS_LABELS as Record<string, string>)[status] || status;
        const color = (TOOTH_STATUS_COLORS as Record<string, string>)[status] || 'var(--mac-text-tertiary)';
        const procedures: Array<{ name?: string } | Record<string, unknown>> =
          Array.isArray(data?.procedures) ? data.procedures : [];
        return (
          <Badge
            key={toothNum}
            variant="default"
            style={{
              backgroundColor: color + '20',
              color,
              border: `1px solid ${color}`,
              padding: '4px 8px',
              fontSize: 12,
            }}
            title={`${t('dental.dental_dvs_tooth_label')} ${toothNum} — ${getToothName(toothNum)}: ${label}${procedures.length > 0 ? ` (${procedures.map((p: { name?: string } | Record<string, unknown>) => (p as { name?: string }).name).join(', ')})` : ''}`}>
            {toothNum}: {label}
            {procedures.length > 0 && ` · ${procedures.length}℅`}
          </Badge>
        );
      })}
    </div>
  );
};


interface DiagnosisSectionProps {
  diagnosis: string;
  icd10: string;
  onDiagnosisChange: (value: string) => void;
  onIcd10Change: (value: string) => void;
  onAISuggestion: () => void;
  disabled?: boolean;
}

const DiagnosisSection = ({ diagnosis, icd10, onDiagnosisChange, onIcd10Change, onAISuggestion, disabled }: DiagnosisSectionProps) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 200px', gap: 12, marginBottom: 16 }}>
      <div>
        <Label htmlFor="dental-diagnosis" style={{ display: 'block', marginBottom: 6 }}>
          {t('dental.dental_dvs_diagnosis_label')}
        </Label>
        <Input
          id="dental-diagnosis"
          aria-label={t('dental.dental_dvs_diagnosis_aria')}
          value={diagnosis}
          onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onDiagnosisChange(e.target.value)}
          placeholder={t('dental.dental_dvs_diagnosis_placeholder')}
          disabled={disabled}
          style={{ width: '100%', boxSizing: 'border-box' }}
        />
      </div>
      <div>
        <Label htmlFor="dental-icd10" style={{ display: 'block', marginBottom: 6 }}>
          {t('dental.dental_dvs_icd10_label')}
        </Label>
        <Input
          id="dental-icd10"
          aria-label={t('dental.dental_dvs_icd10_aria')}
          value={icd10}
          onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onIcd10Change(e.target.value)}
          placeholder="K02.1"
          disabled={disabled}
          style={{ width: '100%', boxSizing: 'border-box' }}
        />
      </div>
      <div style={{ gridColumn: '1 / -1' }}>
        <Button
          variant="outline"
          size="small"
          onClick={() => document.getElementById('dental-ai-suggest-icd10')?.click()}
          disabled={disabled}
          aria-label={t('dental.dental_dvs_aria_ai_icd10')}>
          <Brain size={14} style={{ marginRight: 6 }} aria-hidden="true" />
          {t('dental.dental_dvs_ai_btn')}
        </Button>
        <button
          id="dental-ai-suggest-icd10"
          style={{ display: 'none' }}
          onClick={onAISuggestion}
          aria-hidden="true"
          aria-label="AI suggest ICD-10 trigger"
          tabIndex={-1}
        />
      </div>
    </div>
  );
};


interface CollapsibleExtrasProps {
  hygieneIndices: Record<string, unknown>;
  onHygieneChange: (key: string, value: string | number) => void;
  disabled?: boolean;
}

const CollapsibleExtras = ({ hygieneIndices, onHygieneChange, disabled }: CollapsibleExtrasProps) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  const [open, setOpen] = useState(false);

  return (
    <div style={{ marginBottom: 16, border: '1px solid var(--mac-border)', borderRadius: 8 }}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={t('dental.dental_dvs_aria_extras')}
        style={{
          width: '100%',
          padding: '10px 14px',
          background: 'transparent',
          border: 'none',
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          color: 'var(--mac-text-primary)',
          fontSize: 14,
          fontWeight: 500,
        }}>
        <span>{t('dental.dental_dvs_extras_label')}</span>
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>
      {open && (
        <div style={{ padding: '0 14px 14px' }}>
          <Typography variant="caption" color="textSecondary" style={{ display: 'block', marginBottom: 8 }}>
            {t('dental.dental_dvs_extras_hint')}
          </Typography>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
            <div>
              <Label htmlFor="dental-ohis" style={{ display: 'block', marginBottom: 4 }}>OHIS</Label>
              <Input
                id="dental-ohis"
                type="number"
                aria-label={t('dental.dental_dvs_aria_ohis')}
                value={String(hygieneIndices?.ohis ?? '')}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onHygieneChange('ohis', e.target.value)}
                placeholder="0.0 - 6.0"
                disabled={disabled}
                style={{ width: '100%', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <Label htmlFor="dental-pli" style={{ display: 'block', marginBottom: 4 }}>PLI</Label>
              <Input
                id="dental-pli"
                type="number"
                aria-label={t('dental.dental_dvs_aria_pli')}
                value={String(hygieneIndices?.pli ?? '')}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onHygieneChange('pli', e.target.value)}
                placeholder="0.0 - 3.0"
                disabled={disabled}
                style={{ width: '100%', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <Label htmlFor="dental-cpi" style={{ display: 'block', marginBottom: 4 }}>CPI</Label>
              <Input
                id="dental-cpi"
                type="number"
                aria-label={t('dental.dental_dvs_aria_cpi')}
                value={String(hygieneIndices?.cpi ?? '')}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onHygieneChange('cpi', e.target.value)}
                placeholder="0 - 4"
                disabled={disabled}
                style={{ width: '100%', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <Label htmlFor="dental-bleeding" style={{ display: 'block', marginBottom: 4 }}>{t('dental.dental_dvs_bleeding_label')}</Label>
              <Input
                id="dental-bleeding"
                type="number"
                aria-label={t('dental.dental_dvs_aria_bleeding')}
                value={String(hygieneIndices?.bleeding ?? '')}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onHygieneChange('bleeding', e.target.value)}
                placeholder="0 - 100"
                disabled={disabled}
                style={{ width: '100%', boxSizing: 'border-box' }}
              />
            </div>
          </div>
          <Typography variant="caption" color="textSecondary" style={{ display: 'block', marginTop: 10 }}>
            {t('dental.dental_dvs_extras_footer')}
          </Typography>
        </div>
      )}
    </div>
  );
};


type VisitProtocolRecord = Record<string, unknown>;
type VisitProtocolUpdater = (current: VisitProtocolRecord) => VisitProtocolRecord;
type VisitProtocolUpdate = (update: VisitProtocolUpdater) => void;

const VisitProtocolSections = ({
  value,
  onUpdate,
  disabled,
}: {
  value: VisitProtocolRecord;
  onUpdate: VisitProtocolUpdate;
  disabled?: boolean;
}) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  const entries = (field: string) => Array.isArray(value[field])
    ? (value[field] as unknown[]).map(normalizeVisitProtocolRecord)
    : [];
  const updateField = (field: string, nextValue: unknown) => {
    onUpdate((current) => ({ ...current, [field]: nextValue }));
  };
  const updateArrayItem = (field: string, index: number, patch: VisitProtocolRecord) => {
    onUpdate((current) => {
      const currentItems = Array.isArray(current[field])
        ? current[field] as unknown[]
        : [];
      return {
        ...current,
        [field]: currentItems.map((item, itemIndex) => itemIndex === index
          ? { ...normalizeVisitProtocolRecord(item), ...patch }
          : item),
      };
    });
  };
  const addArrayItem = (field: string, item: VisitProtocolRecord) => {
    onUpdate((current) => ({
      ...current,
      [field]: [...(Array.isArray(current[field]) ? current[field] as unknown[] : []), item],
    }));
  };
  const removeArrayItem = (field: string, index: number) => {
    onUpdate((current) => {
      const currentItems = Array.isArray(current[field])
        ? current[field] as unknown[]
        : [];
      return { ...current, [field]: currentItems.filter((_, itemIndex) => itemIndex !== index) };
    });
  };
  const inputValue = (item: VisitProtocolRecord, field: string) => String(item[field] ?? '');
  const procedures = entries('procedures');
  const materials = entries('materials');
  const anesthesia = entries('anesthesia');
  const radiographs = entries('radiographs');
  const prescriptions = entries('prescriptions');
  const nextVisit = normalizeVisitProtocolRecord(value.nextVisit);

  return (
    <section className="dental-flex-col dental-gap-12" aria-labelledby="dental-visit-protocol-title">
      <div>
        <h3 id="dental-visit-protocol-title" className="dental-text-primary">
          {t('dental.dental_panel_visits_title')}
        </h3>
      </div>

      <details>
        <summary>{t('dental.dental_vp_tab_procedures')}</summary>
        <p className="dental-text-desc dental-text-secondary">{t('dental.dental_vp_proc_subtitle')}</p>
        <div className="dental-flex-col dental-gap-12">
          {procedures.map((procedure, index) => (
            <div className="dental-flex-col dental-gap-12" key={`procedure-${index}`}>
              <Input
                aria-label={`${t('dental.dental_vp_proc_label_name')} ${index + 1}`}
                value={inputValue(procedure, 'name')}
                onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('procedures', index, { name: event.target.value })}
                disabled={disabled}
              />
              <Input
                type="time"
                aria-label={t('dental.dental_vp_proc_aria_start', { index: index + 1 })}
                value={inputValue(procedure, 'startTime')}
                onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('procedures', index, { startTime: event.target.value })}
                disabled={disabled}
              />
              <Input
                type="time"
                aria-label={t('dental.dental_vp_proc_aria_end', { index: index + 1 })}
                value={inputValue(procedure, 'endTime')}
                onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('procedures', index, { endTime: event.target.value })}
                disabled={disabled}
              />
              <Input
                aria-label={t('dental.dental_vp_proc_aria_teeth', { index: index + 1 })}
                value={inputValue(procedure, 'teeth')}
                placeholder={t('dental.dental_vp_proc_ph_teeth')}
                onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('procedures', index, { teeth: event.target.value })}
                disabled={disabled}
              />
              <Textarea
                aria-label={t('dental.dental_vp_proc_aria_desc', { index: index + 1 })}
                value={inputValue(procedure, 'description')}
                placeholder={t('dental.dental_vp_proc_ph_desc')}
                onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('procedures', index, { description: event.target.value })}
                disabled={disabled}
              />
              <label className="dental-flex dental-gap-12">
                <input
                  type="checkbox"
                  aria-label={t('dental.dental_vp_proc_aria_completed', { index: index + 1 })}
                  checked={Boolean(procedure.completed)}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => updateArrayItem('procedures', index, { completed: event.target.checked })}
                  disabled={disabled}
                />
                {t('dental.dental_vp_proc_chk_completed')}
              </label>
              <label className="dental-flex dental-gap-12">
                <input
                  type="checkbox"
                  aria-label={t('dental.dental_vp_proc_aria_complications', { index: index + 1 })}
                  checked={Boolean(procedure.complications)}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => updateArrayItem('procedures', index, { complications: event.target.checked })}
                  disabled={disabled}
                />
                {t('dental.dental_vp_proc_chk_complications')}
              </label>
              <Button variant="outline" size="small" onClick={() => removeArrayItem('procedures', index)} disabled={disabled}>
                <Trash2 size={14} aria-hidden="true" />
                {t('dental.dental_vp_proc_aria_remove', { index: index + 1 })}
              </Button>
            </div>
          ))}
          <Button variant="outline" size="small" onClick={() => addArrayItem('procedures', { name: '', teeth: '', description: '' })} disabled={disabled}>
            <Plus size={14} aria-hidden="true" />
            {t('dental.dental_vp_proc_btn_add')}
          </Button>
        </div>
      </details>

      <details>
        <summary>{t('dental.dental_vp_tab_materials')}</summary>
        <p className="dental-text-desc dental-text-secondary">{t('dental.dental_vp_mat_subtitle')}</p>
        <div className="dental-flex-col dental-gap-12">
          {materials.map((material, index) => (
            <div className="dental-flex-col dental-gap-12" key={`material-${index}`}>
              <Input aria-label={t('dental.dental_vp_mat_aria_name', { index: index + 1 })} value={inputValue(material, 'name')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('materials', index, { name: event.target.value })} disabled={disabled} />
              <Input aria-label={t('dental.dental_vp_mat_aria_quantity', { index: index + 1 })} value={inputValue(material, 'quantity')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('materials', index, { quantity: event.target.value })} disabled={disabled} />
              <Input aria-label={t('dental.dental_vp_mat_aria_batch', { index: index + 1 })} value={inputValue(material, 'batch')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('materials', index, { batch: event.target.value })} disabled={disabled} />
              <Textarea aria-label={t('dental.dental_vp_mat_aria_notes', { index: index + 1 })} value={inputValue(material, 'notes')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('materials', index, { notes: event.target.value })} disabled={disabled} />
              <Button variant="outline" size="small" onClick={() => removeArrayItem('materials', index)} disabled={disabled}>
                <Trash2 size={14} aria-hidden="true" />
                {t('dental.dental_vp_mat_aria_remove', { index: index + 1 })}
              </Button>
            </div>
          ))}
          <Button variant="outline" size="small" onClick={() => addArrayItem('materials', { name: '', quantity: '', batch: '', notes: '' })} disabled={disabled}>
            <Plus size={14} aria-hidden="true" />
            {t('dental.dental_vp_mat_btn_add')}
          </Button>
        </div>
      </details>

      <details>
        <summary>{t('dental.dental_vp_tab_anesthesia')}</summary>
        <p className="dental-text-desc dental-text-secondary">{t('dental.dental_vp_anes_subtitle')}</p>
        <div className="dental-flex-col dental-gap-12">
          {anesthesia.map((item, index) => (
            <div className="dental-flex-col dental-gap-12" key={`anesthesia-${index}`}>
              <Input aria-label={t('dental.dental_vp_anes_aria_drug', { index: index + 1 })} value={inputValue(item, 'drug')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('anesthesia', index, { drug: event.target.value })} disabled={disabled} />
              <Input aria-label={t('dental.dental_vp_anes_aria_dose', { index: index + 1 })} value={inputValue(item, 'dose')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('anesthesia', index, { dose: event.target.value })} disabled={disabled} />
              <Input aria-label={t('dental.dental_vp_anes_label_method')} value={inputValue(item, 'method')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('anesthesia', index, { method: event.target.value })} disabled={disabled} />
              <Input aria-label={t('dental.dental_vp_anes_aria_area', { index: index + 1 })} value={inputValue(item, 'area')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('anesthesia', index, { area: event.target.value })} disabled={disabled} />
              <label className="dental-flex dental-gap-12">
                <input
                  type="checkbox"
                  aria-label={t('dental.dental_vp_anes_aria_effective', { index: index + 1 })}
                  checked={Boolean(item.effective)}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => updateArrayItem('anesthesia', index, { effective: event.target.checked })}
                  disabled={disabled}
                />
                {t('dental.dental_vp_anes_chk_effective')}
              </label>
              <label className="dental-flex dental-gap-12">
                <input
                  type="checkbox"
                  aria-label={t('dental.dental_vp_anes_aria_complications', { index: index + 1 })}
                  checked={Boolean(item.complications)}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => updateArrayItem('anesthesia', index, { complications: event.target.checked })}
                  disabled={disabled}
                />
                {t('dental.dental_vp_anes_chk_complications')}
              </label>
              <Button variant="outline" size="small" onClick={() => removeArrayItem('anesthesia', index)} disabled={disabled}>
                <Trash2 size={14} aria-hidden="true" />
                {t('dental.dental_vp_anes_aria_remove', { index: index + 1 })}
              </Button>
            </div>
          ))}
          <Button variant="outline" size="small" onClick={() => addArrayItem('anesthesia', { drug: '', dose: '', method: '', area: '' })} disabled={disabled}>
            <Plus size={14} aria-hidden="true" />
            {t('dental.dental_vp_anes_btn_add')}
          </Button>
        </div>
      </details>

      <details>
        <summary>{t('dental.dental_vp_tab_radiographs')}</summary>
        <p className="dental-text-desc dental-text-secondary">{t('dental.dental_vp_radio_subtitle')}</p>
        <div className="dental-flex-col dental-gap-12">
          {radiographs.map((item, index) => (
            <div className="dental-flex-col dental-gap-12" key={`radiograph-${index}`}>
              <Input aria-label={t('dental.dental_vp_radio_label_type')} value={inputValue(item, 'type')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('radiographs', index, { type: event.target.value })} disabled={disabled} />
              <Input aria-label={t('dental.dental_vp_radio_aria_area', { index: index + 1 })} value={inputValue(item, 'area')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('radiographs', index, { area: event.target.value })} disabled={disabled} />
              <Textarea aria-label={t('dental.dental_vp_radio_aria_findings', { index: index + 1 })} value={inputValue(item, 'findings')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('radiographs', index, { findings: event.target.value })} disabled={disabled} />
              <Button variant="outline" size="small" onClick={() => removeArrayItem('radiographs', index)} disabled={disabled}>
                <Trash2 size={14} aria-hidden="true" />
                {t('dental.dental_vp_radio_aria_remove', { index: index + 1 })}
              </Button>
            </div>
          ))}
          <Button variant="outline" size="small" onClick={() => addArrayItem('radiographs', { type: '', area: '', findings: '' })} disabled={disabled}>
            <Plus size={14} aria-hidden="true" />
            {t('dental.dental_vp_radio_btn_add')}
          </Button>
        </div>
      </details>

      <details>
        <summary>{t('dental.dental_vp_tab_prescriptions')}</summary>
        <p className="dental-text-desc dental-text-secondary">{t('dental.dental_vp_rx_subtitle')}</p>
        <div className="dental-flex-col dental-gap-12">
          {prescriptions.map((item, index) => (
            <div className="dental-flex-col dental-gap-12" key={`prescription-${index}`}>
              <Input aria-label={t('dental.dental_vp_rx_aria_medication', { index: index + 1 })} value={inputValue(item, 'medication')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('prescriptions', index, { medication: event.target.value })} disabled={disabled} />
              <Input aria-label={t('dental.dental_vp_rx_aria_dosage', { index: index + 1 })} value={inputValue(item, 'dosage')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('prescriptions', index, { dosage: event.target.value })} disabled={disabled} />
              <Textarea aria-label={t('dental.dental_vp_rx_aria_instructions', { index: index + 1 })} value={inputValue(item, 'instructions')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateArrayItem('prescriptions', index, { instructions: event.target.value })} disabled={disabled} />
              <Button variant="outline" size="small" onClick={() => removeArrayItem('prescriptions', index)} disabled={disabled}>
                <Trash2 size={14} aria-hidden="true" />
                {t('dental.dental_vp_rx_aria_remove', { index: index + 1 })}
              </Button>
            </div>
          ))}
          <Button variant="outline" size="small" onClick={() => addArrayItem('prescriptions', { medication: '', dosage: '', instructions: '' })} disabled={disabled}>
            <Plus size={14} aria-hidden="true" />
            {t('dental.dental_vp_rx_btn_add')}
          </Button>
          <Textarea
            aria-label={t('dental.dental_vp_aria_recommendations')}
            value={String(value.recommendations ?? '')}
            placeholder={t('dental.dental_vp_ph_recommendations')}
            onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => updateField('recommendations', event.target.value)}
            disabled={disabled}
          />
        </div>
      </details>

      <details>
        <summary>{t('dental.dental_vp_next_visit_title')}</summary>
        <div className="dental-flex-col dental-gap-12">
          <Input type="date" aria-label={t('dental.dental_vp_next_visit_aria_date')} value={String(nextVisit.date ?? '')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onUpdate((current) => ({ ...current, nextVisit: { ...normalizeVisitProtocolRecord(current.nextVisit), date: event.target.value } }))} disabled={disabled} />
          <Input type="time" aria-label={t('dental.dental_vp_next_visit_aria_time')} value={String(nextVisit.time ?? '')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onUpdate((current) => ({ ...current, nextVisit: { ...normalizeVisitProtocolRecord(current.nextVisit), time: event.target.value } }))} disabled={disabled} />
          <Input aria-label={t('dental.dental_vp_next_visit_aria_purpose')} value={String(nextVisit.purpose ?? '')} placeholder={t('dental.dental_vp_next_visit_ph_purpose')} onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onUpdate((current) => ({ ...current, nextVisit: { ...normalizeVisitProtocolRecord(current.nextVisit), purpose: event.target.value } }))} disabled={disabled} />
        </div>
      </details>
    </section>
  );
};


interface VisitHistoryProps {
  history: Array<Record<string, unknown>>;
  loading?: boolean;
}

const VisitHistory = ({ history, loading }: VisitHistoryProps) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  if (loading) {
    return <Skeleton style={{ height: 80, borderRadius: 8 }} />;
  }
  if (!history || history.length === 0) {
    return (
      <Typography variant="body2" color="textSecondary" style={{ fontStyle: 'italic' }}>
        {t('dental.dental_dvs_no_history')}
      </Typography>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {history.map((visit, idx) => {
        const v = visit as Record<string, unknown>;
        return (
        <div
          key={String(v.id ?? idx)}
          style={{
            padding: '8px 12px',
            border: '1px solid var(--mac-border)',
            borderRadius: 6,
            background: 'var(--mac-bg-secondary)',
          }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <Typography variant="body2" style={{ fontWeight: 500 }}>
              {String(v.date ?? v.created_at ?? '—')}
            </Typography>
            {Boolean(v.icd10_code) && (
              <Badge variant="primary" size="small">{t('dental.dental_dvs_icd10_label')}: {String(v.icd10_code)}</Badge>
            )}
          </div>
          {/* DENTHIST-FE-001 (audit 3892): the summary DTO exposes the primary
              diagnosis as `diagnosis_main`; the legacy `diagnosis` key is only
              tolerated for older payloads. Complaints are not part of the
              summary contract and are never fabricated here. */}
          {Boolean(v.diagnosis_main || v.diagnosis) && (
            <Typography variant="body2" color="textSecondary" style={{ marginTop: 4 }}>
              {String(v.diagnosis_main ?? v.diagnosis)}
            </Typography>
          )}
          {Boolean(v.complaints) && (
            <Typography variant="caption" color="textSecondary" style={{ marginTop: 2, display: 'block' }}>
              {t('dental.dental_dvs_history_complaints', { text: String(v.complaints) })}
            </Typography>
          )}
        </div>
        );
      })}
    </div>
  );
};


// =============================================================================
// AI Suggestion Dialog (исправляет главную проблему: AI suggestions не попадали в EMR)
// =============================================================================

interface AISuggestionDialogProps {
  open: boolean;
  onClose: () => void;
  onApply: (suggestion: string) => void;
  anamnesis: string;
}

const AISuggestionDialog = ({ open, onClose, onApply, anamnesis }: AISuggestionDialogProps) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>
        <Box display="flex" alignItems="center" gap={1}>
          <Brain size={18} aria-hidden="true" />
          {t('dental.dental_dvs_ai_dialog_title')}
        </Box>
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="textSecondary" style={{ marginBottom: 12 }}>
          {t('dental.dental_dvs_ai_dialog_hint')}
        </Typography>
        <Alert severity="info" style={{ marginBottom: 12 }}>
          {t('dental.dental_dvs_ai_dialog_alert')}
        </Alert>
        <AIAssistant
          analysisType="icd10"
          data={{
            symptoms: [],
            diagnosis: anamnesis || '',
            specialty: 'dentistry',
            maxSuggestions: 8,
          }}
          onSuggestionSelect={(type, suggestion) => {
            if (type === 'icd10') {
              onApply(String(suggestion));
              onClose();
            }
          }}
          title={t('dental.dental_dvs_ai_assistant_title')}
          expanded
        />
      </DialogContent>
      <DialogActions>
        <Button variant="outline" onClick={onClose}>{t('dental.dental_dvs_close')}</Button>
      </DialogActions>
    </Dialog>
  );
};


// =============================================================================
// Main component
// =============================================================================

const DentalVisitScreen = ({
  patient,
  onCompleteVisit,
  onBackToQueue,
  loading: parentLoading,
}: {
  patient?: {
    visit_id?: string | number; patient_id?: string | number; id?: string | number; patient?: { id?: string | number };
    doctor_queue_entry_id?: string | number; queue_entry_id?: string | number;
  };
  // DENTVISIT-FE-002 (audit 3892): the queue-completion callback may report
  // its outcome — `false` (or a rejection) means the visit was NOT completed
  // and the screen must surface a persistent, retryable failure state.
  onCompleteVisit?: (latestDraft: Record<string, unknown>) => void | boolean | Promise<void | boolean>;
  onBackToQueue?: () => void | Promise<void>;
  loading?: boolean;
  [k: string]: unknown;
}) => {
  const { t: rawT } = useTranslation();
  // The project adapter creates a new t wrapper on every render. Keep the
  // loader callbacks stable while still using the current locale function.
  const translationRef = useRef(rawT);
  translationRef.current = rawT;
  const t = useCallback(
    (key: string, params?: Record<string, unknown>) => translationRef.current(key, params),
    [],
  );
  const [emrData, setEmrData] = useState(EMPTY_EMR_DATA);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [loadError, setLoadError] = useState<'missing_visit' | 'load' | 'identity' | null>(null);
  const [saveError, setSaveError] = useState<'conflict' | 'save' | null>(null);
  // DENTVISIT-FE-001 (audit 3892): canonical EMR status of the loaded record.
  const [emrStatus, setEmrStatus] = useState<string | null>(null);
  const [finalCompletion, setFinalCompletion] = useState<{ entryId: number; data: Record<string, unknown> } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  // DENTVISIT-FE-002 (audit 3892): the queue completion failed AFTER the EMR
  // draft was already persisted — needs a visible, retryable failure state.
  const [completionError, setCompletionError] = useState(false);
  // DENTVISIT-FE-004 (audit 3892): a 409 opens an explicit server-vs-local
  // review instead of a blind re-POST of the stale row_version.
  const [conflictReview, setConflictReview] = useState<{ serverDraft: Record<string, unknown>; serverRowVersion: number } | null>(null);
  const [loadedVisitId, setLoadedVisitId] = useState<string | number | null>(null);
  const [loadedPatientId, setLoadedPatientId] = useState<string | number | null>(null);
  const [selectedTooth, setSelectedTooth] = useState<{ number: string | number; data: Record<string, unknown>; suggestedStatus?: string } | null>(null);
  const [toothModalOpen, setToothModalOpen] = useState(false);
  const [showAIDialog, setShowAIDialog] = useState(false);
  const [aiDialogVisitId, setAIDialogVisitId] = useState<string | number | null>(null);
  const [aiDialogGeneration, setAIDialogGeneration] = useState(0);
  const [history, setHistory] = useState<Array<Record<string, unknown>>>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const visitId = patient?.visit_id;
  // Update during render, before visit-change effects can clear the old
  // editor, so a late AI callback cannot write into the newly selected visit.
  const currentVisitIdRef = useRef(visitId);
  const aiDialogGenerationRef = useRef(0);
  const patientId =
    patient?.patient?.id ||
    patient?.patient_id ||
    patient?.id ||
    null;
  const currentPatientIdRef = useRef(patientId);
  if ((currentVisitIdRef.current !== visitId && !isSameVisit(currentVisitIdRef.current, visitId))
    || (currentPatientIdRef.current !== patientId && !isSameVisit(currentPatientIdRef.current, patientId))) {
    aiDialogGenerationRef.current += 1;
  }
  currentVisitIdRef.current = visitId;
  currentPatientIdRef.current = patientId;

  const latestDraftRef = useRef<typeof EMPTY_EMR_DATA>(EMPTY_EMR_DATA);
  const savedDraftRef = useRef(EMPTY_EMR_DATA);
  const rowVersionRef = useRef(0);
  const loadedVisitIdRef = useRef<string | number | null>(null);
  const loadedPatientIdRef = useRef<string | number | null>(null);
  const retryCompletionRef = useRef(false);
  const loadSequenceRef = useRef(0);
  const historySequenceRef = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const guard = useLabDirtyGuard();
  const { registerDirtySource, notifyDirtyStateChange, isDialogOpen } = guard;
  const setPendingOperationSources = guard.isProvided ? guard.setPendingOperationSources : undefined;
  const setHistoryGuardPendingSources = guard.isProvided ? guard.setHistoryGuardPendingSources : undefined;
  const pausedAutosaveRef = useRef(false);
  // Delayed field callbacks (e.g. tooth saves) may predate the leave dialog.
  const dialogOpenRef = useRef(isDialogOpen);
  dialogOpenRef.current = isDialogOpen;
  const cancelAutosave = useCallback(() => {
    if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    pausedAutosaveRef.current = false;
  }, []);
  // DENTVISIT-FE-005 (audit 3892): a dirty draft must be flushed to its own
  // visit before a patient switch replaces the editing context.
  const draftDirtyRef = useRef(false);
  // Review 3903 P1 (DENTVISIT): edit generation counter — an autosave
  // acknowledgement may only clear the dirty flag for the edit generation it
  // actually saved. A newer edit made while that POST was in flight keeps the
  // draft dirty so the visit-change flush still carries it.
  const draftGenerationRef = useRef(0);
  // Review 3903 P1 (DENTVISIT): last-known row_version per patient and visit. A
  // visit-change flush runs behind the visit's pending autosave and must use
  // the version that autosave's acknowledgement returned, not the version
  // captured when the switch began.
  const visitRowVersionsRef = useRef<Map<string, number>>(new Map());
  // Review 3903 P1 (DENTVISIT): recovery stash for drafts whose visit-change
  // flush failed. Restore only when the same patient and visit reopen and
  // the server row_version has not advanced since the failure.
  const failedDraftsRef = useRef<Map<string, { draft: typeof EMPTY_EMR_DATA; rowVersion: number; patientId: string | number | null }>>(new Map());
  // DENTDIAG-FE-001 (audit 3892): the structured diagnosis loaded from the
  // EMR (if any) is preserved on edits instead of being replaced by a string.
  const structuredDiagnosisRef = useRef<StructuredDiagnosis | null>(null);

  // Only the last queued write releases the navigation block. Release before
  // the caller continues (e.g. the visit's own Back to queue action), never
  // from a previous editor's late acknowledgement after unmount.
  const pendingWriteRef = useRef<Promise<void> | null>(null);
  const trackWrite = useCallback((operation: Promise<void>) => {
    saveQueueRef.current = operation.then(() => undefined, () => undefined);
    if (!setPendingOperationSources || !setHistoryGuardPendingSources) return operation;
    pendingWriteRef.current = operation;
    setPendingOperationSources(['dental-visit']);
    setHistoryGuardPendingSources(['dental-visit']);
    return operation.finally(() => {
      if (pendingWriteRef.current !== operation) return;
      pendingWriteRef.current = null;
      setPendingOperationSources([]);
      setHistoryGuardPendingSources([]);
      notifyDirtyStateChange();
    });
  }, [setPendingOperationSources, setHistoryGuardPendingSources, notifyDirtyStateChange]);
  useLayoutEffect(() => () => {
    if (!pendingWriteRef.current) return;
    pendingWriteRef.current = null;
    setPendingOperationSources?.([]);
    setHistoryGuardPendingSources?.([]);
  }, [setPendingOperationSources, setHistoryGuardPendingSources]);

  // Review 3903 P1 (DENTVISIT): serialize the outgoing visit's dirty draft
  // behind any pending autosave (both share saveQueueRef, so at most one POST
  // per visit is ever in flight) and read the row_version at execution time,
  // once the pending autosave's acknowledgement has updated the per-visit
  // version. A failed flush is surfaced and its snapshot stashed for recovery
  // instead of being discarded together with the editing context.
  const flushDirtyDraft = useCallback((targetVisitId: string | number) => {
    const snapshot = latestDraftRef.current;
    // The render triggering the flush already carries the NEXT patient.
    const owner = loadedPatientIdRef.current;
    const key = dentalDraftKey(targetVisitId, owner);
    const operation = saveQueueRef.current.catch(() => undefined).then(async () => {
      const baseRowVersion = visitRowVersionsRef.current.get(key) ?? rowVersionRef.current;
      try {
        const version = await saveEMR(targetVisitId, owner, snapshot, baseRowVersion);
        visitRowVersionsRef.current.set(key, version);
        if (isSameVisit(loadedVisitIdRef.current, targetVisitId) && isSameVisit(loadedPatientIdRef.current, owner)) {
          rowVersionRef.current = version;
        }
        failedDraftsRef.current.delete(key);
      } catch {
        failedDraftsRef.current.set(key, { draft: snapshot, rowVersion: baseRowVersion, patientId: owner });
        logger.warn('[DentalVisitScreen] visit-change draft flush failed', { visitId: String(targetVisitId) });
        notify.error(t('dental2.visit_protocol_save_failed'));
      }
    });
    return trackWrite(operation);
  }, [t, trackWrite]);

  // A failed EMR read must not be treated as an empty draft. Keep the visit
  // open and require a successful read before editing or completing it.
  const loadEMR = useCallback(async () => {
    const requestSequence = ++loadSequenceRef.current;

    // DENTVISIT-FE-005 (audit 3892) + review 3903 P1: when the selected visit
    // changes while a dirty draft exists, flush the draft to ITS OWN visit
    // through the sequential save queue — behind any autosave still in
    // flight, with the row_version that autosave's acknowledgement returns.
    // The pending debounce timer is cancelled first so the flush snapshot is
    // strictly the newest local state, and the draft is handed off (dirty
    // flag lowered) before the editing context is torn down.
    const previousVisitId = loadedVisitIdRef.current;
    const previousPatientId = loadedPatientIdRef.current;
    cancelAutosave();
    if (previousVisitId !== null && draftDirtyRef.current
      && isSameVisit(previousVisitId, visitId) && !isSameVisit(previousPatientId, patientId)) {
      // A contradictory patient selection must not write under the reused visit
      // number. Preserve the original patient's draft for exact-version recovery.
      failedDraftsRef.current.set(dentalDraftKey(previousVisitId, previousPatientId), {
        draft: latestDraftRef.current, rowVersion: rowVersionRef.current, patientId: previousPatientId,
      });
      draftDirtyRef.current = false;
    }
    if (
      previousVisitId !== null &&
      draftDirtyRef.current &&
      !isSameVisit(previousVisitId, visitId)
    ) {
      draftDirtyRef.current = false;
      setLoading(true);
      await flushDirtyDraft(previousVisitId);
      if (requestSequence !== loadSequenceRef.current) return;
    }
    setLoading(true);
    setSaving(false);
    setCompleting(false);
    setLoadError(null);
    setSaveError(null);
    setCompletionError(false);
    setConflictReview(null);
    setEmrStatus(null);
    setFinalCompletion(null);
    setReviewing(false);
    retryCompletionRef.current = false;
    draftDirtyRef.current = false;
    structuredDiagnosisRef.current = null;
    setLoadedVisitId(null);
    setLoadedPatientId(null);
    loadedVisitIdRef.current = null;
    loadedPatientIdRef.current = null;
    latestDraftRef.current = EMPTY_EMR_DATA;
    savedDraftRef.current = EMPTY_EMR_DATA;
    rowVersionRef.current = 0;
    setEmrData(EMPTY_EMR_DATA);
    // DENTMODAL-FE-002 (audit 3892): a tooth modal opened for the previous
    // patient must not keep writing after the selected visit changes.
    setToothModalOpen(false);
    setSelectedTooth(null);
    setShowAIDialog(false);
    setAIDialogVisitId(null);

    if (visitId === null || visitId === undefined || visitId === '') {
      setLoadError('missing_visit');
      setLoading(false);
      return;
    }

    try {
      const existing = await loadExistingEMR(visitId);
      if (requestSequence !== loadSequenceRef.current) return;

      const rowVersion = existing?.row_version;
      if (existing && (typeof rowVersion !== 'number' || !Number.isInteger(rowVersion))) {
        throw new Error('Invalid EMR version response');
      }

      // DENTIDENT-FE-001 (audit 3892): a successful EMR read carries the
      // canonical patient/visit identity. Fail closed when it contradicts the
      // selected patient header — never render or edit a mismatched chart.
      const responsePatientId = existing?.patient_id;
      const responseVisitId = existing?.visit_id;
      if (
        existing && (
          (responseVisitId !== null && responseVisitId !== undefined && !isSameVisit(responseVisitId, visitId)) ||
          (patientId !== null && responsePatientId !== null && responsePatientId !== undefined &&
            String(responsePatientId) !== String(patientId))
        )
      ) {
        logger.warn('[DentalVisitScreen] EMR identity mismatch, refusing to hydrate the editor');
        notify.error(t('dental2.visit_identity_mismatch'));
        setLoadError('identity');
        return;
      }

      setLoadedPatientId(patientId);
      // Review 3903 P1 (DENTVISIT): restore a draft whose visit-change flush
      // failed when the visit is reopened and the server row_version has not
      // advanced since the failure — the stashed snapshot is then strictly
      // newer than the server state. An advanced version invalidates the
      // stash (another writer landed changes in the meantime).
      const key = dentalDraftKey(visitId, responsePatientId ?? patientId);
      const stashedDraft = failedDraftsRef.current.get(key);
      failedDraftsRef.current.delete(key);

      const data = (existing?.data || EMPTY_EMR_DATA) as typeof EMPTY_EMR_DATA;
      const specialtyData = data.specialty_data || EMPTY_EMR_DATA.specialty_data;
      const protocolData = specialtyData.visit_protocol || (data as Record<string, unknown>).visit_protocol;
      const nextDraft = {
        ...EMPTY_EMR_DATA,
        ...data,
        specialty_data: {
          ...EMPTY_EMR_DATA.specialty_data,
          ...specialtyData,
          visit_protocol: protocolData || EMPTY_EMR_DATA.specialty_data.visit_protocol,
        },
      };

      // DENTDIAG-FE-001 (audit 3892): normalize a structured diagnosis for
      // display (.main) while preserving the nested canonical fields
      // (icd10_code, secondary) in the persisted draft.
      const rawDiagnosis = (data as Record<string, unknown>).diagnosis;
      const structuredDiagnosis = isStructuredDiagnosis(rawDiagnosis) ? rawDiagnosis : null;
      structuredDiagnosisRef.current = structuredDiagnosis;
      if (structuredDiagnosis) {
        const structuredIcd10 = typeof structuredDiagnosis.icd10_code === 'string' ? structuredDiagnosis.icd10_code : '';
        if (!nextDraft.icd10_code && structuredIcd10) {
          (nextDraft as Record<string, unknown>).icd10_code = structuredIcd10;
        }
      }

      savedDraftRef.current = nextDraft;
      const recovered = stashedDraft && stashedDraft.rowVersion === (rowVersion ?? 0)
        && isSameVisit(stashedDraft.patientId, responsePatientId ?? patientId) && !isFinalRecord(existing?.status)
        ? stashedDraft.draft : null;
      if (recovered) {
        const diagnosis = (recovered as Record<string, unknown>).diagnosis;
        structuredDiagnosisRef.current = isStructuredDiagnosis(diagnosis) ? diagnosis : null;
        draftDirtyRef.current = true;
      }
      latestDraftRef.current = recovered ?? nextDraft;
      rowVersionRef.current = rowVersion ?? 0;
      visitRowVersionsRef.current.set(key, rowVersion ?? 0);
      loadedVisitIdRef.current = visitId;
      loadedPatientIdRef.current = responsePatientId ?? patientId;
      setLoadedVisitId(visitId);
      // DENTVISIT-FE-001 (audit 3892): keep the canonical record status so
      // the editor can render a signed record read-only up front.
      setEmrStatus(existing?.status ?? null);
      setEmrData(latestDraftRef.current);
      const finalData = existing?.data;
      if (isFinalRecord(existing?.status) && finalData && typeof finalData === 'object' && !Array.isArray(finalData)
        && isSameVisit(responseVisitId, visitId) && patientId != null && isSameVisit(responsePatientId, patientId)) {
        // Do not block review of a signed chart on queue availability. A late
        // response must never unlock completion after navigation or amendment.
        void getCompletableEntryId(visitId, patientId).then(entryId => {
          if (entryId !== null && requestSequence === loadSequenceRef.current) {
            setFinalCompletion({ entryId, data: finalData });
          }
        }).catch(() => {
          logger.warn('[DentalVisitScreen] queue completion check unavailable');
        });
      }
    } catch {
      if (requestSequence !== loadSequenceRef.current) return;
      logger.warn('[DentalVisitScreen] loadEMR failed');
      setLoadError('load');
      notify.error(t('dental2.visit_map_load_failed'));
    } finally {
      if (requestSequence === loadSequenceRef.current) setLoading(false);
    }
  }, [visitId, patientId, t, flushDirtyDraft, cancelAutosave]);

  // Load patient history
  const loadHistory = useCallback(async () => {
    const requestSequence = ++historySequenceRef.current;
    if (!patientId) {
      setHistory([]);
      setHistoryLoading(false);
      return;
    }
    setHistory([]);
    setHistoryLoading(true);
    try {
      const response = await apiClient.get(`/v2/emr/patient/${patientId}`, {
        silent: true,
        validateStatus: (status: number) => status === 404 || (status >= 200 && status < 300),
      } as Record<string, unknown>);
      if (requestSequence !== historySequenceRef.current) return;
      if (response.status === 404) {
        setHistory([]);
      } else {
        const summaries = response.data?.summaries || response.data || [];
        setHistory(Array.isArray(summaries) ? summaries : []);
      }
    } catch {
      if (requestSequence !== historySequenceRef.current) return;
      logger.warn('[DentalVisitScreen] loadHistory failed');
      setHistory([]);
    } finally {
      if (requestSequence === historySequenceRef.current) setHistoryLoading(false);
    }
  }, [patientId]);

  useEffect(() => {
    void loadEMR();
    void loadHistory();
    return () => {
      loadSequenceRef.current += 1;
      historySequenceRef.current += 1;
      cancelAutosave();
    };
  }, [loadEMR, loadHistory, cancelAutosave]);

  // A visit number can survive a selection change. Capture the load as well
  // so even an A → B → A round trip invalidates an earlier editor's callbacks.
  const captureEditor = useCallback((targetVisitId: string | number) => {
    const sequence = loadSequenceRef.current;
    const owner = loadedPatientIdRef.current;
    return () => sequence === loadSequenceRef.current
      && isSameVisit(currentVisitIdRef.current, targetVisitId)
      && isSameVisit(loadedVisitIdRef.current, targetVisitId)
      && isSameVisit(currentPatientIdRef.current, owner)
      && isSameVisit(loadedPatientIdRef.current, owner);
  }, []);

  const persistDraft = useCallback((targetVisitId: string | number, snapshot: typeof EMPTY_EMR_DATA) => {
    // Review 3903 P1 (DENTVISIT): remember which edit generation this save
    // represents; its acknowledgement may clear the dirty flag only if no
    // newer edit arrived while the POST was in flight.
    const isCurrent = captureEditor(targetVisitId);
    const generation = draftGenerationRef.current;
    const owner = loadedPatientIdRef.current;
    const key = dentalDraftKey(targetVisitId, owner);
    const operation = saveQueueRef.current.catch(() => undefined).then(async () => {
      if (!isCurrent()) {
        throw new Error('Visit changed before EMR save');
      }

      const version = await saveEMR(targetVisitId, owner, snapshot, rowVersionRef.current);
      // The per-visit version advances even when the editing context has
      // already moved on, so a later visit-change flush for this visit uses
      // the version this save returned.
      visitRowVersionsRef.current.set(key, version);
      if (isCurrent()) {
        rowVersionRef.current = version;
        savedDraftRef.current = snapshot;
        if (generation === draftGenerationRef.current) {
          draftDirtyRef.current = false;
        }
      }
    });
    return trackWrite(operation);
  }, [captureEditor, trackWrite]);

  // Keep draft writes sequential so each POST uses the version returned by
  // the previous successful save.
  const scheduleAutosave = useCallback((nextData: typeof EMPTY_EMR_DATA) => {
    cancelAutosave();
    if (dialogOpenRef.current) {
      pausedAutosaveRef.current = true;
      return;
    }
    const scheduledVisitId = visitId;
    if (scheduledVisitId == null) return;
    const isCurrent = captureEditor(scheduledVisitId);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      if (!isCurrent()) return;

      setSaving(true);
      void persistDraft(scheduledVisitId, nextData).then(() => {
        if (isCurrent()) setSaveError(null);
      }).catch((error: unknown) => {
        if (!isCurrent()) return;
        setSaveError(getHttpStatus(error) === 409 ? 'conflict' : 'save');
        logger.warn('[DentalVisitScreen] autosave failed');
        notify.error(t('dental2.visit_protocol_save_failed'));
      }).finally(() => {
        if (isCurrent()) setSaving(false);
      });
    }, 1500);
  }, [cancelAutosave, captureEditor, persistDraft, t, visitId]);

  // While the decision is open, even a slow Discard must not race a delayed
  // autosave. Only Cancel resumes a previously scheduled write.
  useLayoutEffect(() => {
    if (isDialogOpen && saveTimerRef.current !== null) {
      cancelAutosave();
      pausedAutosaveRef.current = true;
    } else if (!isDialogOpen && pausedAutosaveRef.current && draftDirtyRef.current) {
      scheduleAutosave(latestDraftRef.current);
    }
  }, [cancelAutosave, isDialogOpen, scheduleAutosave]);

  useLayoutEffect(() => {
    if (!guard.isProvided || loadedVisitId === null || !isSameVisit(loadedVisitId, visitId) || isFinalRecord(emrStatus)) return;
    const currentOwner = () => isSameVisit(loadedVisitIdRef.current, loadedVisitId)
      && isSameVisit(currentVisitIdRef.current, loadedVisitId)
      && isSameVisit(loadedPatientIdRef.current, patientId);
    return registerDirtySource({
      id: `dental-visit-${loadedVisitId}`,
      isDirty: () => currentOwner() && draftDirtyRef.current,
      save: async () => {
        if (!currentOwner()) throw new Error('Dental visit changed');
        cancelAutosave();
        if (saveError === 'conflict' || conflictReview) {
          notify.error(t('dental2.visit_conflict_description'));
          throw new Error('Dental draft needs conflict review');
        }
        const sequence = loadSequenceRef.current;
        setSaving(true);
        try {
          await persistDraft(loadedVisitId, latestDraftRef.current);
          if (sequence !== loadSequenceRef.current || !currentOwner() || draftDirtyRef.current) {
            throw new Error('Dental draft changed during save');
          }
          setSaveError(null);
        } catch (error) {
          if (sequence === loadSequenceRef.current && currentOwner()) {
            setSaveError(getHttpStatus(error) === 409 ? 'conflict' : 'save');
            notify.error(t('dental2.visit_protocol_save_failed'));
          }
          throw error;
        } finally {
          if (sequence === loadSequenceRef.current && currentOwner()) setSaving(false);
        }
      },
      discard: () => {
        if (!currentOwner()) return;
        cancelAutosave();
        draftDirtyRef.current = false;
        latestDraftRef.current = savedDraftRef.current;
        const diagnosis = (latestDraftRef.current as Record<string, unknown>).diagnosis;
        structuredDiagnosisRef.current = isStructuredDiagnosis(diagnosis) ? diagnosis : null;
        setEmrData(latestDraftRef.current);
        setConflictReview(null);
        setSaveError(null);
        notifyDirtyStateChange();
      },
    });
  }, [guard.isProvided, loadedVisitId, visitId, patientId, emrStatus, saveError, conflictReview, registerDirtySource,
    cancelAutosave, notifyDirtyStateChange, persistDraft, t]);

  const updateField = useCallback((field: string, value: unknown) => {
    // DENTDIAG-FE-001 (audit 3892): editing the diagnosis text updates the
    // structured object's .main instead of replacing the whole object, so
    // nested icd10_code/secondary survive the edit.
    const nextValue = field === 'diagnosis' && structuredDiagnosisRef.current
      ? { ...structuredDiagnosisRef.current, main: value } as unknown
      : value;
    const next = { ...latestDraftRef.current, [field]: nextValue } as typeof EMPTY_EMR_DATA;
    latestDraftRef.current = next;
    setEmrData(next);
    setSaveError(null);
    draftDirtyRef.current = true;
    draftGenerationRef.current += 1;
    notifyDirtyStateChange();
    scheduleAutosave(next);
  }, [notifyDirtyStateChange, scheduleAutosave]);

  const updateSpecialtyData = useCallback((field: string, value: unknown) => {
    const next = {
      ...latestDraftRef.current,
      specialty_data: {
        ...latestDraftRef.current.specialty_data,
        [field]: value,
      },
    } as typeof EMPTY_EMR_DATA;
    latestDraftRef.current = next;
    setEmrData(next);
    setSaveError(null);
    draftDirtyRef.current = true;
    draftGenerationRef.current += 1;
    notifyDirtyStateChange();
    scheduleAutosave(next);
  }, [notifyDirtyStateChange, scheduleAutosave]);

  const updateVisitProtocol = useCallback((update: VisitProtocolUpdater) => {
    const current = normalizeVisitProtocolRecord(latestDraftRef.current.specialty_data.visit_protocol);
    updateSpecialtyData('visit_protocol', update(current));
  }, [updateSpecialtyData]);

  const isEMRLoaded = isSameVisit(loadedVisitId, visitId) && isSameVisit(loadedPatientId, patientId);
  // The top-level id can be a queue entry. Only use explicit patient identity.
  const labPatientId = patient?.patient?.id ?? patient?.patient_id;
  const hasVerifiedVisit = isEMRLoaded && isSameVisit(loadedPatientId, labPatientId)
    && (patient?.patient_id == null || isSameVisit(patient.patient_id, labPatientId))
    && /^[1-9]\d*$/.test(String(labPatientId)) && /^[1-9]\d*$/.test(String(visitId));
  const recordLocked = isFinalRecord(emrStatus);
  const finalCompletionData = recordLocked && hasVerifiedVisit && onCompleteVisit && finalCompletion
    && isSameVisit(finalCompletion.entryId, patient?.doctor_queue_entry_id ?? patient?.queue_entry_id)
    && (patient?.queue_entry_id == null || isSameVisit(finalCompletion.entryId, patient.queue_entry_id))
    ? finalCompletion.data : null;

  const handleCompleteVisit = useCallback(async () => {
    const targetVisitId = visitId;
    if (targetVisitId === null || targetVisitId === undefined || targetVisitId === '') {
      setLoadError('missing_visit');
      return;
    }
    if (!isSameVisit(loadedVisitIdRef.current, targetVisitId)) {
      setLoadError('load');
      return;
    }
    if (recordLocked && !finalCompletionData) {
      notify.error(t('dental2.visit_emr_signed_readonly'));
      return;
    }

    const snapshot = latestDraftRef.current;
    const requestSequence = loadSequenceRef.current;
    cancelAutosave();
    setCompleting(true);
    setSaveError(null);
    setCompletionError(false);
    retryCompletionRef.current = false;
    try {
      if (!recordLocked) await persistDraft(targetVisitId, snapshot);
    } catch (error: unknown) {
      if (requestSequence !== loadSequenceRef.current) return;
      if (isSameVisit(loadedVisitIdRef.current, targetVisitId)) {
        setSaveError(getHttpStatus(error) === 409 ? 'conflict' : 'save');
        retryCompletionRef.current = true;
        logger.warn('[DentalVisitScreen] save before completion failed');
        notify.error(t('dental2.visit_protocol_save_failed'));
      }
      setCompleting(false);
      return;
    }

    if (requestSequence !== loadSequenceRef.current) return;
    if (isSameVisit(loadedVisitIdRef.current, targetVisitId)) {
      setSaveError(null);
      // DENTVISIT-FE-002 (audit 3892): the queue completion callback owns the
      // last mile. A rejection OR an explicit `false` ack (the actions hook
      // reports its outcome) means the visit was NOT completed — surface a
      // persistent failure state with a completion-only retry instead of
      // silently swallowing it after a successful EMR save.
      try {
        const completionAck = await onCompleteVisit?.(finalCompletionData ?? snapshot);
        if (requestSequence !== loadSequenceRef.current) return;
        if (completionAck === false) {
          setCompletionError(true);
          notify.error(t('dental2.visit_completion_failed'));
        } else {
          setCompletionError(false);
        }
      } catch {
        if (requestSequence !== loadSequenceRef.current) return;
        setCompletionError(true);
        logger.warn('[DentalVisitScreen] queue completion callback failed');
        notify.error(t('dental2.visit_completion_failed'));
      }
    }
    setCompleting(false);
  }, [cancelAutosave, onCompleteVisit, persistDraft, t, visitId, recordLocked, finalCompletionData]);

  // DENTVISIT-FE-002 (audit 3892): retry ONLY the queue completion — the EMR
  // draft was already persisted successfully, so no duplicate save POST is
  // dispatched from this path.
  const handleRetryCompletion = useCallback(async () => {
    if (recordLocked) return handleCompleteVisit();
    const targetVisitId = visitId;
    if (targetVisitId === null || targetVisitId === undefined || targetVisitId === '') {
      setLoadError('missing_visit');
      return;
    }
    if (!isSameVisit(loadedVisitIdRef.current, targetVisitId)) {
      setCompletionError(false);
      return;
    }

    const requestSequence = loadSequenceRef.current;
    setCompleting(true);
    try {
      const completionAck = await onCompleteVisit?.(latestDraftRef.current);
      if (requestSequence !== loadSequenceRef.current) return;
      if (completionAck === false) {
        setCompletionError(true);
        notify.error(t('dental2.visit_completion_failed'));
      } else {
        setCompletionError(false);
      }
    } catch {
      if (requestSequence !== loadSequenceRef.current) return;
      setCompletionError(true);
      logger.warn('[DentalVisitScreen] queue completion retry failed');
      notify.error(t('dental2.visit_completion_failed'));
    } finally {
      if (requestSequence === loadSequenceRef.current) setCompleting(false);
    }
  }, [onCompleteVisit, t, visitId, recordLocked, handleCompleteVisit]);

  const handleBackToQueue = useCallback(async () => {
    if (!onBackToQueue) return;
    const targetVisitId = visitId;
    if (targetVisitId === null || targetVisitId === undefined || targetVisitId === '') {
      await onBackToQueue();
      return;
    }
    const isCurrent = captureEditor(targetVisitId);
    if (!isCurrent()) {
      await onBackToQueue();
      return;
    }

    const snapshot = latestDraftRef.current;
    cancelAutosave();
    setCompleting(true);
    setSaveError(null);
    try {
      // DENTVISIT-FE-001 (audit 3892): a signed record rejects ordinary saves,
      // and its editors were read-only anyway — navigate without the doomed
      // save POST instead of failing the queue navigation on it.
      if (draftDirtyRef.current && !isFinalRecord(emrStatus)) {
        await persistDraft(targetVisitId, snapshot);
      }
      if (isCurrent()) {
        await onBackToQueue();
      }
    } catch (error: unknown) {
      if (isCurrent()) {
        setSaveError(getHttpStatus(error) === 409 ? 'conflict' : 'save');
        logger.warn('[DentalVisitScreen] save before queue navigation failed');
        notify.error(t('dental2.visit_protocol_save_failed'));
      }
    } finally {
      if (isCurrent()) setCompleting(false);
    }
  }, [captureEditor, cancelAutosave, onBackToQueue, persistDraft, t, visitId, emrStatus]);

  // DENTVISIT-FE-004 (audit 3892): a 409 means another writer advanced the
  // record. Revalidate the canonical server version and let the clinician
  // explicitly resolve server-vs-local — never blindly re-POST the stale
  // row_version.
  const beginConflictReview = useCallback(async () => {
    const targetVisitId = visitId;
    if (targetVisitId === null || targetVisitId === undefined || targetVisitId === '') {
      setLoadError('missing_visit');
      return;
    }
    const isCurrent = captureEditor(targetVisitId);
    if (!isCurrent()) {
      setLoadError('load');
      return;
    }

    setSaving(true);
    try {
      const existing = await loadExistingEMR(targetVisitId);
      if (!isCurrent()) return;
      if (!existing || typeof existing.row_version !== 'number' || !Number.isInteger(existing.row_version)
          || (existing.visit_id != null && !isSameVisit(existing.visit_id, targetVisitId))
          || (existing.patient_id != null && !isSameVisit(existing.patient_id, loadedPatientIdRef.current))
          || isFinalRecord(existing.status)) {
        notify.error(t('dental2.visit_conflict_reload_failed'));
        return;
      }
      setConflictReview({
        serverDraft: (existing.data || {}) as Record<string, unknown>,
        serverRowVersion: existing.row_version,
      });
    } catch {
      if (isCurrent()) {
        notify.error(t('dental2.visit_conflict_reload_failed'));
      }
    } finally {
      if (isCurrent()) setSaving(false);
    }
  }, [captureEditor, t, visitId]);

  // DENTVISIT-FE-004 (audit 3892): explicit resolution — keep the local
  // draft, but submit it against the SERVER's current row_version.
  const resolveConflictKeepLocal = useCallback(async () => {
    if (!conflictReview) return;
    const targetVisitId = visitId;
    if (targetVisitId === null || targetVisitId === undefined || targetVisitId === '') return;

    const isCurrent = captureEditor(targetVisitId);
    if (!isCurrent()) return;
    if (conflictReview.serverRowVersion > rowVersionRef.current) {
      rowVersionRef.current = conflictReview.serverRowVersion;
    }
    visitRowVersionsRef.current.set(dentalDraftKey(targetVisitId, loadedPatientIdRef.current), conflictReview.serverRowVersion);
    setConflictReview(null);
    setSaveError(null);
    setSaving(true);
    try {
      await persistDraft(targetVisitId, latestDraftRef.current);
      if (isCurrent()) setSaveError(null);
    } catch (error: unknown) {
      if (isCurrent()) {
        setSaveError(getHttpStatus(error) === 409 ? 'conflict' : 'save');
        logger.warn('[DentalVisitScreen] conflict resolution save failed');
        notify.error(t('dental2.visit_protocol_save_failed'));
      }
    } finally {
      if (isCurrent()) setSaving(false);
    }
  }, [captureEditor, conflictReview, persistDraft, t, visitId]);

  // DENTVISIT-FE-004 (audit 3892): explicit resolution — discard the local
  // draft in favor of the canonical server version (an explicit, reviewed
  // discard — never a silent overwrite).
  const resolveConflictUseServer = useCallback(() => {
    if (!conflictReview) return;
    const targetVisitId = visitId;
    if (targetVisitId === null || targetVisitId === undefined || targetVisitId === '') return;

    const serverData = (conflictReview.serverDraft || {}) as typeof EMPTY_EMR_DATA;
    const specialtyData = serverData.specialty_data || EMPTY_EMR_DATA.specialty_data;
    const protocolData = specialtyData.visit_protocol || (serverData as Record<string, unknown>).visit_protocol;
    const nextDraft = {
      ...EMPTY_EMR_DATA,
      ...serverData,
      specialty_data: {
        ...EMPTY_EMR_DATA.specialty_data,
        ...specialtyData,
        visit_protocol: protocolData || EMPTY_EMR_DATA.specialty_data.visit_protocol,
      },
    } as typeof EMPTY_EMR_DATA;
    const rawDiagnosis = (serverData as Record<string, unknown>).diagnosis;
    const structuredDiagnosis = isStructuredDiagnosis(rawDiagnosis) ? rawDiagnosis : null;
    structuredDiagnosisRef.current = structuredDiagnosis;
    if (structuredDiagnosis) {
      const structuredIcd10 = typeof structuredDiagnosis.icd10_code === 'string' ? structuredDiagnosis.icd10_code : '';
      if (!nextDraft.icd10_code && structuredIcd10) {
        (nextDraft as Record<string, unknown>).icd10_code = structuredIcd10;
      }
    }

    cancelAutosave();
    savedDraftRef.current = nextDraft;
    latestDraftRef.current = nextDraft;
    rowVersionRef.current = conflictReview.serverRowVersion;
    visitRowVersionsRef.current.set(dentalDraftKey(targetVisitId, loadedPatientIdRef.current), conflictReview.serverRowVersion);
    draftDirtyRef.current = false;
    notifyDirtyStateChange();
    setEmrData(nextDraft);
    setConflictReview(null);
    setSaveError(null);
  }, [cancelAutosave, conflictReview, notifyDirtyStateChange, visitId]);

  const handleRetrySave = useCallback(async () => {
    // DENTVISIT-FE-002 (audit 3892): a completion-failure retry re-runs ONLY
    // the queue completion callback — the EMR draft is already saved.
    if (completionError) {
      await handleRetryCompletion();
      return;
    }

    // DENTVISIT-FE-004 (audit 3892): a 409 conflict is a clinical
    // concurrency state — revalidate and resolve explicitly instead of
    // re-submitting the same stale row_version.
    if (saveError === 'conflict') {
      await beginConflictReview();
      return;
    }

    if (retryCompletionRef.current) {
      await handleCompleteVisit();
      return;
    }

    const targetVisitId = visitId;
    if (targetVisitId === null || targetVisitId === undefined || targetVisitId === '') {
      setLoadError('missing_visit');
      return;
    }
    const isCurrent = captureEditor(targetVisitId);
    if (!isCurrent()) {
      setLoadError('load');
      return;
    }

    cancelAutosave();
    setSaving(true);
    try {
      await persistDraft(targetVisitId, latestDraftRef.current);
      if (isCurrent()) setSaveError(null);
    } catch (error: unknown) {
      if (isCurrent()) {
        setSaveError(getHttpStatus(error) === 409 ? 'conflict' : 'save');
        logger.warn('[DentalVisitScreen] retry save failed');
        notify.error(t('dental2.visit_protocol_save_failed'));
      }
    } finally {
      if (isCurrent()) setSaving(false);
    }
  }, [captureEditor, beginConflictReview, cancelAutosave, completionError, handleCompleteVisit, handleRetryCompletion, persistDraft, saveError, t, visitId]);

  // Tooth click → open ToothModal
  const handleToothClick = useCallback((toothNumber: string | number, toothData: Record<string, unknown> | null, suggestedStatus?: string) => {
    // DENTVISIT-FE-003 (audit 3892): the click carries the tooth's CURRENT
    // data plus the chart palette's suggested status; the modal confirms the
    // status and the chart only changes after that confirmed save.
    setSelectedTooth({ number: toothNumber, data: toothData || {}, suggestedStatus });
    setToothModalOpen(true);
  }, []);

  const handleToothSave = useCallback((toothNumber: string | number, toothData: Record<string, unknown>, rowVersion?: number) => {
    // Review 3903 P1 (DENTMODAL): the tooth modal performs its own server
    // write before invoking this handler, and that POST can still be pending
    // when the selected visit changes underneath it. The late callback runs
    // with the visit captured while the modal was open, so validate that
    // origin against the CURRENT editor context before any state mutation:
    // patient A's tooth data must never land in patient B's draft.
    const originVisitId = visitId;
    if (
      originVisitId == null ||
      !isSameVisit(currentVisitIdRef.current, originVisitId) ||
      !isSameVisit(loadedVisitIdRef.current, originVisitId) ||
      !isSameVisit(currentPatientIdRef.current, patientId) ||
      !isSameVisit(loadedPatientIdRef.current, patientId)
    ) {
      logger.warn('[DentalVisitScreen] dropped a stale tooth save for a previous visit', { visitId: String(originVisitId) });
      return;
    }
    // DENTMODAL-FE-001 (audit 3892): adopt the row_version the modal's POST
    // returned so the parent's next save does not reuse the stale
    // optimistic-lock version — but never regress it below a version a newer
    // save has already delivered.
    if (
      typeof rowVersion === 'number' && Number.isInteger(rowVersion) &&
      rowVersion > rowVersionRef.current &&
      isSameVisit(loadedVisitIdRef.current, originVisitId)
    ) {
      rowVersionRef.current = rowVersion;
      visitRowVersionsRef.current.set(dentalDraftKey(originVisitId, patientId), rowVersion);
    }
    // Merge into the CURRENT draft (latestDraftRef), not the render-scoped
    // emrData snapshot this closure captured, so concurrent edits to the
    // draft are never clobbered by a stale tooth write.
    updateSpecialtyData('tooth_status', {
      ...(latestDraftRef.current.specialty_data?.tooth_status || {}),
      [toothNumber]: toothData,
    });
    setToothModalOpen(false);
    setSelectedTooth(null);
    notify.success(t('dental.dental_dvs_tooth_saved', { toothNumber }));
  }, [updateSpecialtyData, t, visitId, patientId]);

  // AI suggestion apply → writes to icd10_code field
  const handleAISuggestion = useCallback(() => {
    if (!isSameVisit(loadedVisitIdRef.current, visitId)) return;
    setAIDialogGeneration(++aiDialogGenerationRef.current);
    setAIDialogVisitId(visitId ?? null);
    setShowAIDialog(true);
  }, [visitId]);

  const applyAISuggestion = useCallback((icd10Code: string, originVisitId: string | number | null, generation: number) => {
    if (aiDialogGenerationRef.current !== generation || !isSameVisit(currentVisitIdRef.current, originVisitId) || !isSameVisit(loadedVisitIdRef.current, originVisitId)) return;
    updateField('icd10_code', icd10Code);
    notify.success(t('dental.dental_dvs_icd10_added', { code: icd10Code }));
  }, [updateField, t]);

  const isLoading = loading || parentLoading || (Boolean(visitId) && !isEMRLoaded && !loadError);
  // DENTVISIT-FE-001 (audit 3892): a signed record is read-only — the
  // backend's ordinary save path rejects it, so the editors must not offer
  // edits that would only fail at autosave/queue-exit time.
  const fieldsDisabled = completing || !isEMRLoaded || recordLocked;
  // Stable identity so TeethChart only resyncs when the canonical
  // specialty_data.tooth_status actually changes (DENTVISIT-FE-003).
  const toothStatus = useMemo(
    () => emrData.specialty_data?.tooth_status || {},
    [emrData.specialty_data?.tooth_status],
  );

  if (reviewing && hasVerifiedVisit && recordLocked) {
    return <EMRVisitReview patientId={Number(labPatientId)} visitId={Number(visitId)} specialty="dentistry"
      onBack={() => {
        setReviewing(false);
        void loadEMR();
        void loadHistory();
      }} />;
  }

  return (
    <div className="dental-flex-col dental-gap-24">
      <Card padding="default">
        <PatientHeader
          patient={patient as Record<string, unknown> | null}
          onCompleteVisit={handleCompleteVisit}
          onBackToQueue={onBackToQueue ? handleBackToQueue : undefined}
          backDisabled={saving || completing || Boolean(parentLoading) || (loading && !loadError)}
          loading={saving || completing || parentLoading || !isEMRLoaded || Boolean(loadError)}
          completeDisabled={recordLocked && !finalCompletionData}
          statusBadge={recordLocked
            ? t(isAmendedRecord(emrStatus) ? 'dental2.visit_emr_status_amended' : 'dental2.visit_emr_status_signed')
            : null}
        />

        {loadError && (
          <Alert
            type="error"
            description={loadError === 'missing_visit' ? t('dental.protocol_needs_visit_id') : loadError === 'identity' ? t('dental2.visit_identity_mismatch') : t('dental2.visit_map_load_failed')}
            action={(
              <Button variant="outline" onClick={() => { void loadEMR(); }}>
                {t('doctor.btn_retry')}
              </Button>
            )}
          />
        )}

        {isEMRLoaded && recordLocked && (
          <Alert type="info" description={t('dental2.visit_emr_signed_readonly')}
            action={hasVerifiedVisit ? (
              <Button variant="outline" onClick={() => setReviewing(true)}>{t('doctor.review_emr')}</Button>
            ) : undefined} />
        )}

        {/* DENTVISIT-FE-002 (audit 3892): the queue completion failed AFTER
            the EMR draft was already saved — a persistent, visible failure
            with a completion-only retry (no duplicate EMR POST). */}
        {completionError && (
          <Alert
            type="error"
            description={t('dental2.visit_completion_failed')}
            action={(
              <Button variant="outline" onClick={() => { void handleRetryCompletion(); }}
                disabled={saving || completing || (recordLocked && !finalCompletionData)}>
                {t('doctor.btn_retry')}
              </Button>
            )}
          />
        )}

        {saveError && (
          <Alert
            type="error"
            description={saveError === 'conflict'
              ? t('dental2.visit_conflict_description')
              : t('dental2.visit_protocol_save_failed')}
            action={(
              <Button variant="outline" onClick={() => { void handleRetrySave(); }} disabled={saving || completing}>
                {t('doctor.btn_retry')}
              </Button>
            )}
          />
        )}

        {loadError ? null : isLoading ? (
          <div style={{ padding: 20 }}>
            <Skeleton style={{ height: 60, marginBottom: 12 }} />
            <Skeleton style={{ height: 200, marginBottom: 12 }} />
            <Skeleton style={{ height: 80 }} />
          </div>
        ) : (
          <div style={{ padding: 20 }}>
            {/* Anamnesis — 1-2 строки, всегда виден */}
            <AnamnesisSection
              value={emrData.anamnesis_morbi || emrData.complaints || ''}
              onChange={(v: string) => updateField('anamnesis_morbi', v)}
              disabled={fieldsDisabled}
            />

            {/* Diagnosis + ICD-10 + AI button */}
            <DiagnosisSection
              diagnosis={diagnosisMainText(emrData.diagnosis)}
              icd10={emrData.icd10_code || ''}
              onDiagnosisChange={(v) => updateField('diagnosis', v)}
              onIcd10Change={(v) => updateField('icd10_code', v)}
              onAISuggestion={handleAISuggestion}
              disabled={fieldsDisabled}
            />

            {/* Tooth chart — основная рабочая область */}
            <div style={{ marginBottom: 16 }}>
              <Label style={{ display: 'block', marginBottom: 6 }}>
                {t('dental.dental_dvs_chart_label')}
              </Label>
              <TeethChart
                initialData={toothStatus}
                onToothClick={handleToothClick}
                // DENTCHART-FE-002 (audit 3886): in readOnly the chart never
                // calls the mutation callback; the locked-record
                // click → ToothModal inspection is routed through onInspect.
                onInspect={handleToothClick}
                readOnly={fieldsDisabled}
              />
              <ToothSummary toothStatus={toothStatus} />
            </div>

            {/* Collapsible extras */}
            <CollapsibleExtras
              hygieneIndices={emrData.specialty_data?.hygiene_indices || {}}
              onHygieneChange={(field, value) => updateSpecialtyData('hygiene_indices', {
                ...(emrData.specialty_data?.hygiene_indices || {}),
                [field]: value,
              })}
              disabled={fieldsDisabled}
            />

            <VisitProtocolSections
              value={normalizeVisitProtocolRecord(emrData.specialty_data?.visit_protocol)}
              onUpdate={updateVisitProtocol}
              disabled={fieldsDisabled}
            />

            {hasVerifiedVisit && (
              <LabResultsSection
                key={`dental-labs:${labPatientId}:${visitId}`}
                patientId={labPatientId}
                visitId={visitId}
                viewOnly
              />
            )}

            {/* Visit history — read-only */}
            <div style={{ marginTop: 24, paddingTop: 16, borderTop: '1px solid var(--mac-border)' }}>
              <Typography variant="subtitle1" style={{ marginBottom: 12, fontWeight: 600 }}>
                {t('dental.dental_dvs_history_title')}
              </Typography>
              <VisitHistory history={history} loading={historyLoading} />
            </div>
          </div>
        )}
      </Card>

      {/* ToothModal */}
      {toothModalOpen && selectedTooth && (
        <ToothModal
          open={toothModalOpen}
          onClose={() => { setToothModalOpen(false); setSelectedTooth(null); }}
          toothNumber={selectedTooth.number}
          toothData={selectedTooth.data}
          suggestedStatus={selectedTooth.suggestedStatus}
          // RETRO-3966-01 (review 3968): the chart routes locked-record
          // clicks through onInspect into this modal — it must open in
          // inspection-only mode (no editable controls, no Save, no EMR
          // write attempt) whenever the visit screen is read-only.
          readOnly={fieldsDisabled}
          onSave={(data: unknown, rowVersion?: number) => handleToothSave(selectedTooth?.number, data as Record<string, unknown>, rowVersion)}
          visitId={visitId}
        />
      )}

      {/* DENTVISIT-FE-004 (audit 3892): explicit 409 conflict review */}
      {conflictReview && (
        <Dialog open onClose={() => setConflictReview(null)} maxWidth="md" fullWidth>
          <DialogTitle>{t('dental2.visit_conflict_title')}</DialogTitle>
          <DialogContent>
            <Alert type="warning" description={t('dental2.visit_conflict_description')} />
            <div className="dental-flex-col dental-gap-16 dental-mt-16">
              <div>
                <Typography variant="subtitle2" className="dental-text-label dental-text-primary">
                  {t('dental2.visit_conflict_server_version')} (row_version {conflictReview.serverRowVersion})
                </Typography>
                <Typography variant="body2" color="textSecondary">
                  {String(
                    diagnosisMainText((conflictReview.serverDraft as Record<string, unknown>).diagnosis) ||
                    (conflictReview.serverDraft as Record<string, unknown>).anamnesis_morbi ||
                    (conflictReview.serverDraft as Record<string, unknown>).complaints ||
                    ''
                  )}
                </Typography>
              </div>
              <div>
                <Typography variant="subtitle2" className="dental-text-label dental-text-primary">
                  {t('dental2.visit_conflict_local_version')}
                </Typography>
                <Typography variant="body2" color="textSecondary">
                  {String(
                    diagnosisMainText((latestDraftRef.current as Record<string, unknown>).diagnosis) ||
                    (latestDraftRef.current as Record<string, unknown>).anamnesis_morbi ||
                    (latestDraftRef.current as Record<string, unknown>).complaints ||
                    ''
                  )}
                </Typography>
              </div>
            </div>
          </DialogContent>
          <DialogActions>
            <Button variant="outline" onClick={() => setConflictReview(null)}>
              {t('dental.dental_dvs_close')}
            </Button>
            <Button variant="outline" onClick={() => { void resolveConflictKeepLocal(); }} disabled={saving || completing}>
              {t('dental2.visit_conflict_keep_local')}
            </Button>
            <Button variant="primary" onClick={resolveConflictUseServer} disabled={saving || completing}>
              {t('dental2.visit_conflict_use_server')}
            </Button>
          </DialogActions>
        </Dialog>
      )}

      {/* AI Suggestion Dialog */}
      {showAIDialog && isSameVisit(aiDialogVisitId, visitId) && (
        <AISuggestionDialog
          key={String(aiDialogVisitId)}
          open
          onClose={() => {
            if (aiDialogGenerationRef.current === aiDialogGeneration && isSameVisit(currentVisitIdRef.current, aiDialogVisitId)) {
              aiDialogGenerationRef.current += 1;
              setShowAIDialog(false);
              setAIDialogVisitId(null);
            }
          }}
          onApply={(code) => applyAISuggestion(code, aiDialogVisitId, aiDialogGeneration)}
          anamnesis={emrData.anamnesis_morbi || emrData.complaints || ''}
        />
      )}
    </div>
  );
};


export default DentalVisitScreen;

import { VisitNavigation } from './workspace/VisitNavigation';
import { VisitIdentity } from '../common/VisitIdentity';
import { formatRegistrarDateTime } from '../../utils/dateUtils';
import { useTranslation } from '../../i18n/useTranslation';
/**
 * EMRContainerV2 - Modular EMR container using v2 sections
 *
 * Phase 4 Result:
 * - Uses modular sections instead of inline JSX
 * - Legacy single-sheet EMR has been retired
 * - All Phase 1-3 features work (autosave, guards, history, conflict)
 *
 * Phase 6 Additions:
 * - Keyboard shortcuts (Ctrl+S, Ctrl+Z, Ctrl+Y)
 * - Sticky header
 */

import React, { useState, useCallback, useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { useEMR } from '../../hooks/useEMR';
import { useEMRWorkspace } from '../../hooks/useEMRWorkspace';
import type { FollowUp } from '../../api/emrWorkspace';
import { useEMRAutosave } from '../../hooks/useEMRAutosave';
import { useEMRLeaveGuard } from '../../hooks/useEMRLeaveGuard';
import { isRejectedEMRWrite } from './emrWriteResult';
import { useBeforeUnload } from '../../hooks/useNavigationGuard';
import { useEMRKeyboard } from '../../hooks/useEMRKeyboard';
import { useVisitLifecycle } from '../../hooks/useVisitLifecycle';
import { useDebouncedCallback } from '../../hooks/useDebouncedCallback';
import { cacheService, CACHE_CONFIG, CACHE_TAGS } from '../../core/cache';
import { DEBOUNCE } from '../../core/debouncePolicy';
import EMRStatusIndicator from './EMRStatusIndicator';
import EMRSectionSkeleton from './EMRSectionSkeleton';
import EMRHistoryPanel from './EMRHistoryPanel';
import EMRDiffViewer from './EMRDiffViewer';
import EMRConflictDialog from './EMRConflictDialog';
import EMRHelpDialog from './EMRHelpDialog';
import { useAppData } from '../../contexts/AppDataContext';
import { getState as getAuthState, subscribe as subscribeAuth } from '../../stores/auth';
// ADR-0015: use useMcpClient hook instead of importing api/mcpClient directly.
import { useMcpClient } from '../../hooks/useMcpClient';
import { isCanonicalSpecialty, normalizeSpecialty } from '../../utils/emrSpecialty';
import { readSavedEMRForCompletion, emrTextValue } from './emrCompletion';
import { assertMedicalAiSafety, hasMedicalAiSafety } from '../../utils/aiSafety';
// Analytics is handled via handleTelemetry callback

// Import modular sections
import {
    ComplaintsSection,
    AnamnesisMorbiSection,
    AnamnesisVitaeSection,
    ExaminationSection,
    DiagnosisSection,
    TreatmentSection,
    RecommendationsSection,
    NotesSection,
} from './sections';

// Import specialty sections (lazy loaded)
import {
    CardiologySection,
    DermatologySection,
    DentistrySection,
} from './sections/specialty';
import type { DermatologyCosmeticProcedureRecord } from './sections/specialty/DermatologySection';

// P0 fix: LabResultsSection — shows lab panel results to all doctors.
// Previously doctors had no way to see LabReportInstance data; cardiologist
// had a separate manual-entry CardioBloodTest table, derma/dental had nothing.
import LabResultsSection from './sections/LabResultsSection';
import VitalsWidget from './sections/VitalsWidget';
import { FollowUpEditor, WorkspaceSidePanel } from './workspace/VisitHistory';
import { PrescriptionAction } from './workspace/PrescriptionAction';
import { DocumentPreview } from './workspace/DocumentPreview';
import { FieldDictation } from './workspace/FieldDictation';

import './EMRContainerV2.css';
import './workspace/EMRWorkspace.css';
// P-013 fix: shared ConfirmDialog hook replacing window.confirm() calls.
import { useConfirm } from '../common/ConfirmDialog';
// QW-03 (UX audit): replace native alert() in Ghost Mode with notify.warning.
import notify from '../../services/notify';
import { Button, Modal, Textarea } from '../ui/macos';
import logger from '../../utils/logger';

// QW-04 (UX audit): replace emoji toolbar buttons with lucide-react icons
// (consistent with the rest of the app + screen-reader friendly via aria-label).
import {
    HelpCircle,
    PanelTopOpen,
    History,
    Undo2,
    Redo2,
    RefreshCw,
    Save,
    CheckCircle2,
    FilePenLine,
    Ban,
} from 'lucide-react';

/** Only reuse data together with the original verified server envelope. */
export function readVerifiedMedicalAiCache(value: unknown): unknown[] | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const entry = value as { response?: unknown; suggestions?: unknown };
    return hasMedicalAiSafety(entry.response) && Array.isArray(entry.suggestions)
        ? entry.suggestions : null;
}

/**
 * EMRContainerV2 Component
 *
 * @param {Object} props
 * @param {number} props.visitId - Visit ID
 * @param {number} props.patientId - Patient ID
 * @param {string} props.specialty - Canonical specialty key
 * @param {string} props.patientName - Patient name (for sticky header)
 * @param {React.ComponentType} props.ICD10Component - Optional ICD10 autocomplete
 */
interface EMRContainerV2Props {
    visitId: string | number;
    patientId?: string | number | null;
    specialty?: string;
    patientName?: string;
    patientPhone?: string;
    isReadOnly?: boolean;
    /** A direct link may not have a matching row in today's worklist. */
    requireVisitStatus?: boolean;
    /** Opt-in for a doctor's own visits. Review surfaces cannot sign a draft. */
    readOnlyActions?: 'review' | 'completed';
    requireSignatureForCompletion?: boolean;
    completionBusy?: boolean;
    onComplete?: (savedData: Record<string, unknown>) => Promise<void> | void;
    onCompletionBlocked?: () => void;
    ICD10Component?: React.ComponentType<Record<string, unknown>> | null;
    onPersisted?: () => void | Promise<void>;
    onDirtyChange?: (dirty: boolean) => void;
    onOpenCardiacStudy?: (study: 'ecg' | 'echo') => void;
    /** Separate visit actions may read signed records without editing the document. */
    renderVisitActions?: (canRefer: boolean) => React.ReactNode;
}

interface EMRDataShape {
    complaints?: string;
    anamnesis_morbi?: string;
    anamnesis_vitae?: string;
    examination?: string;
    diagnosis?: string;
    treatment?: string;
    recommendations?: string;
    notes?: string;
    icd10_code?: string;
    specialty?: string;
    vitals?: Record<string, unknown>;
    medications?: { text?: string; list?: unknown[]; [key: string]: unknown } | unknown[];
    specialty_data?: Record<string, unknown>;
    patient_age?: string | number;
    patient_gender?: string;
    [key: string]: unknown;
}

/**
 * EMRPROGRESS-FE-001 / EMRAI-FE-001 (audit 3886, round 27): field values can
 * be a plain string OR a structured object (the canonical new-record draft
 * seeds `diagnosis: {main, icd10_code, secondary[]}`). Every consumer that
 * needs the clinical TEXT of a field must go through the canonical
 * `emrTextValue` selector (unit-tested in emrCompletion.test.ts) instead of
 * raw truthiness or string methods on a union type.
 */
type PersistAndSignResult = 'cancelled' | 'save_failed' | 'sign_failed' | 'sign_attempted';

function getSavedRowVersion(value: unknown): number | null {
    if (isRejectedEMRWrite(value)) return null;
    const result = value as Record<string, unknown>;
    if (result.status === 'draft') return null;
    const rowVersion = Number(result.row_version);
    return Number.isInteger(rowVersion) && rowVersion > 0 ? rowVersion : null;
}

function getLabReviewerId(): number | null {
    const { token, profile } = getAuthState();
    const id = profile?.id;
    return token && typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function persistEMRAndRefresh(
    save: (options: Record<string, unknown>) => Promise<unknown>,
    onPersisted?: () => void | Promise<void>,
    options: Record<string, unknown> = {},
): Promise<unknown> {
    const result = await save(options);
    if (!isRejectedEMRWrite(result)) {
        try {
            await onPersisted?.();
        } catch {
            // A parent refresh failure must not turn a successful save into a failure.
        }
    }
    return result;
}

export async function persistAndSignEMR(actions: {
    confirm: () => Promise<boolean>;
    save: (options: Record<string, unknown>) => Promise<unknown>;
    sign: (options: { rowVersion: number; data?: Record<string, unknown> }) => Promise<unknown>;
    onPersisted?: () => void | Promise<void>;
}): Promise<PersistAndSignResult> {
    let confirmed: boolean;
    try {
        confirmed = await actions.confirm();
    } catch {
        return 'cancelled';
    }
    if (!confirmed) return 'cancelled';

    let saved: unknown;
    try {
        saved = await actions.save({ isDraft: false });
    } catch {
        return 'save_failed';
    }

    const rowVersion = getSavedRowVersion(saved);
    if (rowVersion === null) return 'save_failed';

    const refreshStatus = async () => {
        try {
            await actions.onPersisted?.();
        } catch {
            // Parent refresh failures must not change the EMR persistence result.
        }
    };

    try {
        const savedData = (saved as { data?: Record<string, unknown> }).data;
        const signed = await actions.sign(savedData ? { rowVersion, data: savedData } : { rowVersion });
        await refreshStatus();
        return isRejectedEMRWrite(signed) ? 'sign_failed' : 'sign_attempted';
    } catch {
        await refreshStatus();
        return 'sign_failed';
    }
}

export async function signSavedEMR(actions: {
    confirm: () => Promise<boolean>;
    rowVersion: number | null;
    sign: (options: { rowVersion: number }) => Promise<unknown>;
}): Promise<'cancelled' | 'sign_failed' | 'sign_attempted'> {
    let confirmed: boolean;
    try {
        confirmed = await actions.confirm();
    } catch {
        confirmed = false;
    }
    if (!confirmed) return 'cancelled';
    if (!Number.isInteger(actions.rowVersion) || !actions.rowVersion || actions.rowVersion < 1) {
        return 'sign_failed';
    }

    try {
        const signed = await actions.sign({ rowVersion: actions.rowVersion });
        return isRejectedEMRWrite(signed) ? 'sign_failed' : 'sign_attempted';
    } catch {
        return 'sign_failed';
    }
}

interface EMRHookResult {
    emr: { id?: string | number; visit_id?: number; patient_id?: number; status?: string; data?: Record<string, unknown>; signed_at?: string; signed_by?: number } | null;
    data: EMRDataShape | null;
    status: string;
    isDirty: boolean;
    isLoading: boolean;
    lastSaved: string | null;
    conflict: unknown;
    error: unknown;
    isSaving: boolean;
    isSigned: boolean;
    isAmended: boolean;
    accessDenied: boolean;
    patientContextChanged: boolean;
    // RETRO-4007-01: the record was finalized on the server while the
    // local editor held the stale in_progress draft.
    serverFinalized: boolean;
    version: number | null;
    rowVersion: number;
    canUndo: boolean;
    canUndoTreatmentInsertion: boolean;
    canRedo: boolean;
    loadEMR: (forceRefresh?: boolean) => Promise<unknown>;
    saveEMR: (opts?: Record<string, unknown>) => Promise<unknown>;
    signEMR: (opts?: { rowVersion?: number; data?: Record<string, unknown> }) => Promise<unknown>;
    amendEMR: (reason: string, opts?: { data?: Record<string, unknown> }) => Promise<unknown>;
    setField: (field: string, value: unknown, source?: Record<string, unknown>) => void;
    setNestedField: (path: string, value: unknown) => void;
    undo: () => void;
    redo: () => void;
    reloadFromServer: () => Promise<unknown>;
}

function ageAtVisit(birthDate: unknown, visitDate: unknown): number | null {
    const dateParts = (value: unknown): [number, number, number] | null => {
        const raw = String(value ?? '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
        const parts = raw.split('-').map(Number) as [number, number, number];
        const [year, month, day] = parts;
        const date = new Date(Date.UTC(year, month - 1, day));
        if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
        return parts;
    };
    const birth = dateParts(birthDate);
    if (!birth) return null;
    const reference = dateParts(visitDate) ?? (() => {
        const today = new Date();
        return [today.getFullYear(), today.getMonth() + 1, today.getDate()] as [number, number, number];
    })();
    let age = reference[0] - birth[0];
    if (reference[1] < birth[1] || (reference[1] === birth[1] && reference[2] < birth[2])) age -= 1;
    return age >= 0 ? age : null;
}

export function EMRContainerV2({
    visitId,
    patientId = null,
    patientName,
    patientPhone,
    specialty,
    isReadOnly: requestedReadOnly = false,
    readOnlyActions: requestedActions,
    requireVisitStatus = false,
    requireSignatureForCompletion = false,
    completionBusy = false,
    onComplete,
    onCompletionBlocked,
    ICD10Component = null,
    onPersisted,
    onDirtyChange,
    onOpenCardiacStudy,
    renderVisitActions,
}: EMRContainerV2Props) {
    // P-013 fix: shared ConfirmDialog hook (replaces 1 window.confirm() call).
    const [confirm, confirmDialog] = useConfirm();
    const { t: rawT } = useTranslation();
  const t = rawT;
    // ADR-0015: MCP API accessed via hook, not direct import.
    const mcpAPI = useMcpClient();
    const canonicalSpecialty = normalizeSpecialty(specialty);
    const workspaceState = useEMRWorkspace(visitId, patientId);
    const workspace = workspaceState.status === 'ready' ? workspaceState.data : undefined;
    // A document's status cannot tell us whether the visit is still active.
    const visitStatus = workspace && String(workspace.visit.id) === String(visitId)
        && String(workspace.patient.id) === String(patientId)
        ? workspace.visit.status?.trim().toLowerCase() : undefined;
    const closedVisit = ['closed', 'completed', 'served', 'done'].includes(visitStatus ?? '');
    const awaitingActiveVisit = requireVisitStatus && visitStatus !== 'open' && visitStatus !== 'in_progress';
    const isReadOnly = requestedReadOnly || closedVisit || awaitingActiveVisit;
    const readOnlyActions = requestedReadOnly ? requestedActions : isReadOnly ? 'review' : undefined;
    const {
        emr,
        data,
        status,
        isDirty,
        isLoading,
        lastSaved,
        conflict,
        error,
        isSaving,
        isSigned,
        isAmended,
        accessDenied,
        patientContextChanged,
        serverFinalized,
        version,
        rowVersion,
        canUndo,
        canUndoTreatmentInsertion,
        canRedo,
        loadEMR,
        saveEMR,
        signEMR,
        amendEMR,
        setField,
        setNestedField,
        undo,
        redo,
        reloadFromServer,
    } = useEMR(visitId, { specialty: canonicalSpecialty, patientId }) as EMRHookResult;
    const sessionEnded = accessDenied && typeof error === 'object' && error !== null
        && 'status' in error && error.status === 401;
    const sessionNotice = isDirty ? t('emr_workspace.session_ended_dirty') : t('emr_workspace.session_ended');
    const savedPatientAge = data?.patient_age;
    const patientAge = savedPatientAge !== undefined && savedPatientAge !== null && String(savedPatientAge).trim()
        ? String(savedPatientAge).trim()
        : ageAtVisit(workspace?.patient.birth_date, workspace?.visit.date);
    const identityBlocked = patientContextChanged || (emr?.patient_id != null && patientId != null
        && String(emr.patient_id) !== String(patientId));
    const storedMedications = data?.medications;
    const legacyMedicationList = Array.isArray(storedMedications);
    const medicationSection = legacyMedicationList ? { list: storedMedications } : storedMedications;
    const medications = Array.isArray(medicationSection?.list) ? medicationSection.list : [];
    const followUp = data?.follow_up && typeof data.follow_up === 'object' ? data.follow_up as FollowUp : {};
    const [isPreparingCompletion, setIsPreparingCompletion] = useState(false);
    const [isSigning, setIsSigning] = useState(false);
    const signingScopeRef = useRef<object | null>(null);
    const completionScopeRef = useRef({ visitId, patientId, active: true });
    const editingDisabled = isReadOnly || isSigned || isAmended || isPreparingCompletion || completionBusy || isSigning || accessDenied || identityBlocked;
    // useEMR represents a new, unsaved chart as an id-less 404 draft. Its
    // identity comes only from the server workspace. Saved charts must agree.
    const newDraft = emr?.status === 'draft' && rowVersion === 0 && emr.id == null
        && emr.visit_id == null && emr.patient_id == null;
    const verifiedVisit = workspace && emr && !accessDenied && !error && !identityBlocked
        && Number.isSafeInteger(workspace.visit.id) && workspace.visit.id > 0
        && Number.isSafeInteger(workspace.patient.id) && workspace.patient.id > 0
        && String(workspace.visit.id) === String(visitId) && String(workspace.patient.id) === String(patientId)
        && (newDraft || (workspace.visit.id === emr.visit_id && workspace.patient.id === emr.patient_id));
    // Issuing a separate prescription does not edit the signed document.
    const prescriptionBlocked = isSigned || isAmended
        ? isReadOnly || isPreparingCompletion || completionBusy || isSigning || accessDenied
            || isLoading || serverFinalized || !workspace || !emr?.id || !version || version <= 0
            || workspace.visit.id !== emr.visit_id || workspace.patient.id !== emr.patient_id
            || String(workspace.visit.id) !== String(visitId) || String(workspace.patient.id) !== String(patientId)
            || (workspace.visit.status !== 'open' && workspace.visit.status !== 'in_progress')
        : editingDisabled;
    // EMRAMEND-FE-001 (audit 3886 round 17): the amendment workflow must be
    // REACHABLE on the very records it exists for (signed, and — after round
    // 16 — amended ones eligible for a repeat reasoned correction). The old
    // `editingDisabled` (which includes isSigned) permanently disabled the
    // «Внести поправку» button on every signed EMR, making the backend's
    // reasoned amendment path dead UI. Amendment stays blocked only for
    // read-only observers and while a completion transaction is running.
    // RETRO-4007-01 (post-merge re-review of 4007): serverFinalized joins the
    // reachability set — a FINALIZED_STATE 409 / legacy signed 400 arrives
    // while the LOCAL isSigned/isAmended flags are still false, and the
    // container must render the amendment branch for exactly that window
    // (the stale-local draft is preserved; the reasoned amendment is the
    // sanctioned pathway onto the server's signed record).
    const reviewFinalized = isReadOnly && !!readOnlyActions && (isSigned || isAmended)
        && !!workspace && ['in_progress', 'closed', 'completed', 'served', 'done'].includes(workspace.visit.status)
        && String(workspace.visit.id) === String(visitId) && String(workspace.patient.id) === String(patientId)
        && String(emr?.visit_id) === String(visitId) && String(emr?.patient_id) === String(patientId)
        && rowVersion > 0;
    const amendAllowed = (isSigned || isAmended || serverFinalized) && (!isReadOnly || reviewFinalized)
        && !identityBlocked && !isPreparingCompletion && !completionBusy && !accessDenied;
    const savedEMRStatus = String(emr?.status ?? '').trim().toLowerCase();
    const saveActionId = useId();
    const signaturePending = requireSignatureForCompletion && !isSigned && !isAmended;
    const requiresSave = isDirty || !emr?.id || savedEMRStatus === 'draft';
    const canSignReadOnly = isReadOnly
        && readOnlyActions !== 'review'
        && !isAmended
        && Boolean(emr?.id)
        && savedEMRStatus !== ''
        && savedEMRStatus !== 'draft'
        && !isDirty
        && !isLoading
        && !isSaving
        && !isSigned
        && !accessDenied
        && !conflict
        && version !== null
        && version > 0
        && rowVersion > 0;

    useEffect(() => {
        const scope = { visitId, patientId, active: !identityBlocked };
        completionScopeRef.current = scope;
        return () => {
            scope.active = false;
        };
    }, [visitId, patientId, identityBlocked]);

    // Get current user (doctor) for history/AI suggestions
    const { currentUser } = useAppData() as { currentUser?: { id?: string | number | null } };
    const doctorId = currentUser?.id;
    const labReviewerId = useSyncExternalStore(subscribeAuth, getLabReviewerId, () => null);

    // Autosave setup
    const { lastAutosave, config: autosaveConfig, suppressOnDiscard } = useEMRAutosave({
        isDirty,
        isSaving,
        isSigned,
        status,
        saveEMR,
        debounceMs: DEBOUNCE.autosave,
        maxWaitMs: 30000,
        enabled: Boolean(emr) && !editingDisabled && !accessDenied,
    });

    // Local UI state
    const actionMenuTrigger = useRef<HTMLElement>(null);
    const [showHistory, setShowHistory] = useState(false);
    const [showHelp, setShowHelp] = useState(false);
    const [selectedVersion, setSelectedVersion] = useState<string | number | null>(null);
    const [showDiff, setShowDiff] = useState(false);
    const [amendReason, setAmendReason] = useState('');
    const [showAmendForm, setShowAmendForm] = useState(false);
    const [confirmAmendDiscard, setConfirmAmendDiscard] = useState(false);
    const [amendField, setAmendField] = useState<'complaints' | 'examination' | 'recommendations' | 'notes'>('notes');
    const [amendPatch, setAmendPatch] = useState<Record<string, string>>({});
    const [amendError, setAmendError] = useState(false);
    const [amendConflictVersion, setAmendConflictVersion] = useState<number | null>(null);
    const amendConflict = amendConflictVersion !== null && amendConflictVersion === rowVersion;
    const [amendReloading, setAmendReloading] = useState(false);
    const amending = useRef(false);
    const [showPreview, setShowPreview] = useState(false);
    const [experimentalGhostMode, setExperimentalGhostMode] = useState(false);

    useEffect(() => {
        setShowHistory(false);
        setSelectedVersion(null);
        setShowDiff(false);
        setShowAmendForm(false);
        setConfirmAmendDiscard(false);
        setAmendPatch({});
        setAmendReason('');
        setAmendError(false);
        setAmendConflictVersion(null);
        setAmendReloading(false);
        setShowPreview(false);
        if (identityBlocked) cacheService.invalidateByVisit(visitId);
    }, [identityBlocked, visitId, patientId]);

    // AI Suggestions state — keyed by EMR field name (examination/diagnosis/treatment).
    const [aiSuggestions, setAiSuggestions] = useState<Record<string, unknown[]>>({});
    const [aiLoading, setAiLoading] = useState<Record<string, boolean>>({});
    // A response belongs to the complete clinical input, not merely a visit.
    // Replacing the scope during render invalidates in-flight responses even
    // before effects run, including when the new input never starts a request.
    const aiContextKey = JSON.stringify([
        visitId, patientId, data?.specialty, emrTextValue(data?.complaints),
        emrTextValue(data?.diagnosis), data?.patient_age, data?.patient_gender,
    ]);
    const aiScopeRef = useRef({ key: aiContextKey, active: true, versions: {} as Record<string, number> });
    if (aiScopeRef.current.key !== aiContextKey) {
        aiScopeRef.current = { key: aiContextKey, active: true, versions: {} };
    }
    useEffect(() => {
        const scope = aiScopeRef.current;
        scope.active = true;
        setAiSuggestions({});
        setAiLoading({});
        return () => { scope.active = false; };
    }, [aiContextKey]);

    // 🔄 Visit Lifecycle Management - критично для безопасности данных
    const visitLifecycle = useVisitLifecycle(visitId, patientId ?? 0, {
        invalidateCacheOnChange: true,
        onVisitChange: ({ prevVisitId, newVisitId }) => {
            // Очищаем AI-состояние при смене визита
            setAiSuggestions({});
            setAiLoading({});
            // EMRHIST-FE-002 (audit 3886, round 19): инвариантные diff-виджеты
            // сбрасываются вместе со сменой визита — выбранная версия и
            // открытый overlay сравнения не переживают переход к другому
            // пациенту/визиту (поздние ответы старого визита отбрасываются
            // самими панелями, но контейнер не должен оставлять выбранный
            // снапшот чужого визита в state).
            setSelectedVersion(null);
            setShowDiff(false);
            logger.info('[EMR] Visit changed', { prevVisitId, newVisitId });
        },
        onCleanup: () => {
            // Дополнительная очистка при размонтировании
            setExperimentalGhostMode(false);
        },
    });
    const { getAbortSignal } = visitLifecycle;

    // Cache EMR snapshot for the current visit
    useEffect(() => {
        if (visitId && data && !identityBlocked) {
            cacheService.cacheEMR(visitId, data);
        }
    }, [visitId, data, identityBlocked]);

    // 🔒 1. Strict Rules for Ghost Mode
    // Auto-disable if signed, amended, or conflict occurs
    React.useEffect(() => {
        if (isSigned || isAmended || conflict || isReadOnly || isPreparingCompletion || completionBusy) {
            setExperimentalGhostMode(false);
        }
    }, [isSigned, isAmended, conflict, isReadOnly, isPreparingCompletion, completionBusy]);

    // Auto-disable on visit change
    React.useEffect(() => {
        setExperimentalGhostMode(false);
    }, [visitId]);

    const buildAiCacheKey = useCallback((fieldName: string) => {
        const specialty = data?.specialty || 'general';
        // EMRAI-FE-001 (audit 3886 round 27): complaints/diagnosis may be the
        // structured diagnosis OBJECT — .trim() on it threw a TypeError before
        // the request even started. Normalize through the canonical selector.
        const complaints = emrTextValue(data?.complaints).trim().toLowerCase();
        const diagnosis = emrTextValue(data?.diagnosis).trim().toLowerCase();
        const patientAge = typeof data?.patient_age === 'number' ? data?.patient_age : String(data?.patient_age ?? '');
        const patientGender = typeof data?.patient_gender === 'string' ? data?.patient_gender : String(data?.patient_gender ?? '');
        return cacheService.generateKey(
            'ai-safety-v1',
            visitId,
            patientId,
            fieldName,
            specialty,
            complaints,
            diagnosis,
            patientAge,
            patientGender
        );
    }, [visitId, patientId, data?.specialty, data?.complaints, data?.diagnosis, data?.patient_age, data?.patient_gender]);

    const buildAiTags = useCallback(() => {
        const tags = [CACHE_TAGS.aiAnalysis];
        if (visitId) tags.push(CACHE_TAGS.visit(visitId));
        if (patientId) tags.push(CACHE_TAGS.patient(patientId));
        return tags;
    }, [visitId, patientId]);

    // Handle Telemetry
    const handleTelemetry = useCallback((event: { type?: string; payload?: Record<string, unknown> }) => {
        // Log minimal counters
        // ghost.enabled, ghost.accepted, ghost.dismissed, history.accepted
        if (event && event.type) {
            if (process.env.NODE_ENV === 'development') {
                logger.info('[EMR Telemetry]', event);
            }
            // In production: send to analytics backend
        }
    }, []);

    // Handle AI Request - calls MCP API for suggestions
    const handleRequestAI = useCallback(async (fieldName: string) => {
        const scope = aiScopeRef.current;
        const version = (scope.versions[fieldName] ?? 0) + 1;
        scope.versions[fieldName] = version;
        const isCurrent = () => aiScopeRef.current === scope && scope.active
            && scope.versions[fieldName] === version;
        // EMRAI-FE-001: same normalization applies to the debug preview —
        // `substring` on an object value would throw the same way.
        const complaintsPreviewText = emrTextValue(data?.complaints);
        logger.info('[EMR AI Request]', { fieldName, complaintsLength: complaintsPreviewText.length });
        handleTelemetry({ type: 'ai.requested', payload: { fieldName } });

        const cacheKey = buildAiCacheKey(fieldName);
        setAiSuggestions(prev => ({ ...prev, [fieldName]: [] }));
        const cachedSuggestions = readVerifiedMedicalAiCache(cacheService.get(cacheKey));
        if (cachedSuggestions) {
            setAiSuggestions(prev => ({ ...prev, [fieldName]: cachedSuggestions }));
            setAiLoading(prev => ({ ...prev, [fieldName]: false }));
            handleTelemetry({ type: 'ai.cache.hit', payload: { fieldName } });
            return;
        }

        // Set loading state for this field
        setAiLoading(prev => ({ ...prev, [fieldName]: true }));

        try {
            type AiSuggestion = {
                code?: string;
                id?: string;
                label?: string;
                name?: string;
                description?: string;
                confidence?: number;
            };
            type AiResult = {
                debug_meta?: unknown;
                data?: {
                    suggestions?: AiSuggestion[];
                    examination_plan?: string;
                    treatment_suggestion?: string;
                    recommendations?: unknown;
                } & Record<string, unknown>;
                suggestions?: AiSuggestion[];
            } & Record<string, unknown>;
            type FormattedSuggestion = {
                id: string;
                content: string;
                source: string;
                confidence: number;
                meta?: Record<string, unknown>;
            };
            let result: AiResult | undefined;
            const specialty = data?.specialty || 'general';
            const requestOptions = { signal: getAbortSignal() };

            switch (fieldName) {
                case 'diagnosis': {
                    // EMRAI-FE-001 (audit 3886 round 27): send the normalized
                    // diagnosis TEXT — the structured object must never reach
                    // the request body, and an absent main must be ''.
                    const diagnosisText = emrTextValue(data?.diagnosis);
                    const complaintsText = emrTextValue(data?.complaints);
                    // Use ICD-10 suggestions
                    result = await mcpAPI.suggestICD10({
                        symptoms: complaintsText ? [complaintsText] : [],
                        diagnosis: diagnosisText,
                        specialty,
                        maxSuggestions: 5
                    }, requestOptions) as AiResult;
                    if (requestOptions.signal.aborted || !isCurrent()) return;
                    assertMedicalAiSafety(result);

                    // Handle wrapped response: {status, data: {suggestions: [...]}}
                    const icd10Data: AiResult['data'] | AiResult | undefined = result?.data || result;

                    // Backend now returns structured JSON: {suggestions: [{code, label, confidence}]}
                    const suggestions: AiSuggestion[] = (icd10Data && 'suggestions' in icd10Data ? icd10Data.suggestions : undefined) || [];

                    if (suggestions.length > 0) {
                        const formattedSuggestions: FormattedSuggestion[] = suggestions.map(s => ({
                            id: s.code || s.id || '',
                            content: `${s.code || ''} - ${s.label || s.name || s.description || ''}`,
                            source: 'ai',
                            confidence: s.confidence || 0.8,
                            meta: { code: s.code, label: s.label }
                        }));
                        setAiSuggestions(prev => ({
                            ...prev,
                            [fieldName]: formattedSuggestions
                        }));
                        cacheService.set(cacheKey, { response: result, suggestions: formattedSuggestions }, {
                            ttl: CACHE_CONFIG.aiTTL,
                            tags: buildAiTags(),
                        });
                    } else {
                        logger.info('[EMR AI] No ICD-10 suggestions returned');
                    }
                    break;
                }

                case 'examination':
                case 'treatment': {
                    // Use complaint analysis for general suggestions
                    // EMRAI-FE-001: normalize before the request — an object
                    // complaints value would be sent as raw JSON otherwise.
                    const complaintsText = emrTextValue(data?.complaints);
                    if (complaintsText) {
                        result = await mcpAPI.analyzeComplaint({
                            complaint: complaintsText,
                            patientAge: data?.patient_age,
                            patientGender: data?.patient_gender
                        }, requestOptions) as AiResult;
                        if (requestOptions.signal.aborted || !isCurrent()) return;
                        assertMedicalAiSafety(result);

                        const analysisData: AiResult['data'] | AiResult | undefined = result?.data || result;
                        if (analysisData) {
                            const fieldSuggestions: FormattedSuggestion[] = [];
                            if (fieldName === 'examination' && 'examination_plan' in analysisData && analysisData.examination_plan) {
                                fieldSuggestions.push({
                                    id: 'exam-1',
                                    content: String(analysisData.examination_plan),
                                    source: 'ai',
                                    confidence: 0.8
                                });
                            }
                            if (fieldName === 'treatment' && 'treatment_suggestion' in analysisData && analysisData.treatment_suggestion) {
                                fieldSuggestions.push({
                                    id: 'treat-1',
                                    content: String(analysisData.treatment_suggestion),
                                    source: 'ai',
                                    confidence: 0.8
                                });
                            }
                            // Also check for recommendations field
                            if ('recommendations' in analysisData && analysisData.recommendations) {
                                fieldSuggestions.push({
                                    id: 'rec-1',
                                    content: typeof analysisData.recommendations === 'string'
                                        ? analysisData.recommendations
                                        : JSON.stringify(analysisData.recommendations),
                                    source: 'ai',
                                    confidence: 0.7
                                });
                            }
                            if (fieldSuggestions.length > 0) {
                                setAiSuggestions(prev => ({ ...prev, [fieldName]: fieldSuggestions }));
                                cacheService.set(cacheKey, { response: result, suggestions: fieldSuggestions }, {
                                    ttl: CACHE_CONFIG.aiTTL,
                                    tags: buildAiTags(),
                                });
                            }
                        }
                    } else {
                        // ⚠️ ВАЖНО: Никогда не молчать!
                        // Показать пользователю, почему AI не работает
                        setAiSuggestions(prev => ({
                            ...prev,
                            [fieldName]: [{
                                id: 'info-no-complaints',
                                content: t('misc.emr_ai_no_complaints'),
                                source: 'info',
                                confidence: 0,
                                isInfo: true  // Marking as info, not a real suggestion
                            }]
                        }));
                        logger.info('[EMR AI] No complaints to analyze - showing info message');
                    }
                    break;
                }

                default:
                    logger.info('[EMR AI] No AI handler for field:', fieldName);
            }
        } catch (err) {
            if (!isCurrent()) return;
            const errObj = err as { name?: string; code?: string; message?: string };
            if (errObj?.name === 'CanceledError' || errObj?.code === 'ERR_CANCELED') {
                return;
            }
            logger.error('[EMR AI Error]', err);
            handleTelemetry({ type: 'ai.error', payload: { fieldName, error: errObj?.message } });
        } finally {
            if (isCurrent()) setAiLoading(prev => ({ ...prev, [fieldName]: false }));
        }
    }, [
        data?.specialty,
        data?.complaints,
        data?.diagnosis,
        data?.patient_age,
        data?.patient_gender,
        handleTelemetry,
        buildAiCacheKey,
        buildAiTags,
        getAbortSignal
    ]);

    const debouncedRequestAI = useDebouncedCallback(handleRequestAI, 'ai', [handleRequestAI]);

    useEffect(() => {
        debouncedRequestAI.cancel?.();
    }, [visitId, debouncedRequestAI]);

    // Toggle Ghost Mode with validation
    const toggleGhostMode = () => {
        if (isSigned || isAmended || isReadOnly || isPreparingCompletion || completionBusy) {
            // QW-03 (UX audit): replaced native alert() with notify.warning to keep
            // the visual style consistent with the rest of the app and to avoid
            // blocking the main thread.
            notify.warning(t('misc.emr_ghost_unavailable'));
            return;
        }
        const newValue = !experimentalGhostMode;
        setExperimentalGhostMode(newValue);
        handleTelemetry({ type: 'ghost.enabled', payload: { enabled: newValue } });
    };

    // Field change handlers
    const handleFieldChange = useCallback((field: string) => (value: unknown, source?: Record<string, unknown>) => {
        if (!editingDisabled && signingScopeRef.current !== completionScopeRef.current) setField(field, value, source);
    }, [editingDisabled, setField]);

    const handleNestedFieldChange = useCallback((path: string) => (value: unknown) => {
        setNestedField(path, value);
    }, [setNestedField]);

    // EMRDIAG-FE-001/002 (audit 3886 round 18): the visible ICD-10 field must
    // read and write the CANONICAL nested diagnosis.icd10_code (the backend
    // prefers it when materializing the searchable code), mirror to the legacy
    // flat field so older consumers stay in agreement, and never clobber
    // diagnosis.main / secondary[]. A legacy string diagnosis is migrated to
    // the structured shape on first edit.
    const structuredDiagnosis = data && typeof (data as Record<string, unknown>).diagnosis === 'object'
        && (data as Record<string, unknown>).diagnosis !== null
        ? (data as Record<string, unknown>).diagnosis as Record<string, unknown>
        : null;
    const canonicalIcd10Code = (structuredDiagnosis?.icd10_code as string | undefined)
        || ((data as Record<string, unknown> | null)?.icd10_code as string | undefined)
        || '';
    const handleCanonicalIcd10Change = useCallback((value: string) => {
        const currentDiagnosis = (data as Record<string, unknown> | null)?.diagnosis;
        if (typeof currentDiagnosis === 'string') {
            // Legacy flat diagnosis string — migrate to the structured shape,
            // preserving the visible main text, before setting the code.
            setNestedField('diagnosis', { main: currentDiagnosis });
        }
        setNestedField('diagnosis.icd10_code', value);
        setField('icd10_code', value);
    }, [data, setNestedField, setField]);

    const refreshParentStatus = useCallback(async () => {
        try {
            await onPersisted?.();
        } catch {
            logger.warn('[EMR] Parent status refresh failed after persistence');
        }
    }, [onPersisted]);

    const saveManually = useCallback(async (options: Record<string, unknown> = {}) => {
        return persistEMRAndRefresh(saveEMR, refreshParentStatus, options);
    }, [refreshParentStatus, saveEMR]);

    // Actions
    const handleSign = useCallback(async () => {
        const scope = completionScopeRef.current;
        if (isSigned || isAmended || serverFinalized || showAmendForm
            || (isReadOnly && !canSignReadOnly) || isPreparingCompletion || completionBusy
            || isSaving || signingScopeRef.current === scope || accessDenied || conflict) return;
        signingScopeRef.current = scope;
        setIsSigning(true);
        const confirmSigning = () => confirm({
            title: t('misc.emr_sign_title'),
            message: t('misc.emr_sign_message'),
            description: t('misc.emr_sign_desc'),
            confirmLabel: t('misc.emr_sign_confirm'),
            cancelLabel: t('misc.cancel'),
            intent: 'primary',
        });
        // R34 (PR 3433, P2 fix): the read-only sign path must use the optimistic-lock
        // token (row_version), NOT the clinical revision (version). signSavedEMR
        // validates the token; persistAndSignEMR derives row_version from the save
        // response itself and refreshes the parent status after persisting.
        let result: PersistAndSignResult;
        const sign: typeof signEMR = (options) => scope.active ? signEMR(options) : Promise.resolve(null);
        try {
            result = isReadOnly
                ? await signSavedEMR({ confirm: confirmSigning, rowVersion, sign })
                : await persistAndSignEMR({
                    confirm: confirmSigning,
                    save: (options) => scope.active ? saveEMR(options) : Promise.resolve(null),
                    sign,
                    onPersisted: () => scope.active ? refreshParentStatus() : undefined,
                });
        } finally {
            if (signingScopeRef.current === scope) {
                signingScopeRef.current = null;
                setIsSigning(false);
            }
        }
        if (result === 'save_failed') {
            logger.error('[EMR] Save-and-sign stopped because the save did not return a valid non-draft version');
        } else if (result === 'sign_failed') {
            logger.error('[EMR] Signing stopped because the signing request failed');
        }
    }, [
        saveEMR,
        signEMR,
        confirm,
        t,
        isSigned,
        isAmended,
        serverFinalized,
        showAmendForm,
        isReadOnly,
        isPreparingCompletion,
        completionBusy,
        isSaving,
        accessDenied,
        conflict,
        canSignReadOnly,
        rowVersion,
        refreshParentStatus,
    ]);

    const handleCompleteVisit = useCallback(async () => {
        if (
            !onComplete
            || signaturePending
            || isReadOnly
            || isPreparingCompletion
            || completionBusy
            || signingScopeRef.current === completionScopeRef.current
            || isLoading
            || isSaving
            || accessDenied
            || conflict
            || !emr
            || (isSigned && isDirty)
        ) {
            return;
        }

        const completionScope = completionScopeRef.current;
        setIsPreparingCompletion(true);
        try {
            const savedData = await readSavedEMRForCompletion({
                shouldSave:
                    isDirty
                    || !emr.id
                    || String(emr.status ?? '').trim().toLowerCase() === 'draft',
                save: () => saveEMR({ isDraft: false }),
                reload: () => loadEMR(true),
            });
            if (!completionScope.active || completionScope.visitId !== visitId) return;
            await onComplete(savedData);
        } catch {
            onCompletionBlocked?.();
        } finally {
            setIsPreparingCompletion(false);
        }
    }, [
        onComplete,
        signaturePending,
        isReadOnly,
        isPreparingCompletion,
        completionBusy,
        isLoading,
        isSaving,
        accessDenied,
        conflict,
        emr,
        isSigned,
        isDirty,
        saveEMR,
        loadEMR,
        onCompletionBlocked,
        visitId,
    ]);

    const changedFields = Object.entries(amendPatch).filter(([key, value]) =>
        value.trim() !== emrTextValue(data?.[key]).trim());
    const amendmentDirty = showAmendForm && (changedFields.length > 0 || Boolean(amendReason.trim()));
    const canAmend = amendAllowed && !isSaving && !isLoading && !amendReloading && !amendConflict
        && changedFields.length > 0 && Array.from(amendReason.trim()).length >= 10;

    const clearAmendment = () => {
        setShowAmendForm(false);
        setConfirmAmendDiscard(false);
        setAmendPatch({});
        setAmendReason('');
        setAmendError(false);
    };

    const reloadAmendment = async () => {
        const scope = completionScopeRef.current;
        setAmendReloading(true);
        setAmendError(false);
        const refreshed = await reloadFromServer().catch(() => null);
        if (!scope.active) return;
        setAmendReloading(false);
        if (isRejectedEMRWrite(refreshed) || (refreshed as { stale?: boolean }).stale) {
            setAmendError(true);
            return;
        }
        clearAmendment();
        setAmendConflictVersion(null);
        workspaceState.reload();
    };

    const handleAmend = async () => {
        if (!canAmend || amending.current || !data) return;
        const scope = completionScopeRef.current;
        amending.current = true;
        setAmendError(false);
        try {
            const result = await amendEMR(amendReason.trim(), { data: { ...data, ...Object.fromEntries(changedFields) } });
            if (!scope.active) return;
            if (result && typeof result === 'object' && 'conflict' in result && result.conflict) {
                setAmendConflictVersion(rowVersion);
                return;
            }
            if (isRejectedEMRWrite(result)) {
                setAmendError(true);
                return;
            }
            clearAmendment();
            await refreshParentStatus();
            return scope.active ? result : null;
        } catch {
            if (scope.active) setAmendError(true);
        } finally {
            amending.current = false;
        }
    };

    const requestCloseAmendment = () => {
        if (isSaving || amending.current || amendReloading) return;
        if (amendmentDirty) setConfirmAmendDiscard(true);
        else clearAmendment();
    };

    // An amendment is local to its dialog, even on a read-only review surface.
    // Only explicit Save and leave may submit it, through the same validation
    // and acknowledged amendment write as the dialog. Never autosave it as a draft.
    const hasUnsavedChanges = isDirty || amendmentDirty;
    useEMRLeaveGuard({
        visitId,
        isDirty: hasUnsavedChanges,
        isSaving: isSaving || amendReloading,
        saveEMR: amendmentDirty ? handleAmend : saveEMR,
        reloadFromServer,
        onDiscard: () => {
            // Suppress unmount autosave synchronously, before baseline reload.
            suppressOnDiscard();
            if (showAmendForm) clearAmendment();
        },
        enabled: !identityBlocked && (amendmentDirty || (!isReadOnly && !accessDenied)),
    });
    useBeforeUnload(hasUnsavedChanges);
    useEffect(() => {
        onDirtyChange?.(hasUnsavedChanges);
        return () => {
            onDirtyChange?.(false);
        };
    }, [hasUnsavedChanges, onDirtyChange]);

    // Keyboard shortcuts (must be after handleSign declaration)
    useEMRKeyboard({
        onSave: () => saveManually(),
        onUndo: undo,
        onRedo: redo,
        onSign: handleSign,
        canUndo: canUndo && !editingDisabled,
        canRedo: canRedo && !editingDisabled,
        canSave: isDirty && !isSaving && !editingDisabled,
        canSign: !isDirty && !isSaving && !isSigned && !isAmended && !serverFinalized
            && (!isReadOnly || canSignReadOnly) && !completionBusy,
        enabled: (!isReadOnly || canSignReadOnly) && !isPreparingCompletion && !completionBusy
            && !conflict && !identityBlocked && !showAmendForm,
    });

    if (!visitId) {
        return (
            <div className="emr-v2-container">
                <div className="emr-v2-main">
                    <div className="emr-v2-actions">
                        {t('misc.emr_err_visit_id')}
                    </div>
                </div>
            </div>
        );
    }

    if (!specialty || !isCanonicalSpecialty(canonicalSpecialty)) {
        return (
            <div className="emr-v2-container">
                <div className="emr-v2-main">
                    <div className="emr-v2-actions">
                        {t('misc.emr_err_specialty')}
                    </div>
                </div>
            </div>
        );
    }

    if (identityBlocked) {
        return (
            <div className="emr-v2-container">
                <p role="alert">{t('emr_workspace.patient_context_changed')}</p>
                <Button type="button" variant="ghost" onClick={() => void reloadFromServer().catch(() => undefined)}>
                    {t('emr_workspace.retry')}
                </Button>
            </div>
        );
    }

    // PR-UI-12-3 (plan §PR-UI-12 item 1: "EMR sections — skeleton loading"):
    // while the EMR snapshot loads for the FIRST time (no data yet), render
    // a skeleton stack mirroring the section layout instead of empty clinical
    // fields. Subsequent saves/refreshes keep the real sections mounted
    // (autosave must not flash skeletons over a doctor's in-progress input).
    if ((!emr && !error) || (emr?.visit_id != null && String(emr.visit_id) !== String(visitId))) {
        return (
            <div className="emr-v2-container">
                <div className="emr-v2-main">
                    <EMRSectionSkeleton sections={6} ariaLabel={t('misc.emr_skeleton_aria')} />
                </div>
            </div>
        );
    }
    // EMRRELOAD-FE-001 (audit 3886 round 17): the toolbar Refresh used to
    // call loadEMR() directly, which replaces the entire reducer state
    // (data + undo/redo history) with the cached/server snapshot — silently
    // discarding unsaved clinical edits with no warning. Now a dirty
    // document must be explicitly discarded by the doctor; cancelling keeps
    // the draft (text + Undo history) untouched, and a confirmed discard
    // bypasses the cache (loadEMR(true)) so the doctor sees the truly
    // authoritative server version, not a stale cached copy.
    const handleToolbarRefresh = async () => {
        const scope = completionScopeRef.current;
        if (isDirty && !isSigned && !isAmended && !isReadOnly) {
            const confirmed = await confirm({
                title: t('misc.emr_refresh_title'),
                message: t('misc.emr_refresh_discard_message'),
                description: t('misc.emr_refresh_discard_description'),
                confirmLabel: t('misc.emr_refresh_discard_confirm'),
                cancelLabel: t('misc.cancel'),
                intent: 'danger',
            });
            if (!confirmed) return;
        }
        if (!scope.active) return;
        const refreshed = await loadEMR(true).catch(() => null);
        if (scope.active && !isRejectedEMRWrite(refreshed) && !(refreshed as { stale?: boolean }).stale) {
            workspaceState.reload();
        }
    };

    const onActionMenuClick = (action: () => unknown) => (event: React.MouseEvent<HTMLButtonElement>) => {
        action();
        const menu = event.currentTarget.closest('details') as HTMLDetailsElement | null;
        if (menu) menu.open = false;
    };

    // Conflict handlers
    const handleCompareConflict = () => {
        const conflictData = (conflict ?? null) as { serverVersion?: string | number | null } | null;
        setSelectedVersion(conflictData?.serverVersion ?? null);
        setShowDiff(true);
    };

    // =========================================================================
    // RENDER
    // =========================================================================

    const renderHistoryPanel = (): React.ReactNode => showHistory ? (
        <EMRHistoryPanel
            visitId={visitId}
            currentVersion={version ?? undefined}
            selectedVersion={selectedVersion ?? undefined}
            onSelectVersion={(v: string | number | undefined) => {
                setSelectedVersion(v as number | null);
                setShowDiff(true);
            }}
            isOpen={showHistory}
            onClose={() => {
                setShowHistory(false);
                actionMenuTrigger.current?.focus();
            }}
        />
    ) : null;

    return (
        <div className={`emr-v2-container ${showHistory ? 'emr-v2-container--with-sidebar' : ''}`}>
            {/* Main content */}
            <div className="emr-v2-main">
                {/* Header */}
                <header className="emr-v2-header">
                    <div className="emr-v2-header__left">
                        <VisitIdentity
                            name={workspace?.patient.full_name || patientName}
                            patientId={workspace?.patient.id ?? patientId}
                            phone={patientPhone} age={patientAge} specialty={specialty}
                            visitId={visitId} date={workspace?.visit.date} visitStatus={workspace?.visit.status}
                        />
                        {workspace && (
                            <span className="emr-workspace-allergy">
                                {workspace.allergy_state === 'specific'
                                    ? t('emr_workspace.allergy_warning')
                                    : [t('emr_workspace.allergy'), t(`emr_workspace.${workspace.allergy_state}`)].join(' · ')}
                            </span>
                        )}
                    </div>

                    <div className="emr-v2-header__right">
                        <EMRStatusIndicator
                            documentStatus={savedEMRStatus}
                            status={status as 'idle' | 'saving' | 'conflict' | 'error'}
                            isDirty={isDirty}
                            isSigned={isSigned}
                            isAmended={isAmended}
                            lastSaved={lastSaved}
                            lastAutosave={lastAutosave}
                            error={error as string | { message?: string; status?: number } | null | undefined}
                            conflict={conflict as { yourVersion?: string | number; serverVersion?: string | number } | null | undefined}
                            version={version ?? undefined}
                            autosaveConfig={autosaveConfig}
                        />

                        <details className="emr-v2-action-menu">
                            <summary ref={actionMenuTrigger}>{t('emr_workspace.more_actions')}</summary>
                            <div className="emr-v2-action-menu__items" role="group" aria-label={t('emr_workspace.more_actions')}>
                                {emr?.id != null && (
                                    <div className="emr-document-details">
                                        <strong>{t('emr_workspace.document_number', { id: emr.id })}</strong>
                                        {lastSaved && <span>{t('emr_workspace.saved_at', { time: formatRegistrarDateTime(lastSaved) })}</span>}
                                        {emr.signed_at && <span>{t('emr_workspace.signature_time', { date: formatRegistrarDateTime(emr.signed_at) })}</span>}
                                        {emr.signed_by != null && <span>{t('emr_workspace.signed_by_id', { id: emr.signed_by })}</span>}
                                    </div>
                                )}
                                <Button variant="ghost" size="small" onClick={onActionMenuClick(undo)} disabled={!canUndo || editingDisabled}
                                    title={t('misc.emr_undo_title')} aria-label={t('misc.emr_undo_title')}>
                                    <Undo2 size={14} aria-hidden="true" /> {t('misc.emr_undo')}
                                </Button>
                                <Button variant="ghost" size="small" onClick={onActionMenuClick(redo)} disabled={!canRedo || editingDisabled}
                                    title={t('misc.emr_redo_title')} aria-label={t('misc.emr_redo_title')}>
                                    <Redo2 size={14} aria-hidden="true" /> {t('misc.emr_redo')}
                                </Button>
                                <Button variant="ghost" size="small" onClick={onActionMenuClick(() => { void handleToolbarRefresh(); })} disabled={isSaving}
                                    title={t('misc.emr_refresh_title')} aria-label={t('misc.emr_refresh_aria')}>
                                    <RefreshCw size={14} aria-hidden="true" /> {t('misc.emr_refresh')}
                                </Button>
                                <Button type="button" variant="ghost" size="small" disabled={!data || accessDenied}
                                    onClick={onActionMenuClick(() => setShowPreview(true))}>{t('emr_workspace.preview')}</Button>
                                <Button variant="ghost" size="small" onClick={onActionMenuClick(() => setShowHelp(true))}
                                    title={t('misc.emr_help_title')} aria-label={t('misc.emr_help_title')}>
                                    <HelpCircle size={16} aria-hidden="true" /> {t('misc.emr_help_title')}
                                </Button>
                                {/* UX Audit Doctor M-19: «Ghost Mode» → «Расширенный режим». */}
                                <Button variant={experimentalGhostMode ? 'primary' : 'ghost'} size="small" onClick={onActionMenuClick(toggleGhostMode)}
                                    disabled={editingDisabled || isAmended}
                                    title={isSigned ? t('misc.emr_ghost_unavailable_title') : t('misc.emr_ghost_title')}
                                    aria-label={isSigned ? t('misc.emr_ghost_unavailable_aria') : t('misc.emr_ghost_aria')}
                                    aria-pressed={experimentalGhostMode}>
                                    <PanelTopOpen size={16} aria-hidden="true" /> {t('misc.emr_ghost_title')}
                                </Button>
                                <Button variant="ghost" size="small" onClick={onActionMenuClick(() => setShowHistory(!showHistory))}
                                    title={t('misc.emr_history_title')} aria-label={t('misc.emr_history_title')}
                                    aria-expanded={showHistory}>
                                    <History size={16} aria-hidden="true" /> {t('misc.emr_history_title')}
                                </Button>
                            </div>
                        </details>
                    </div>
                    <VisitNavigation
                        missing={editingDisabled || accessDenied ? {} : {
                            complaints: !emrTextValue(data?.complaints).trim(),
                            diagnosis: !emrTextValue(data?.diagnosis).trim(),
                        }}
                        preview={data && !accessDenied ? () => setShowPreview(true) : undefined}
                    />
                </header>
                {renderVisitActions && verifiedVisit
                    && renderVisitActions(!isReadOnly && !isLoading && !completionBusy && !isPreparingCompletion
                        && !isSigning && !conflict && !serverFinalized
                        && ['open', 'in_progress', 'in_visit', 'started', 'confirmed', 'in_service'].includes(visitStatus ?? ''))}
                {accessDenied && (
                    <div className="emr-v2-error" role="alert">
                        <Ban size={14} aria-hidden="true" /> {sessionEnded ? sessionNotice : t('misc.emr_no_access_save')}
                    </div>
                )}

                <div className="emr-workspace-layout">
                <WorkspaceSidePanel key={workspaceState.scope} workspace={workspace}
                    status={workspaceState.status} reload={workspaceState.reload}
                    currentVitals={data?.vitals} currentEcho={data?.specialty_data?.echo as Record<string, unknown> | undefined}
                    readOnly={editingDisabled || accessDenied} followUp={followUp}
                    onFollowUpChange={handleFieldChange('follow_up')} />
                <div className="emr-v2-sections">
                    <FollowUpEditor value={followUp} disabled={editingDisabled} workspace={workspace}
                        onChange={handleFieldChange('follow_up')} />
                    <ComplaintsSection
                        value={data?.complaints}
                        onChange={handleFieldChange('complaints')}
                        disabled={editingDisabled}
                        isSigned={isSigned || isAmended}
                        doctorId={doctorId}
                        specialty={canonicalSpecialty}
                    />
                    <FieldDictation key={`dictation:${workspaceState.scope}`} disabled={editingDisabled || accessDenied}
                        onInsert={text => handleFieldChange('complaints')(
                            [emrTextValue(data?.complaints).trimEnd(), text].filter(Boolean).join('\n'),
                        )} />
                    <section className="emr-workspace-visit-section emr-workspace-vitals" aria-label={t('emr_workspace.today_vitals')}>
                        <h3>{t('emr_workspace.today_vitals')}</h3>
                        <VitalsWidget vitals={data?.vitals || {}} onChange={handleFieldChange('vitals')}
                            disabled={editingDisabled} collapseAdditional />
                    </section>
                    {onComplete && !isReadOnly && (
                      <section className="emr-workspace-visit-section" aria-label={t('emr_workspace.readiness')}>
                        <h3>{t('emr_workspace.readiness')}</h3>
                        {signaturePending ? (
                          <p role="status">{t('doctor.queue_sign_required')}</p>
                        ) : (
                          <p>{t(requiresSave ? 'emr_workspace.save_before_finish' : 'emr_workspace.ready_for_finish')}</p>
                        )}
                        {!signaturePending && requiresSave && !editingDisabled && !isSaving && !conflict && !accessDenied && (
                          <a href={`#${saveActionId}`} onClick={event => {
                            event.preventDefault();
                            document.getElementById(saveActionId)?.focus();
                          }}>{t('misc.emr_save_aria')}</a>
                        )}
                      </section>
                    )}
                    {/* Phase 4+ cognitive load reduction: sections are collapsible.
                        Default-open: Complaints + Examination + Diagnosis (the 3
                        sections a doctor fills on every visit).
                        Default-closed: AnamnesisVitae, Treatment, Recommendations,
                        Notes (filled only when clinically relevant — collapsing
                        them removes visual noise from the default visit screen). */}
                    <AnamnesisMorbiSection
                        value={data?.anamnesis_morbi}
                        onChange={handleFieldChange('anamnesis_morbi')}
                        disabled={editingDisabled}
                        doctorId={doctorId}
                        specialty={canonicalSpecialty}
                        icd10Code={canonicalIcd10Code}
                    />

                    <AnamnesisVitaeSection
                        value={data?.anamnesis_vitae}
                        onChange={handleFieldChange('anamnesis_vitae')}
                        disabled={editingDisabled}
                        doctorId={doctorId}
                        defaultOpen={false}
                    />

                    <ExaminationSection
                        value={data?.examination}
                        onChange={handleFieldChange('examination')}
                        disabled={editingDisabled}
                        specialty={canonicalSpecialty}
                        icd10Code={canonicalIcd10Code}
                        complaints={data?.complaints || ''}
                        doctorId={doctorId}
                        experimentalGhostMode={experimentalGhostMode}
                        onTelemetry={handleTelemetry}
                        onRequestAI={debouncedRequestAI}
                        suggestions={aiSuggestions.examination || []}
                        aiLoading={aiLoading.examination || false}
                    />

                    <DiagnosisSection
                        diagnosis={data?.diagnosis}
                        icd10Code={canonicalIcd10Code}
                        onDiagnosisChange={handleNestedFieldChange('diagnosis.main')}
                        onIcd10Change={handleCanonicalIcd10Change}
                        disabled={editingDisabled}
                        ICD10Component={ICD10Component}
                        doctorId={doctorId}
                        experimentalGhostMode={experimentalGhostMode}
                        onTelemetry={handleTelemetry}
                        onRequestAI={debouncedRequestAI}
                        suggestions={aiSuggestions.diagnosis || []}
                        aiLoading={aiLoading.diagnosis || false}
                    />

                    <TreatmentSection
                        key={visitId}
                        onUndoInsertion={canUndoTreatmentInsertion && !editingDisabled ? undo : undefined}
                        value={medicationSection?.text || ''}
                        onChange={(text, source) => handleFieldChange('medications')({
                            ...medicationSection,
                            text
                        }, source)}
                        medications={medications}
                        onMedicationsChange={(list) => handleFieldChange('medications')(
                            legacyMedicationList ? list : { ...medicationSection, list },
                        )}
                        disabled={editingDisabled}
                        specialty={canonicalSpecialty}
                        icd10Code={canonicalIcd10Code}
                        complaints={data?.complaints || ''}
                        experimentalGhostMode={experimentalGhostMode}
                        doctorId={doctorId}
                        onTelemetry={handleTelemetry}
                        onRequestAI={debouncedRequestAI}
                        suggestions={aiSuggestions.treatment || []}
                        aiLoading={aiLoading.treatment || false}
                        defaultOpen={false}
                        visitKey={visitId}
                    />
                    {workspace && (
                        <PrescriptionAction key={`prescription:${workspaceState.scope}`} visitId={workspace.visit.id}
                            patientId={workspace.patient.id} rowVersion={rowVersion}
                            hasMedications={medications.length > 0}
                            isCurrentSaved={!isDirty && !isSaving && rowVersion > 0 && savedEMRStatus !== 'draft'}
                            readOnly={prescriptionBlocked || Boolean(conflict)} />
                    )}

                    {/* Recommendations is reused in TreatmentSection above, or separate?
                        EMR V2 usually separates Treatment (Process) and Recommendations (Output).
                        But TreatmentSection title is "Лечение".
                        If data.treatment doesn't exist in backend, and TreatmentSection uses data.treatment,
                        then it was broken or binding to undefined.
                        I'll bind it to 'recommendations' for now or 'treatment' if I add it to schema.
                        Wait, earlier view showed 'recommendations' in schema but no 'treatment'.
                        I will assume 'treatment' matches the UI intent for "Plan/Treatment".
                        But if backend lacks it, I should maybe use 'recommendations'.
                        However, usually "Recommendations" is separate.

                        Let's check 'data.treatment' usage in original file.
                        Original file used 'data.treatment'.
                        If backend doesn't return it, it's undefined.

                        I will stick to 'data.treatment' for text value to avoid breaking existing logic if it exists somewhere else or is dynamic.
                        BUT I will bind medications to 'medications'.
                    */}
                    <RecommendationsSection
                        value={data?.recommendations}
                        onChange={handleFieldChange('recommendations')}
                        disabled={editingDisabled}
                        icd10Code={canonicalIcd10Code}
                        defaultOpen={false}
                    />

                    <NotesSection
                        value={data?.notes}
                        onChange={handleFieldChange('notes')}
                        disabled={editingDisabled}
                        defaultOpen={false}
                    />

                    {/* Specialty-specific sections */}
                    {data?.specialty === 'cardiology' && (
                        <CardiologySection
                            ecgData={(data?.specialty_data?.ecg as Record<string, unknown>) || {}}
                            echoData={(data?.specialty_data?.echo as Record<string, unknown>) || {}}
                            labResults={(data?.specialty_data?.cardio_labs as Record<string, unknown>) || {}}
                            onOpenStudy={onOpenCardiacStudy}
                            onChange={(field, value) => handleFieldChange('specialty_data')({
                                ...(data?.specialty_data || {}),
                                [field]: value
                            })}
                            disabled={editingDisabled}
                            visitId={visitId}
                            patientId={patientId}
                        />
                    )}

                    {data?.specialty === 'dermatology' && (
                        <DermatologySection
                            skinType={(data?.specialty_data?.skin_type as string) || ''}
                            skinCondition={(data?.specialty_data?.skin_condition as string) || ''}
                            localization={(data?.specialty_data?.localization as Record<string, unknown>) || {}}
                            lesions={(data?.specialty_data?.lesions as string) || ''}
                            distribution={(data?.specialty_data?.distribution as string) || ''}
                            symptoms={(data?.specialty_data?.symptoms as string) || ''}
                            treatmentPlan={(data?.specialty_data?.treatment_plan as string) || ''}
                            cosmeticProcedures={(Array.isArray(data?.specialty_data?.cosmetic_procedures)
                                ? data?.specialty_data?.cosmetic_procedures
                                : []) as DermatologyCosmeticProcedureRecord[]}
                            onChange={(field, value) => handleFieldChange('specialty_data')({
                                ...(data?.specialty_data || {}),
                                [field]: value
                            })}
                            disabled={editingDisabled}
                            visitId={visitId}
                            patientId={patientId}
                        />
                    )}

                    {(data?.specialty === 'dentist' || data?.specialty === 'dentistry') && (
                        <DentistrySection
                            toothStatus={(data?.specialty_data?.tooth_status as Record<string, unknown>) || {}}
                            hygieneIndices={(data?.specialty_data?.hygiene_indices as Record<string, unknown>) || {}}
                            periodontalPockets={(data?.specialty_data?.periodontal_pockets as Record<string, unknown>) || {}}
                            measurements={(data?.specialty_data?.measurements as Record<string, unknown>) || {}}
                            radiographs={(data?.specialty_data?.radiographs as Record<string, unknown>) || {}}
                            onChange={(field, value) => handleFieldChange('specialty_data')({
                                ...(data?.specialty_data || {}),
                                [field]: value
                            })}
                            disabled={editingDisabled}
                            visitId={visitId}
                            patientId={patientId}
                        />
                    )}

                    {/* P0 fix: Lab results section — visible to ALL specialties.
                        Shows finalized LabReportInstance data from the lab panel.
                        Collapsible (defaultOpen=false when no results, true when
                        results exist). Read-only — doctors view, don't edit. */}
                    <LabResultsSection
                        key={`labs:${workspaceState.scope}:${labReviewerId ?? 'no-reviewer'}`}
                        patientId={patientId}
                        visitId={visitId}
                        disabled={editingDisabled}
                        reviewerId={accessDenied ? null : labReviewerId}
                    />
                </div>
                </div>

                {/* Actions */}
                <div className="emr-v2-actions">
                    {isReadOnly ? (
                        <>
                            <div className="emr-v2-signed-badge" role="status">
                                <CheckCircle2 size={14} aria-hidden="true" />
                                {isSigned || isAmended
                                    ? <>{t('misc.emr_signed')} {isAmended && t('misc.emr_with_amendments')}</>
                                    : t(readOnlyActions === 'review' ? 'doctor.review_only' : 'cardio.cardio_visit_readonly')}
                            </div>
                            {canSignReadOnly && (
                                <button
                                    className="emr-v2-btn emr-v2-btn--success"
                                    onClick={handleSign}
                                    disabled={isPreparingCompletion || completionBusy || isSaving}
                                    title={t('misc.emr_sign_title')}
                                    aria-label={t('misc.emr_sign_confirm')}
                                >
                                    <CheckCircle2 size={14} aria-hidden="true" /> {t('misc.emr_sign_confirm')}
                                </button>
                            )}
                        </>
                    ) : !isSigned && !isAmended && !serverFinalized ? (
                        <>
                            <button
                                id={saveActionId}
                                className="emr-v2-btn emr-v2-btn--primary"
                                onClick={() => saveManually({ isDraft: false })}
                                disabled={isSaving || (!isDirty && savedEMRStatus !== 'draft') || accessDenied || editingDisabled}
                                aria-label={isSaving ? t('misc.emr_saving_aria') : t('misc.emr_save_aria')}
                            >
                                {isSaving ? (
                                    <><Save size={14} aria-hidden="true" /> {t('misc.emr_saving')}</>
                                ) : (
                                    <><Save size={14} aria-hidden="true" /> {t('misc.emr_save')}</>
                                )}
                            </button>
                            {/* UX Audit Doctor M-13: комбинированная кнопка «Сохранить и подписать». */}
                            <button
                                className="emr-v2-btn emr-v2-btn--success"
                                onClick={handleSign}
                                disabled={isSaving || accessDenied || editingDisabled}
                                title={sessionEnded ? sessionNotice : accessDenied ? t('misc.emr_no_access_save_title') : t('misc.emr_save_sign_title')}
                                aria-label={t('misc.emr_save_sign_aria')}
                            >
                                <CheckCircle2 size={14} aria-hidden="true" /> {t('misc.emr_save_sign')}
                            </button>
                        </>
                    ) : (
                        <>
                            <div className="emr-v2-signed-badge">
                                <CheckCircle2 size={14} aria-hidden="true" /> {t('misc.emr_signed')} {isAmended && t('misc.emr_with_amendments')}
                                {(workspace?.visit.status === 'open' || workspace?.visit.status === 'in_progress')
                                    && !isReadOnly && <span>{t('emr_workspace.visit_still_open')}</span>}
                            </div>

                        </>
                    )}
                    {(reviewFinalized || (!isReadOnly && (isSigned || isAmended || serverFinalized))) && (
                            <button className="emr-v2-btn emr-v2-btn--warning" type="button"
                                onClick={() => {
                                    setAmendField('notes');
                                    setAmendPatch({});
                                    setAmendReason('');
                                    setAmendError(false);
                                    setShowAmendForm(true);
                                }} disabled={!amendAllowed || isSaving} aria-label={t('misc.emr_amend_aria')}>
                                <FilePenLine size={14} aria-hidden="true" /> {t('misc.emr_amend')}
                            </button>
                    )}
                    {!isReadOnly && onComplete && (
                        <button
                            className="emr-v2-btn emr-v2-btn--success"
                            onClick={() => { void handleCompleteVisit(); }}
                            disabled={
                                isLoading
                                || isSaving
                                || isPreparingCompletion
                                || completionBusy
                                || accessDenied
                                || Boolean(conflict)
                                || !emr
                                || signaturePending
                                || (isSigned && isDirty)
                            }
                            title={signaturePending ? t('doctor.queue_sign_required') : undefined}
                            aria-busy={isPreparingCompletion || completionBusy}
                        >
                            {isPreparingCompletion || completionBusy
                                ? <RefreshCw size={14} aria-hidden="true" />
                                : <CheckCircle2 size={14} aria-hidden="true" />}
                            {t('cardio.cardio_visit_complete')}
                        </button>
                    )}
                </div>
            </div>

            {showPreview && data && (
                <DocumentPreview visitId={visitId} patientId={patientId} patientName={patientName}
                    workspace={workspace} version={version} signedAt={emr?.signed_at} signedBy={emr?.signed_by}
                    status={emr?.status} dirty={isDirty} data={isSigned || isAmended ? emr?.data ?? data : data}
                    onClose={() => setShowPreview(false)} />
            )}
            {showAmendForm && confirmAmendDiscard && (
                <Modal isOpen title={t('misc.aw_discard_changes_title')}
                    onClose={() => setConfirmAmendDiscard(false)} actions={<>
                        <Button type="button" variant="ghost" onClick={() => setConfirmAmendDiscard(false)}>
                            {t('misc.cancel')}
                        </Button>
                        <Button type="button" variant="danger" onClick={clearAmendment}>
                            {t('misc.aw_discard_changes_confirm')}
                        </Button>
                    </>}>
                    <p>{t('misc.aw_discard_changes_message')}</p>
                </Modal>
            )}
            {showAmendForm && !confirmAmendDiscard && (
                <Modal isOpen title={t('misc.emr_amend')} size="large"
                    onClose={requestCloseAmendment} actions={<>
                      <Button type="button" variant="ghost" disabled={isSaving || amendReloading}
                          onClick={requestCloseAmendment}>{t('misc.cancel')}</Button>
                      {amendConflict ? (
                          <Button type="button" disabled={amendReloading || isSaving || accessDenied}
                              onClick={() => void reloadAmendment()}>{t('emr_workspace.version_conflict_reload')}</Button>
                      ) : (
                          <Button type="button" disabled={!canAmend}
                              onClick={() => void handleAmend()}>{t('common.save')}</Button>
                      )}
                    </>}>
                        {amendConflict && <div role="alert">
                            <strong>{t('emr_workspace.version_conflict_title')}</strong>
                            <p>{t('emr_workspace.amend_conflict')}</p>
                            <p>{t('emr_workspace.version_conflict_discard')}</p>
                        </div>}
                        <label>{t('emr_workspace.amend_field')}
                            <select value={amendField} disabled={isSaving} onChange={event => {
                                const field = event.target.value as typeof amendField;
                                setAmendField(field);
                            }}>
                                {['notes', 'complaints', 'examination', 'recommendations'].map(field => (
                                    <option key={field} value={field}>{t(`emr_workspace.${field}`)}</option>
                                ))}
                            </select>
                        </label>
                        <label className="emr-workspace-field">{t(`emr_workspace.${amendField}`)}
                            <Textarea value={amendPatch[amendField] ?? emrTextValue(data?.[amendField])} rows={5} disabled={isSaving} readOnly={amendConflict}
                                aria-label={t(`emr_workspace.${amendField}`)}
                                onChange={event => setAmendPatch({ ...amendPatch, [amendField]: event.target.value })} />
                        </label>
                        <label className="emr-workspace-field">{t('misc.emr_amend_reason_aria')}
                            <Textarea aria-label={t('misc.emr_amend_reason_aria')} value={amendReason} maxLength={1000} readOnly={amendConflict}
                                rows={3} disabled={isSaving} onChange={event => setAmendReason(event.target.value)} />
                            {!amendConflict && <small>{t('emr_workspace.amend_hint')}</small>}
                        </label>
                        {amendError && <p role="alert">{t(amendConflict
                            ? 'emr_workspace.version_conflict_reload_error' : 'emr_workspace.save_error')}</p>}
                </Modal>
            )}

            {/* History sidebar */}
            {renderHistoryPanel()}

            {/* Diff viewer modal */}
            {Boolean(showDiff && selectedVersion) && (
                <EMRDiffViewer
                    visitId={visitId}
                    key={JSON.stringify([visitId, patientId, selectedVersion, version, Boolean(conflict)])}
                    patientId={patientId}
                    localDraft={conflict ? data : undefined}
                    versionFrom={selectedVersion}
                    versionTo={version}
                    onClose={() => setShowDiff(false)}
                />
            )}

            {/* Conflict dialog */}
            {!isReadOnly && Boolean(conflict) && !showAmendForm && !(showDiff && selectedVersion) && (
                <EMRConflictDialog
                    conflict={conflict as Record<string, unknown> | null}
                    isSigned={isSigned}
                    onReload={reloadFromServer}
                    onCompare={handleCompareConflict}
                    onAmend={() => setShowAmendForm(true)}
                    loading={isSaving}
                />
            )}

            {/* Help Dialog */}
            <EMRHelpDialog
                isOpen={showHelp}
                onClose={() => setShowHelp(false)}
            />
            {/* P-013 fix: portal-mounted ConfirmDialog rendered once per panel */}
            {confirmDialog}
        </div>
    );
}



export default EMRContainerV2;

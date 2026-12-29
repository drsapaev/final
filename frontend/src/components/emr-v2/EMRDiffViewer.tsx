
/**
 * EMRDiffViewer - Field-level comparison of two EMR versions
 *
 * Features:
 * - Compare vX ↔ vY
 * - Field-by-field diff: added / changed / removed
 * - JSON → human-readable labels
 * - Fixed field order
 * - Hides empty/unchanged fields
 *
 * NOT included (by design):
 * - Raw JSON view
 * - Character-level diff
 * - Side-by-side editor
 */

import React, { useState, useEffect, useRef } from 'react';
import { normalizeEMRData } from '../../utils/emrSpecialty';
import { apiClient } from '../../api/client';
import logger from '../../utils/logger';
import { Modal } from '../ui/macos';
import './EMRDiffViewer.css';
import { useTranslation } from '../../i18n/useTranslation';

/**
 * Shape of a single field-level change returned by the EMR diff endpoint.
 */
interface EMRDiffChange {
    field: string;
    change_type: string;
    old_value?: unknown;
    new_value?: unknown;
}

/**
 * Shape of the EMR diff payload returned from the API.
 */
interface EMRDiffData {
    changes?: EMRDiffChange[];
    summary?: string;
}

/**
 * Human-readable field labels (Russian)
 */
const getFieldLabels = (t: (key: string, options?: Record<string, unknown>) => string) => ({
    complaints: t('misc.edv_field_complaints'),
    anamnesis: t('misc.edv_field_anamnesis'),
    examination: t('misc.edv_field_examination'),
    diagnosis: t('misc.edv_field_diagnosis'),
    icd10_code: t('misc.edv_field_icd10_code'),
    treatment: t('misc.edv_field_treatment'),
    recommendations: t('misc.edv_field_recommendations'),
    notes: t('misc.edv_field_notes'),
    vitals: t('misc.edv_field_vitals'),
    lab_results: t('misc.edv_field_lab_results'),
    prescriptions: t('misc.edv_field_prescriptions'),
});

/**
 * Fixed field order for consistent display
 */
const FIELD_ORDER = [
    'complaints',
    'anamnesis',
    'examination',
    'vitals',
    'lab_results',
    'diagnosis',
    'icd10_code',
    'treatment',
    'prescriptions',
    'recommendations',
    'notes',
];

/**
 * Get human-readable field label
 */
function getFieldLabel(field: string, t: (key: string, options?: Record<string, unknown>) => string) {
    return (getFieldLabels(t) as Record<string, string>)[field] || field;
}

/**
 * Format value for display
 */
function formatValue(value: unknown, t: (key: string, options?: Record<string, unknown>) => string): string {
    if (value === null || value === undefined) {
        return '—';
    }
    if (typeof value === 'object') {
        // Handle nested objects/arrays
        if (Array.isArray(value)) {
            return value.length > 0 ? value.map((v: unknown) => formatValue(v, t)).join(', ') : '—';
        }
        // Object - format key-value pairs
        return Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== null && v !== undefined && v !== '')
            .map(([k, v]) => `${getFieldLabel(k, t)}: ${formatValue(v, t)}`)
            .join('; ') || '—';
    }
    if (typeof value === 'boolean') {
        return value ? t('misc.edv_yes') : t('misc.edv_no');
    }
    return value === '' ? '—' : String(value);
}

/**
 * EMRDiffViewer Component
 *
 * @param {Object} props
 * @param {number} props.visitId - Visit ID
 * @param {number} props.versionFrom - Left version for comparison
 * @param {number} props.versionTo - Right version for comparison
 * @param {Function} props.onClose - Close callback
 */
function canonicalValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalValue);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalValue(item)]));
}

function compareDraft(server: Record<string, unknown>, local: Record<string, unknown>): EMRDiffData {
    const fields = new Set([...Object.keys(server), ...Object.keys(local)]);
    const changes: EMRDiffChange[] = [];
    for (const field of fields) {
        const before = server[field];
        const after = local[field];
        if (JSON.stringify(canonicalValue(before)) === JSON.stringify(canonicalValue(after))) continue;
        changes.push({ field, change_type: 'modified', old_value: before, new_value: after });
    }
    return { changes };
}

interface EMRDiffViewerProps {
    patientId?: string | number | null;
    localDraft?: Record<string, unknown> | null;
    visitId?: string | number | null;
    versionFrom?: string | number | null;
    versionTo?: string | number | null;
    onClose?: () => void;
}

export function EMRDiffViewer({
    visitId,
    versionFrom,
    versionTo,
    patientId,
    localDraft,
    onClose,
}: EMRDiffViewerProps) {
    const { t: rawT } = useTranslation(); const t = rawT;
    const [diff, setDiff] = useState<EMRDiffData | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // EMRHIST-FE-002 (audit 3886, round 19): diff responses are bound to the
    // request identity (visitId + version pair) they were requested for.
    // A context/version switch immediately clears the previous snapshot and
    // bumps the epoch, so (a) the previous visit's field differences are not
    // shown under the new context while the new request is pending, and (b)
    // a late response — or a late FAILURE — of the old request can never
    // overwrite the new one's result.
    const fetchEpochRef = useRef(0);

    // Load diff when versions change
    useEffect(() => {
        if (!visitId || !versionFrom || (localDraft === undefined && !versionTo)) return;

        const epoch = fetchEpochRef.current + 1;
        fetchEpochRef.current = epoch;
        // Immediately drop the previous diff while the new request is in
        // flight — a stale diff must not stay visible under the new context.
        setDiff(null);
        setError(null);
        setLoading(true);

        const loadDiff = async () => {
            try {
                if (localDraft !== undefined) {
                    const { data: row } = await apiClient.get(`/v2/emr/${visitId}`, { silent: true });
                    if (epoch !== fetchEpochRef.current) return;
                    if (!localDraft || !patientId || String(row?.visit_id) !== String(visitId)
                        || String(row?.patient_id) !== String(patientId)
                        || String(row?.row_version) !== String(versionFrom)
                        || !row.data || typeof row.data !== 'object' || Array.isArray(row.data)) {
                        setError(t('emr_workspace.version_conflict_reload_error'));
                        return;
                    }
                    const specialty = String(localDraft.specialty ?? 'general');
                    setDiff(compareDraft(normalizeEMRData(row.data, specialty), normalizeEMRData(localDraft, specialty)));
                    return;
                }
                const response = await apiClient.get(
                    `/v2/emr/${visitId}/diff?v1=${versionFrom}&v2=${versionTo}`
                );
                if (epoch !== fetchEpochRef.current) return;
                setDiff(response.data);
            } catch (err) {
                if (epoch !== fetchEpochRef.current) return;
                if (localDraft !== undefined) {
                    setError(t('emr_workspace.version_conflict_reload_error'));
                    return;
                }
                logger.error('Failed to load diff:', err);
                setError((err instanceof Error ? err.message : String(err)) || t('misc.edv_ne_udalos_zagruzit_sravnenie'));
            } finally {
                if (epoch === fetchEpochRef.current) setLoading(false);
            }
        };

        void loadDiff();
        return () => {
            fetchEpochRef.current += 1;
        };
    }, [visitId, versionFrom, versionTo, patientId, localDraft]);

    /**
     * Sort changes by fixed field order
     */
    const sortedChanges = React.useMemo(() => {
        if (!diff?.changes) return [];

        return [...diff.changes].sort((a, b) => {
            const indexA = FIELD_ORDER.indexOf(a.field);
            const indexB = FIELD_ORDER.indexOf(b.field);

            // Fields not in order go to the end
            const orderA = indexA === -1 ? 999 : indexA;
            const orderB = indexB === -1 ? 999 : indexB;

            return orderA - orderB;
        });
    }, [diff?.changes]);

    /**
     * Get change type style
     */
    const getChangeTypeClass = (changeType: string) => {
        switch (changeType) {
            case 'added': return 'emr-diff__change--added';
            case 'removed': return 'emr-diff__change--removed';
            case 'modified': return 'emr-diff__change--modified';
            default: return '';
        }
    };

    /**
     * Get change type label
     */
    const getChangeTypeLabel = (changeType: string) => {
        switch (changeType) {
            case 'added': return t('misc.edv_dobavleno');
            case 'removed': return t('misc.edv_udaleno');
            case 'modified': return t('misc.edv_izmeneno');
            default: return changeType;
        }
    };

    // =========================================================================
    // RENDER
    // =========================================================================

    const title = localDraft !== undefined
        ? t('emr_workspace.version_conflict_title')
        : t('workbench.save_compare') + ' v' + versionFrom + ' → v' + versionTo;
    const content = (
        <div className="emr-diff">
            {!onClose && <div className="emr-diff__header"><h3>{title}</h3></div>}
            <div className="emr-diff__content">
                {loading && (
                    <div className="emr-diff__loading">
                        {t('common.loading')}
                    </div>
                )}

                {error && (
                    <div role="alert" className="emr-diff__error">
                        ❌ {error}
                    </div>
                )}

                {!loading && !error && diff && (
                    <>
                        {/* Summary */}
                        <div className="emr-diff__summary">
                            {diff.summary || t('misc.edv_sortedchanges_length_izmenen', { length: sortedChanges.length })}
                        </div>

                        {/* No changes */}
                        {sortedChanges.length === 0 && (
                            <div className="emr-diff__no-changes">
                                {t('misc.edv_no_changes')}
                            </div>
                        )}

                        {/* Changes list */}
                        {sortedChanges.length > 0 && (
                            <ul className="emr-diff__list">
                                {sortedChanges.map((change, index) => (
                                    <li
                                        key={`${change.field}-${index}`}
                                        className={`emr-diff__change ${getChangeTypeClass(change.change_type)}`}
                                    >
                                        {/* Field header */}
                                        <div className="emr-diff__change-header">
                                            <span className="emr-diff__field">
                                                {getFieldLabel(change.field, t)}
                                            </span>
                                            <span className="emr-diff__change-type">
                                                {getChangeTypeLabel(change.change_type)}
                                            </span>
                                        </div>

                                        {/* Values */}
                                        <div className="emr-diff__values">
                                            {/* Old value (for modified/removed) */}
                                            {(change.change_type === 'modified' || change.change_type === 'removed') && (
                                                <div className="emr-diff__value emr-diff__value--old">
                                                    <span className="emr-diff__value-label">{t(localDraft !== undefined ? 'emr_workspace.version_conflict_server' : 'misc.edv_bylo')}</span>
                                                    <span className="emr-diff__value-content">
                                                        {formatValue(change.old_value, t)}
                                                    </span>
                                                </div>
                                            )}

                                            {/* New value (for modified/added) */}
                                            {(change.change_type === 'modified' || change.change_type === 'added') && (
                                                <div className="emr-diff__value emr-diff__value--new">
                                                    <span className="emr-diff__value-label">{t(localDraft !== undefined ? 'emr_workspace.version_conflict_local' : 'misc.edv_stalo')}</span>
                                                    <span className="emr-diff__value-content">
                                                        {formatValue(change.new_value, t)}
                                                    </span>
                                                </div>
                                            )}
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </>
                )}
            </div>
        </div>
    );
    return onClose
        ? <Modal isOpen title={title} onClose={onClose} size="large">{content}</Modal>
        : content;
}

export default EMRDiffViewer;


/**
 * EMRStatusIndicator - Psychological anchor for the doctor
 *
 * States:
 * - Saving... (animated)
 * - Unsaved (warning)
 * - Saved X min ago
 * - Conflict (critical)
 * - Error (with 401/403 distinction)
 *
 * Rules:
 * - NEVER show "Saved" if isDirty = true
 * - Shows "Last autosave at..." with tooltip
 */

import { useState, useEffect } from 'react';
import './EMRStatusIndicator.css';
import { getLocale } from '../../utils/dateUtils';
import { useTranslation } from '../../i18n/useTranslation';

/**
 * Format relative time (e.g., "2 мин назад")
 */
type TFunc = (key: string, options?: Record<string, unknown>) => string;

function formatRelativeTime(date: string | number | Date | null | undefined, t: TFunc) {
    if (!date) return null;

    const now = Date.now();
    const then: number = typeof date === 'string' ? new Date(date).getTime() : typeof date === 'number' ? date : date.getTime();
    const diffMs = now - then;
    const diffSec = Math.floor(diffMs / 1000);
    const diffMin = Math.floor(diffSec / 60);
    const diffHour = Math.floor(diffMin / 60);

    if (diffSec < 10) return t('misc.esi_tolko_chto');
    if (diffSec < 60) return t('misc.esi_sek_nazad', { count: diffSec });
    if (diffMin < 60) return t('misc.esi_min_nazad', { count: diffMin });
    if (diffHour < 24) return t('misc.esi_ch_nazad', { count: diffHour });

    return new Date(then).toLocaleDateString(getLocale(), {
        hour: '2-digit',
        minute: '2-digit',
    });
}

/**
 * Format absolute time for tooltip
 */
function formatAbsoluteTime(date: string | number | Date | null | undefined) {
    if (!date) return '';
    const d = date instanceof Date ? date : new Date(date);
    return d.toLocaleString(getLocale(), {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

/**
 * EMRStatusIndicator Component
 *
 * @param {Object} props
 * @param {string} props.status - Current status: idle | saving | conflict | error
 * @param {boolean} props.isDirty - Has unsaved changes
 * @param {boolean} props.isSigned - EMR is signed
 * @param {boolean} props.isAmended - EMR has amendments
 * @param {string|number} props.lastSaved - Last save timestamp
 * @param {string|number} props.lastAutosave - Last autosave timestamp
 * @param {Object} props.error - Error object or message
 * @param {Object} props.conflict - Conflict info
 * @param {number} props.version - Current version
 * @param {Object} props.autosaveConfig - Autosave configuration
 */
export function EMRStatusIndicator({
    documentStatus,
    status = 'idle',
    isDirty = false,
    isSigned = false,
    isAmended = false,
    lastSaved,
    lastAutosave,
    error,
    conflict,
    version,
    autosaveConfig = { debounceMs: 3000, enabled: true },
}: {
    documentStatus?: string;
    status?: 'idle' | 'saving' | 'conflict' | 'error';
    isDirty?: boolean;
    isSigned?: boolean;
    isAmended?: boolean;
    lastSaved?: string | number | Date | null;
    lastAutosave?: string | number | Date | null;
    error?: string | { message?: string; status?: number } | null;
    conflict?: { yourVersion?: string | number; serverVersion?: string | number } | null;
    version?: number;
    autosaveConfig?: { debounceMs: number; enabled: boolean };
}) {
    const { t: rawT } = useTranslation(); const t = rawT as TFunc;
    // Update relative time every 10 seconds
    const [, setTick] = useState(0);

    useEffect(() => {
        const interval = setInterval(() => setTick(prev => prev + 1), 10000);
        return () => clearInterval(interval);
    }, []);

    // =========================================================================
    // Determine what to show
    // =========================================================================

    let content;
    let className = 'emr-status-indicator';
    let tooltip = '';

    // Priority order: error > conflict > saving > signed > dirty > saved

    if (status === 'error' || error) {
        // Error state
        const errorObj = typeof error === 'object' && error !== null ? error : null;
        const errorMsg = typeof error === 'string' ? error : errorObj?.message || t('misc.esi_oshibka');
        const is401 = errorObj?.status === 401 || errorMsg.includes('401');
        const is403 = errorObj?.status === 403 || errorMsg.includes('403');

        if (is401) {
            content = t('misc.esi_sessiya_istekla');
            tooltip = t('misc.esi_neobhodimo_voyti_zanovo');
        } else if (is403) {
            content = t('misc.esi_net_dostupa');
            tooltip = t('misc.esi_u_vas_net_prav_na_redaktirov');
        } else if (errorObj?.status === 409) {
            content = t('emr_workspace.version_conflict_title');
            tooltip = t('emr_workspace.version_conflict_description');
        } else {
            content = t('emr_workspace.save_failed');
            tooltip = t('misc.esi_proizoshla_oshibka_pri_sohra');
        }
        className += ' emr-status-indicator--error';
    }

    else if (status === 'conflict' || conflict) {
        content = t('misc.esi_konflikt_versiy');
        tooltip = conflict
            ? t('misc.esi_vasha_versiya_conflict_yourv', { yourVersion: conflict.yourVersion, serverVersion: conflict.serverVersion })
            : t('misc.esi_kto_to_izmenil_dokument');
        className += ' emr-status-indicator--conflict';
    }

    else if (status === 'saving') {
        content = (
            <>
                <span className="emr-status-spinner" aria-hidden="true" />
                {t('emr_workspace.saving')}
            </>
        );
        tooltip = t('misc.esi_idyot_sohranenie');
        className += ' emr-status-indicator--saving';
    }

    else if (isSigned || isAmended) {
        // EMRSTATUS-FE-001 (audit 3886, round 30): `amended` is a FINALIZED
        // state of the same signed document. The flags arrive from useEMR as
        // mutually exclusive booleans (status === 'signed' | 'amended'), so
        // the previous nesting of isAmended INSIDE the isSigned branch made
        // a clean amended record fall through to the ordinary green
        // "✓ saved" indicator and hide the signed-with-amendments provenance
        // from the primary status UI.
        content = isAmended ? t('misc.esi_podpisana_s_popravkami') : t('misc.esi_podpisana');
        tooltip = lastSaved
            ? t('misc.esi_podpisana_formatabsolutetime', { lastSaved: formatAbsoluteTime(lastSaved) })
            : t('misc.esi_dokument_podpisan_i_zaschisc');
        className += ' emr-status-indicator--signed';
    }

    else if (isDirty) {
        // CRITICAL: Never show "Saved" if isDirty = true
        content = t('misc.esi_est_izmeneniya');

        // Show when next autosave will happen
        if (autosaveConfig?.enabled) {
            tooltip = t('misc.esi_avtosohranenie_cherez_math_r', { delaySeconds: Math.round(autosaveConfig.debounceMs / 1000) });
        } else {
            tooltip = t('misc.esi_ne_zabudte_sohranit');
        }
        className += ' emr-status-indicator--dirty';
    }

    else if (lastSaved || lastAutosave) {
        // Show last save time
        const saveTime = lastSaved || lastAutosave;
        const relativeTime = formatRelativeTime(saveTime, t);
        const absoluteTime = formatAbsoluteTime(saveTime);

        content = t('emr_workspace.saved_at', { time: relativeTime });
        tooltip = t('misc.esi_sohraneno_v_absolutetime', { absoluteTime: absoluteTime });

        if (lastAutosave && autosaveConfig?.enabled) {
            tooltip += t('misc.esi_avtosohranenie_kazhdye_math_', { delaySeconds: Math.round(autosaveConfig.debounceMs / 1000) });
        }
        className += ' emr-status-indicator--saved';
    }

    else {
        content = t('misc.esi_novyy_dokument');
        tooltip = t('misc.esi_nachnite_vvodit_dannye');
        className += ' emr-status-indicator--new';
    }

    // =========================================================================
    // Render
    // =========================================================================

    return (
        <div className={className} title={tooltip} role="status" aria-atomic="true">
            {!isSigned && !isAmended && documentStatus === 'draft' && <strong>{t('status.draft')}</strong>}
            {!isSigned && !isAmended && documentStatus === 'in_progress' && <strong>{t('emr_workspace.record_unsigned')}</strong>}
            <span className="emr-status-indicator__content">
                {content}
            </span>

            {version != null && version > 0 && (
                <span className="emr-status-indicator__version" title={t('misc.esi_versiya_version', { version: version })}>
                    {t('emr_workspace.version', { version })}
                </span>
            )}
        </div>
    );
}


export default EMRStatusIndicator;

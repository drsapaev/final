import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { AxiosResponse } from 'axios';
import { Check, FileText, RefreshCw, Save, Send, SquarePen } from 'lucide-react';

import type { DirtyTransitionGuard } from './hooks/useDirtyTransitionGuard';
import { api } from '../../api/client';
import { z } from 'zod';
import LabClinicalDraftFields, { draftStatus } from './LabClinicalDraftFields';
import auth from '../../stores/auth';
import type { UserProfile } from '../../types/domain/auth';
import { useTranslation } from '../../i18n/useTranslation';
import { Alert, Badge, Button, Card, CardContent, CardHeader, Select } from '../ui/macos';

interface ClinicalConfigurationVersion {
  id: number;
  version_no: number;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'ARCHIVED';
  configuration_snapshot: Record<string, unknown>;
  primary_lab_physician_user_id: number | null;
  substitute_lab_physician_user_id: number | null;
  approved_by_user_id: number | null;
  approved_role_code: string | null;
  approval_authority_snapshot: Record<string, unknown> | null;
  approved_at: string | null;
  created_at: string;
}

interface AnalyzerMappingApproval {
  version_id: number;
  profile_id: number;
  version_no: number;
  equipment_id: number;
  equipment_name: string;
  equipment_model: string | null;
  adapter_key: string;
  protocol_code: string;
  mapping_profile: Record<string, unknown>;
  simulator_validation_status: 'NOT_RUN' | 'PASS' | 'FAIL';
  physical_validation_status: 'NOT_RUN' | 'PASS' | 'FAIL';
}

type Feedback = 'methodHelp' | 'reasonHelp' | 'saved' | 'submitted' | 'approved' | 'mappingApproved' | 'invalid' | 'error' | null;
type Physician = { id: number; label: string };

const physicianOptions = z.array(z.object({
  id: z.number().int().positive(),
  username: z.string().min(1),
  full_name: z.string().nullable(),
}));

const reviewSnapshot = z.object({
  method_instructions: z.array(z.object({
    method_code: z.string(),
    method_version: z.string(),
    language_code: z.string().nullish(),
    instruction_text: z.string(),
    source_ref: z.string(),
  })),
  not_applicable_reasons: z.record(z.string(), z.string()).optional(),
  reference_intervals: z.array(z.unknown()).optional(),
  critical_values: z.array(z.unknown()).optional(),
  qc_rules: z.array(z.unknown()).optional(),
});

function ApprovalPreview({ snapshot }: { snapshot: ClinicalConfigurationVersion['configuration_snapshot'] }) {
  const { t } = useTranslation();
  const { data } = reviewSnapshot.safeParse(snapshot);
  return <div className="grid gap-3 break-words" style={{ overflowWrap: 'anywhere' }}>
    {data?.method_instructions.map((method, index) => (
      <div key={index} className="grid gap-1">
        <strong>{t('labClinicalConfig.method')} {index + 1} · {method.method_code}</strong>
        <div>{t('labClinicalConfig.method_version')}: {method.method_version}
          {method.language_code && ` · ${method.language_code}`}</div>
        <div>{t('labClinicalConfig.source_ref')}: {method.source_ref}</div>
        <div className="whitespace-pre-wrap">{method.instruction_text}</div>
      </div>
    ))}
    {data && <dl className="grid gap-2">
      {(['reference_intervals', 'critical_values', 'qc_rules'] as const).map(section => {
        const reason = data.not_applicable_reasons?.[section];
        const count = data[section]?.length;
        if (!reason && !count) return null;
        return <div key={section}>
          <dt className="font-semibold">{t('labClinicalConfig.' + section)}</dt>
          {reason && <dd className="whitespace-pre-wrap">{t('labClinicalConfig.notApplicable')} · {reason}</dd>}
          {Boolean(count) && <dd>{t('labClinicalConfig.reviewRules', { count })}</dd>}
        </div>;
      })}
    </dl>}
    <details open={!data}>
      <summary>{t('labClinicalConfig.snapshot')}</summary>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {JSON.stringify(snapshot, null, 2)}
      </pre>
    </details>
  </div>;
}

async function readPhysicians(signal: AbortSignal): Promise<Physician[]> {
  const { data } = await api.get<unknown>('/clinic/lab-physicians', { signal });
  return physicianOptions.parse(data).map(({ id, username, full_name }) => ({
    id, label: full_name ? full_name + ' · ' + username : username,
  }));
}

const EMPTY_SNAPSHOT = JSON.stringify({
  method_instructions: [],
  reference_intervals: [],
  critical_values: [],
  qc_rules: [],
  not_applicable_reasons: {},
}, null, 2);

function assigneeValue(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

type PanelProps = Pick<DirtyTransitionGuard, 'guardTransition' | 'registerDirtySource'> & {
  onClose: () => void;
  onPendingChange: (pending: boolean) => void;
};
type Actor = UserProfile & { is_active?: boolean };

const LabClinicalConfigurationPanel = (props: PanelProps) => {
  // Same authenticated snapshot as the route and header. Reset all draft and
  // assignment state on a change of principal, including a completed 2FA login.
  const [currentUser, setCurrentUser] = useState<Actor | null>(() => auth.getState().profile);
  useEffect(() => auth.subscribe(({ profile }) => setCurrentUser(profile)), []);
  const role = (currentUser?.role || currentUser?.role_name)?.trim().toLowerCase();
  if (!currentUser?.id || currentUser.is_active === false || (role !== 'admin' && role !== 'lab')) {
    return null;
  }
  return <ClinicalSetup key={currentUser.id + ':' + role} currentUser={currentUser}
    isAdmin={role === 'admin'} {...props} />;
};

function ClinicalSetup({
  currentUser, isAdmin, onClose, registerDirtySource, guardTransition, onPendingChange,
}: PanelProps & {
  currentUser: Actor; isAdmin: boolean;
}) {
  const { t } = useTranslation();
  const isLab = !isAdmin;
  const [versions, setVersions] = useState<ClinicalConfigurationVersion[]>();
  const [analyzerApprovals, setAnalyzerApprovals] = useState<AnalyzerMappingApproval[]>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editingVersionId, setEditingVersionId] = useState<number | null>(null);
  const [primaryId, setPrimaryId] = useState('');
  const [substituteId, setSubstituteId] = useState('');
  const [snapshotText, setSnapshotText] = useState(EMPTY_SNAPSHOT);
  const [physicians, setPhysicians] = useState<Physician[]>();
  const [refresh, setRefresh] = useState(0);
  const [changed, setChanged] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const loadVersions = useCallback(async () => {
    setLoading(true);
    // Both server responses already specify private, no-store. A Cache-Control
    // request header would require an unsupported cross-origin preflight.
    const [configurations, approvals] = await Promise.allSettled([
      api.get<ClinicalConfigurationVersion[]>('/clinic/lab-clinical-configurations'),
      api.get<AnalyzerMappingApproval[]>('/clinic/lab-equipment-integration-approvals'),
    ]);
    setVersions(configurations.status === 'fulfilled' && Array.isArray(configurations.value.data)
      ? configurations.value.data : undefined);
    setAnalyzerApprovals(approvals.status === 'fulfilled' && Array.isArray(approvals.value.data)
      ? approvals.value.data : undefined);
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadVersions();
  }, [loadVersions]);

  useEffect(() => {
    if (!isAdmin) return;
    const request = new AbortController();
    setPhysicians(undefined);
    void readPhysicians(request.signal).then(rows => {
      if (!request.signal.aborted) setPhysicians(rows);
    }).catch(() => {
      if (!request.signal.aborted) setPhysicians([]);
    });
    return () => request.abort();
  }, [isAdmin, refresh]);

  const orderedVersions = useMemo(
    () => [...(versions ?? [])].sort((left, right) => right.version_no - left.version_no),
    [versions],
  );

  // Share the route-level guard with the workbenches. A configuration is
  // saved only by the explicit draft command, never by navigating away.
  useLayoutEffect(() => {
    if (!changed) return;
    return registerDirtySource({ id: 'clinical-config', isDirty: () => true, save: null });
  }, [changed, registerDirtySource]);
  useLayoutEffect(() => {
    if (!busy) return;
    onPendingChange(true);
    return () => onPendingChange(false);
  }, [busy, onPendingChange]);

  const replaceDraft = (action: () => void) => {
    if (!busy) guardTransition(action, { sourceIds: ['clinical-config'] });
  };

  const resetEditor = () => {
    setChanged(false);
    setEditingVersionId(null);
    setPrimaryId('');
    setSubstituteId('');
    setSnapshotText(EMPTY_SNAPSHOT);
    setFeedback(null);
  };

  const editVersion = (version: ClinicalConfigurationVersion, copy = false) => {
    setChanged(copy);
    setEditingVersionId(copy ? null : version.id);
    setPrimaryId(version.primary_lab_physician_user_id?.toString() ?? '');
    setSubstituteId(version.substitute_lab_physician_user_id?.toString() ?? '');
    setSnapshotText(JSON.stringify(version.configuration_snapshot, null, 2));
    setFeedback(null);
  };

  const mutate = async (operation: () => Promise<void>) => {
    try {
      setBusy(true);
      setFeedback(null);
      await operation();
    } catch {
      setFeedback('error');
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = () => mutate(async () => {
    const primary = assigneeValue(primaryId);
    const substitute = assigneeValue(substituteId);
    if ((primary !== null && primary === substitute) ||
        [primary, substitute].some(id => id !== null && !physicians?.some(row => row.id === id))) {
      setFeedback('invalid');
      return;
    }
    const status = draftStatus(snapshotText);
    if (status !== 'ready' && status !== 'incomplete') {
      setFeedback(status);
      return;
    }
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(snapshotText);
    } catch {
      setFeedback('invalid');
      return;
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      setFeedback('invalid');
      return;
    }
    const body = {
      configuration_snapshot: snapshot,
      primary_lab_physician_user_id: primary,
      substitute_lab_physician_user_id: substitute,
    };
    const response = editingVersionId
      ? await api.put(
        `/clinic/lab-clinical-configurations/${editingVersionId}`,
        body,
      ) as AxiosResponse<ClinicalConfigurationVersion>
      : await api.post(
        '/clinic/lab-clinical-configurations',
        body,
      ) as AxiosResponse<ClinicalConfigurationVersion>;
    setChanged(false);
    setEditingVersionId(response.data.id);
    setFeedback('saved');
    await loadVersions();
  });

  const submitDraft = () => {
    if (editingVersionId == null || changed || !canSubmit) return;
    return mutate(async () => {
      await api.post(`/clinic/lab-clinical-configurations/${editingVersionId}/submit`);
      resetEditor();
      setFeedback('submitted');
      await loadVersions();
    });
  };

  const approveVersion = (versionId: number) => mutate(async () => {
    await api.post(`/clinic/lab-clinical-configurations/${versionId}/approve`);
    setFeedback('approved');
    await loadVersions();
  });

  const approveAnalyzerMapping = (versionId: number) => mutate(async () => {
    await api.post(`/clinic/lab-equipment-integration-versions/${versionId}/clinical-approval`);
    setFeedback('mappingApproved');
    await loadVersions();
  });

  const canApprove = (version: ClinicalConfigurationVersion) => Boolean(
    isLab
    && currentUser?.id != null
    && version.status === 'PENDING_APPROVAL'
    && [version.primary_lab_physician_user_id, version.substitute_lab_physician_user_id]
      .some((assignee) => assignee != null && String(assignee) === String(currentUser.id)),
  );

  const name = (id: number | null) => id == null ? t('labClinicalConfig.unassigned')
    : isLab && String(currentUser.id) === String(id) ? `${t('labClinicalConfig.you')} (#${id})`
    : physicians?.find(row => row.id === id)?.label ?? '#' + id;
  const canSubmit = Boolean(primaryId && primaryId !== substituteId &&
    [primaryId, substituteId].every(value => !value || physicians?.some(row => String(row.id) === value)) &&
    draftStatus(snapshotText) === 'ready');
  function markChanged() { setChanged(true); setFeedback(null); }
  function picker(key: string, value: string, other: string, setValue: (next: string) => void) {
    const label = t('labClinicalConfig.' + key);
    const options = (physicians ?? []).filter(row => String(row.id) !== other)
      .map(row => ({ label: row.label, value: String(row.id) }));
    if (value && !options.some(row => row.value === value)) {
      options.push({ value, label: '#' + value + ' · ' + t('labClinicalConfig.unavailable') });
    }
    return <Select label={label} aria-label={label} value={value} disabled={busy || !physicians}
      placeholder={t('labClinicalConfig.unassigned')}
      options={[{ label: t('labClinicalConfig.unassigned'), value: '' }, ...options]}
      onValueChange={next => { markChanged(); setValue(String(next)); }} />;
  }
  const isFailure = ['error', 'invalid', 'methodHelp', 'reasonHelp'].includes(feedback ?? '');
  const feedbackKey = feedback ? `labClinicalConfig.${feedback}` : null;

  return (
    <Card variant="filled" padding="none" aria-labelledby="lab-clinical-config-title">
      <CardHeader className="lab-flex-between-wrap">
        <div>
          <h2 id="lab-clinical-config-title" className="lab-panel-title">
            <FileText size={20} aria-hidden="true" />
            <span>{t('labClinicalConfig.title')}</span>
          </h2>
          <p>{t('labClinicalConfig.description')}</p>
        </div>
        <div className="lab-flex-center-8">
          <Button type="button" variant="outline" size="small" onClick={() => { setRefresh(n => n + 1); void loadVersions(); }} disabled={loading || busy}>
            <RefreshCw size={14} aria-hidden="true" />
            {t('labClinicalConfig.refresh')}
          </Button>
          <Button type="button" variant="ghost" size="small" disabled={busy} onClick={() => replaceDraft(onClose)}>
            {t('labClinicalConfig.close')}
          </Button>
        </div>
      </CardHeader>

      <CardContent>
        <p className="lab-workspace-empty">{t('labClinicalConfig.noPatientData')}</p>
        {feedbackKey && (
          <Alert
            type={isFailure ? 'error' : 'info'}
            role={isFailure ? 'alert' : 'status'}
            description={t(feedbackKey)}
          />
        )}

        <section aria-labelledby="lab-clinical-config-versions">
          <div className="lab-flex-between-wrap">
            <h3 id="lab-clinical-config-versions">{t('labClinicalConfig.versions')}</h3>
            {isAdmin && (
              <Button type="button" size="small" variant="outline" onClick={() => replaceDraft(resetEditor)} disabled={busy}>
                <SquarePen size={14} aria-hidden="true" />
                {t('labClinicalConfig.newDraft')}
              </Button>
            )}
          </div>
          {loading ? (
            <p role="status">{t('labClinicalConfig.loading')}</p>
          ) : !versions ? (
            <p role="alert">{t('labClinicalConfig.error')}</p>
          ) : orderedVersions.length === 0 ? (
            <p>{t('labClinicalConfig.empty')}</p>
          ) : (
            <ul className="lab-list-reset">
              {orderedVersions.map((version) => {
                const assigned = canApprove(version);
                return (
                  <li key={version.id} className="lab-card-secondary">
                    <div className="lab-flex-between-wrap">
                      <h4>{t('labClinicalConfig.version', { version: version.version_no })}</h4>
                      <Badge variant={version.status === 'APPROVED' ? 'success' : version.status === 'PENDING_APPROVAL' ? 'warning' : 'info'}>
                        {t(`labClinicalConfig.status.${version.status.toLowerCase()}`)}
                      </Badge>
                    </div>
                    <p>
                      {t('labClinicalConfig.primary')}: {name(version.primary_lab_physician_user_id)}
                      {' · '}
                      {t('labClinicalConfig.substitute')}: {name(version.substitute_lab_physician_user_id)}
                    </p>
                    <p>{t('labClinicalConfig.instructionCount', {
                      count: Array.isArray(version.configuration_snapshot.method_instructions)
                        ? version.configuration_snapshot.method_instructions.length
                        : 0,
                    })}</p>
                    {isAdmin && version.status === 'DRAFT' && (
                      <Button type="button" size="small" variant="outline" onClick={() => replaceDraft(() => editVersion(version))} disabled={busy}>
                        <SquarePen size={14} aria-hidden="true" />
                        {t('labClinicalConfig.editDraft')}
                      </Button>
                    )}
                    {isAdmin && version.status === 'APPROVED' && (
                      <Button type="button" variant="outline" size="small" disabled={busy || changed}
                        onClick={() => editVersion(version, true)}>{t('labClinicalConfig.copy')}</Button>
                    )}
                    {assigned && <ApprovalPreview snapshot={version.configuration_snapshot} />}
                    {assigned && (
                      <Button type="button" size="small" variant="primary" onClick={() => void approveVersion(version.id)} disabled={busy}>
                        <Check size={14} aria-hidden="true" />
                        {t('labClinicalConfig.approve')}
                      </Button>
                    )}
                    {version.approved_by_user_id != null && (
                      <p>{t('labClinicalConfig.approvedBy', { userId: version.approved_by_user_id })}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="lab-analyzer-approval-title" className="lab-card-secondary">
          <h3 id="lab-analyzer-approval-title">{t('labClinicalConfig.analyzerApprovals')}</h3>
          <p>{t('labClinicalConfig.analyzerApprovalsDescription')}</p>
          {loading ? null : !analyzerApprovals ? (
            <p role="alert">{t('labClinicalConfig.error')}</p>
          ) : analyzerApprovals.length === 0 ? (
            <p>{t('labClinicalConfig.analyzerApprovalsEmpty')}</p>
          ) : (
            <ul className="lab-list-reset">
              {analyzerApprovals.map((profile) => (
                <li key={profile.version_id} className="lab-card-secondary">
                  <h4>{t('labClinicalConfig.analyzerProfile', {
                    equipment: profile.equipment_name,
                    model: profile.equipment_model ?? t('labClinicalConfig.unassigned'),
                    version: profile.version_no,
                  })}</h4>
                  <p>{profile.adapter_key} · {profile.protocol_code}</p>
                  <p>{t('labClinicalConfig.simulatorStatus', { status: profile.simulator_validation_status })}</p>
                  <p>{t('labClinicalConfig.physicalStatus', { status: profile.physical_validation_status })}</p>
                  <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {JSON.stringify(profile.mapping_profile, null, 2)}
                  </pre>
                  {isLab && currentUser?.id != null && (
                    <Button
                      type="button"
                      size="small"
                      variant="primary"
                      onClick={() => void approveAnalyzerMapping(profile.version_id)}
                      disabled={busy}
                    >
                      <Check size={14} aria-hidden="true" />
                      {t('labClinicalConfig.approveAnalyzerMapping')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {isAdmin && (
          <section aria-labelledby="lab-clinical-config-editor">
            <h3 id="lab-clinical-config-editor">
              {editingVersionId == null
                ? t('labClinicalConfig.editorNew')
                : t('labClinicalConfig.editorVersion', { id: editingVersionId })}
            </h3>
            {!physicians?.length && <p role="status">{t(
              physicians ? 'labClinicalConfig.noStaff' : 'labClinicalConfig.loading')}</p>}
            <div className="lab-flex-between-wrap">
              {picker('primary', primaryId, substituteId, setPrimaryId)}
              {picker('substitute', substituteId, primaryId, setSubstituteId)}
            </div>
            <LabClinicalDraftFields text={snapshotText} disabled={busy}
              onChange={next => { markChanged(); setSnapshotText(next); }} />
            {!canSubmit && <p>{t('labClinicalConfig.incomplete')}</p>}
            {changed && <p>{t('labClinicalConfig.unsaved')}</p>}
            <div className="lab-flex-center-8">
              <Button type="button" variant="primary" onClick={() => void saveDraft()} disabled={busy || loading || !versions}>
                <Save size={14} aria-hidden="true" />
                {t('labClinicalConfig.saveDraft')}
              </Button>
              {editingVersionId != null && versions?.some((version) => version.id === editingVersionId && version.status === 'DRAFT') && (
                <Button type="button" variant="outline" onClick={() => void submitDraft()} disabled={busy || changed || !canSubmit}>
                  <Send size={14} aria-hidden="true" />
                  {t('labClinicalConfig.submit')}
                </Button>
              )}
            </div>
          </section>
        )}
      </CardContent>
    </Card>
  );
}

export default LabClinicalConfigurationPanel;

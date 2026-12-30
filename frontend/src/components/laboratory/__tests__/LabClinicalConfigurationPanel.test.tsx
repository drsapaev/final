import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '../../../contexts/ThemeContext';
import { useDirtyTransitionGuard } from '../hooks/useDirtyTransitionGuard';
import LabClinicalConfigurationPanel from '../LabClinicalConfigurationPanel';

const mocks = vi.hoisted(() => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
  subscribe: vi.fn((_listener: (state: {profile: unknown}) => void) => () => undefined),
  user: null as null | { id: number; role: string; is_active?: boolean },
}));

vi.mock('../../../api/client', () => ({ api: mocks.api, default: mocks.api }));
vi.mock('../../../stores/auth', () => ({
  default: {
    getState: () => ({ profile: mocks.user }),
    subscribe: mocks.subscribe,
  },
}));
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const pendingVersion = {
  id: 21,
  version_no: 4,
  status: 'PENDING_APPROVAL' as const,
  configuration_snapshot: {
    method_instructions: [{ method_code: 'SYNTHETIC-METHOD' }],
  },
  primary_lab_physician_user_id: 7,
  substitute_lab_physician_user_id: 8,
  approved_by_user_id: null,
  approved_role_code: null,
  approval_authority_snapshot: null,
  approved_at: null,
  created_at: '2026-11-27T00:00:00Z',
};

const pendingAnalyzerMapping = {
  version_id: 51,
  profile_id: 31,
  version_no: 2,
  equipment_id: 11,
  equipment_name: 'Synthetic chemistry analyzer',
  equipment_model: 'SYNTHETIC MODEL',
  adapter_key: 'hl7_v2',
  protocol_code: 'hl7_v2',
  mapping_profile: {
    analyte_codes: { 'SYNTHETIC-GLU': 'glucose' },
    unit_codes: { 'SYNTHETIC-GLU': { 'SYNTHETIC-MMOL': 'mmol_l' } },
    flag_codes: {},
  },
  simulator_validation_status: 'PASS' as const,
  physical_validation_status: 'NOT_RUN' as const,
};

function directory(path: string) {
  if (path === '/clinic/lab-physicians') return [
    { id: 7, username: 'SYNTHETIC-7', full_name: 'SYNTHETIC-A' },
    { id: 8, username: 'SYNTHETIC-8', full_name: 'SYNTHETIC-B' },
    { id: 11, username: 'SYNTHETIC-login', full_name: null },
  ];
  return [];
}

function renderPanel(onClose = vi.fn(), onPendingChange = vi.fn()) {
  function Panel() {
    const guard = useDirtyTransitionGuard();
    return <>
      <LabClinicalConfigurationPanel onClose={onClose} onPendingChange={onPendingChange}
        registerDirtySource={guard.registerDirtySource} guardTransition={guard.guardTransition} />
      {guard.guardDialog}
    </>;
  }
  return render(<ThemeProvider><Panel /></ThemeProvider>);
}

describe('LabClinicalConfigurationPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user = null;
    mocks.api.get.mockImplementation((path: string) => Promise.resolve({
      data: directory(path),
    }));
    mocks.api.post.mockResolvedValue({ data: pendingVersion });
    mocks.api.put.mockResolvedValue({ data: pendingVersion });
  });

  it('shows approval only to the configured primary or substitute Lab physician', async () => {
    mocks.user = { id: 8, role: 'Lab', is_active: true };
    mocks.api.get.mockImplementation((path: string) => Promise.resolve({
      data: path === '/clinic/lab-clinical-configurations' ? [pendingVersion] : [],
    }));

    renderPanel();

    expect(await screen.findByText('labClinicalConfig.version')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'labClinicalConfig.approve' }));
    await waitFor(() => {
      expect(mocks.api.post).toHaveBeenCalledWith(
        '/clinic/lab-clinical-configurations/21/approve',
      );
    });
  });

  it('lets the primary physician review methods and exceptions before approving the original version', async () => {
    mocks.user = { id: 7, role: 'Lab', is_active: true };
    const snapshot = {
      method_instructions: ['A', 'B'].map(code => ({
        method_code: 'SYNTHETIC-' + code,
        method_version: 'V1',
        language_code: 'ru',
        instruction_text: 'Synthetic method ' + code,
        source_ref: 'Synthetic document ' + code,
      })),
      not_applicable_reasons: {
        reference_intervals: 'Synthetic interval exception',
        qc_rules: 'Synthetic quality exception',
      },
      critical_values: [{ rule_code: 'SYNTHETIC-RULE' }],
    };
    mocks.api.get.mockImplementation((path: string) => Promise.resolve({
      data: path === '/clinic/lab-clinical-configurations'
        ? [{ ...pendingVersion, configuration_snapshot: snapshot }] : [],
    }));

    renderPanel();
    expect(await screen.findByText('Synthetic method A')).toBeVisible();
    expect(screen.getByText('Synthetic method B')).toBeVisible();
    expect(screen.getByText(/labClinicalConfig.you \(#7\)/)).toBeVisible();
    expect(screen.getByText('labClinicalConfig.notApplicable · Synthetic interval exception')).toBeVisible();
    expect(screen.getByText('labClinicalConfig.notApplicable · Synthetic quality exception')).toBeVisible();
    expect(screen.getByText('labClinicalConfig.reviewRules')).toBeVisible();
    const summary = screen.getByText('labClinicalConfig.snapshot');
    const details = summary.closest('details');
    expect(details).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(details?.querySelector('pre')?.textContent).toBe(JSON.stringify(snapshot, null, 2));
    expect(mocks.api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'labClinicalConfig.approve' }));
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledExactlyOnceWith(
      '/clinic/lab-clinical-configurations/21/approve',
    ));
    expect(mocks.api.put).not.toHaveBeenCalled();
    expect(mocks.api.get).not.toHaveBeenCalledWith('/clinic/lab-physicians', expect.anything());
  });

  it('does not expose draft editing or approval actions to an unassigned user', async () => {
    mocks.user = { id: 42, role: 'Lab', is_active: true };
    mocks.api.get.mockImplementation((path: string) => Promise.resolve({
      data: path === '/clinic/lab-clinical-configurations' ? [pendingVersion] : [],
    }));

    renderPanel();

    await screen.findByText('labClinicalConfig.version');
    expect(screen.queryByText('labClinicalConfig.snapshot')).toBeNull();
    expect(screen.queryByText(/labClinicalConfig.you/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'labClinicalConfig.approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'labClinicalConfig.newDraft' })).toBeNull();
    expect(mocks.api.get).not.toHaveBeenCalledWith('/clinic/lab-physicians', expect.anything());
  });

  it('lets the assigned Lab physician approve an analyzer mapping version', async () => {
    mocks.user = { id: 8, role: 'Lab', is_active: true };
    mocks.api.get.mockImplementation((path: string) => Promise.resolve({
      data: path === '/clinic/lab-clinical-configurations'
        ? [pendingVersion]
        : [pendingAnalyzerMapping],
    }));

    renderPanel();

    expect(await screen.findByText('labClinicalConfig.analyzerProfile')).toBeInTheDocument();
    expect(screen.getByText(/SYNTHETIC-GLU/)).toBeInTheDocument();
    expect(screen.getByText('labClinicalConfig.physicalStatus')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {
      name: 'labClinicalConfig.approveAnalyzerMapping',
    }));
    await waitFor(() => {
      expect(mocks.api.post).toHaveBeenCalledWith(
        '/clinic/lab-equipment-integration-versions/51/clinical-approval',
      );
    });
  });

  it('lets Admin save a new draft without seeding any clinic clinical values', async () => {
    mocks.user = { id: 2, role: 'Admin', is_active: true };
    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'labClinicalConfig.newDraft' }));
    const first = screen.getByLabelText('labClinicalConfig.primary');
    await waitFor(() => expect(first).toBeEnabled());
    fireEvent.click(first);
    expect(screen.getByRole('option', { name: 'SYNTHETIC-login' })).toBeVisible();
    fireEvent.click(screen.getByRole('option', { name: /SYNTHETIC-A/ }));
    fireEvent.click(screen.getByLabelText('labClinicalConfig.substitute'));
    expect(screen.queryByRole('option', { name: /SYNTHETIC-A/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /SYNTHETIC-B/ }));
    fireEvent.click(screen.getByRole('button', { name: 'labClinicalConfig.saveDraft' }));

    await waitFor(() => {
      expect(mocks.api.post).toHaveBeenCalledWith(
        '/clinic/lab-clinical-configurations',
        expect.objectContaining({
          primary_lab_physician_user_id: 7,
          substitute_lab_physician_user_id: 8,
          configuration_snapshot: expect.objectContaining({
            reference_intervals: [],
            critical_values: [],
            qc_rules: [],
          }),
        }),
      );
    });
  });

  it('asks before abandoning edited settings and preserves them on cancel', async () => {
    mocks.user = { id: 2, role: 'Admin' };
    const close = vi.fn();
    renderPanel(close);
    fireEvent.click(await screen.findByText('labClinicalConfig.addMethod'));
    const input = screen.getByLabelText('labClinicalConfig.method_code');
    fireEvent.change(input, { target: { value: 'SYNTHETIC' } });
    for (const action of ['newDraft', 'close']) {
      fireEvent.click(screen.getByText('labClinicalConfig.' + action));
      fireEvent.click(await screen.findByText('confirm.unsaved_stay'));
      expect(close).not.toHaveBeenCalled();
      expect(input).toHaveValue('SYNTHETIC');
    }
    fireEvent.click(screen.getByText('labClinicalConfig.close'));
    fireEvent.click(await screen.findByText('confirm.unsaved_discard_and_continue'));
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  it('keeps the panel and document guarded until the submitted draft is saved', async () => {
    mocks.user = { id: 2, role: 'Admin' };
    let resolve!: () => void;
    mocks.api.post.mockImplementation(() => new Promise(done => {
      resolve = () => done({ data: pendingVersion });
    }));
    const close = vi.fn();
    const pending = vi.fn();
    renderPanel(close, pending);
    fireEvent.click(await screen.findByText('labClinicalConfig.addMethod'));
    for (const key of ['method_code', 'method_version', 'instruction_text', 'source_ref']) {
      fireEvent.change(screen.getByLabelText('labClinicalConfig.' + key), { target: { value: 'SYNTHETIC' } });
    }
    fireEvent.click(screen.getByText('labClinicalConfig.saveDraft'));
    expect(pending).toHaveBeenLastCalledWith(true);
    expect(screen.getByText('labClinicalConfig.close').closest('button')).toBeDisabled();
    await act(async () => resolve());
    expect(pending).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByText('labClinicalConfig.close'));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('builds an instruction with no JSON editing or automatic section exclusions', async () => {
    mocks.user = { id: 2, role: 'Admin' };
    renderPanel();
    fireEvent.click(await screen.findByText('labClinicalConfig.addMethod'));
    const method = { method_code: 'SYNTHETIC', method_version: '1', instruction_text: 'SYNTHETIC text', source_ref: 'test://method' };
    for (const [key, value] of Object.entries(method)) {
      fireEvent.change(screen.getByLabelText('labClinicalConfig.' + key), { target: { value } });
    }
    fireEvent.click(screen.getByText('labClinicalConfig.saveDraft'));
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/clinic/lab-clinical-configurations', expect.objectContaining({
        configuration_snapshot: { method_instructions: [method], reference_intervals: [], critical_values: [],
          qc_rules: [], not_applicable_reasons: {} },
      })));
  });

  it('copies approved rules into a new draft without changing thresholds or approving it', async () => {
    mocks.user = { id: 2, role: 'Admin' };
    const snapshot = {
      method_instructions: [{ method_code: 'SYNTHETIC', method_version: '2', instruction_text: 'SYNTHETIC',
        source_ref: 'test://method', language_code: 'ru' }],
      critical_values: [{ rule_code: 'SYNTHETIC', threshold: 42 }],
      not_applicable_reasons: { qc_rules: 'SYNTHETIC reason provided by clinic' },
    };
    mocks.api.get.mockImplementation((path: string) => Promise.resolve({ data: path === '/clinic/lab-clinical-configurations'
      ? [{ ...pendingVersion, status: 'APPROVED', configuration_snapshot: snapshot }] : directory(path) }));
    renderPanel();
    fireEvent.click(await screen.findByText('labClinicalConfig.copy'));
    expect(mocks.api.post).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByLabelText('labClinicalConfig.primary')).toHaveTextContent('SYNTHETIC-A'));
    fireEvent.click(screen.getByText('labClinicalConfig.saveDraft'));
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledExactlyOnceWith('/clinic/lab-clinical-configurations',
      expect.objectContaining({ configuration_snapshot: snapshot })));
    expect(mocks.api.put).not.toHaveBeenCalled();
  });

  it('tracks the authenticated actor after 2FA and discards the admin form on account change', async () => {
    renderPanel();
    expect(mocks.api.get).not.toHaveBeenCalled();
    const notify = mocks.subscribe.mock.calls[0][0];
    act(() => notify({ profile: { id: 2, role: 'Admin' } }));
    await screen.findByText('labClinicalConfig.empty');
    expect(screen.getByText('labClinicalConfig.editorNew')).toBeVisible();
    expect(mocks.api.get).toHaveBeenCalledWith('/clinic/lab-clinical-configurations');
    expect(mocks.api.get).toHaveBeenCalledWith('/clinic/lab-equipment-integration-approvals');
    expect(mocks.api.get).toHaveBeenCalledWith('/clinic/lab-physicians', expect.anything());
    expect(mocks.api.get.mock.calls.some(([path]) => path.startsWith('/users/'))).toBe(false);
    act(() => notify({ profile: { id: 7, role: 'Lab' } }));
    await screen.findByText('labClinicalConfig.empty');
    expect(screen.queryByText('labClinicalConfig.editorNew')).toBeNull();
    act(() => notify({ profile: null }));
    expect(screen.queryByText('labClinicalConfig.title')).toBeNull();
  });

  it('keeps successful configuration reads when the independent analyzer list fails', async () => {
    mocks.user = { id: 2, role: 'Admin' };
    mocks.api.get.mockImplementation(async (path: string) => {
      if (path === '/clinic/lab-equipment-integration-approvals') throw new Error('SYNTHETIC');
      return { data: path === '/clinic/lab-clinical-configurations'
        ? [{ ...pendingVersion, status: 'APPROVED' }] : directory(path) };
    });
    renderPanel();
    expect(await screen.findByText('labClinicalConfig.copy')).toBeVisible();
    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.queryByText('labClinicalConfig.analyzerApprovalsEmpty')).toBeNull();
  });
});

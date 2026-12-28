import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import type { ClinicSnapshot } from '../../../api/clinicWizard';
import type { AdminRegistrarTabsResponse, ResolvedRegistrarTab } from '../../../api/registrarTabs';
import ClinicWizardNames from '../ClinicWizardNames';
import ClinicWizard from '../ClinicWizard';
import { clinicPresets, parseDepartmentLaunch } from '../clinicWizardPresets';
import ClinicWizardStaff, { DiagnosticStaff } from '../ClinicWizardStaff';
import ClinicWizardTabs, { proposeTabs } from '../ClinicWizardTabs';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('../../../api/client', () => ({ api }));
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'ru' }),
}));

const initial: ClinicSnapshot = {
  version: 0, mode: 'existing', step: 1, selected: [], tabs_mode: 'legacy',
  clinic: { name: 'SYNTHETIC-Clinic', timezone: 'UTC', currency: 'UZS' },
  checks: [{ code: 'nurse_assignments', status: 'blocked', count: 1 }],
  profiles: [{
    key: 'xray', title: 'X-ray', kind: 'resource', active: true,
    doctors: 0, resources: 1, nurses: 0, services: 5, bookable: 4, registration_ready: true,
    service_ready: false, result_ready: false, qr_ready: false, issues: ['no_nurse', 'diagnostic_signer'],
  }],
};

const profile: ResolvedRegistrarTab = {
  target_kind: 'profile', target_id: 3, profile_key: 'xray', custom_title: null,
  title: 'X-ray', title_ru: null, icon: null, queue_tags: ['xr'], color: null,
  visible: true, available: true, reason_code: null,
};
const doctor: ResolvedRegistrarTab = {
  ...profile, target_kind: 'doctor', profile_key: null, title: 'SYNTHETIC', custom_title: 'SYNTHETIC',
};
const desk: AdminRegistrarTabsResponse = {
  mode: 'configured', version: 12, tabs: [doctor], options: [doctor, profile], profile_filters: [],
};
const saved: ClinicSnapshot = { ...initial, version: 4, step: 6, selected: ['xray'] };
const button = (name: string) => screen.getByRole('button', { name });
function ExampleEditor() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>Back to wizard</button>;
}
const wizard = () => render(
  <MemoryRouter initialEntries={['/admin/setup-directions']}>
    <Routes>
      <Route path="/admin/setup-directions" element={<ClinicWizard directions={[]} onRefresh={vi.fn()} />} />
      <Route path="/admin/clinic-management" element={<ExampleEditor />} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue({ data: initial });
});
afterEach(cleanup);

describe('Clinic setup', () => {
  it('requires explicit mode and active profiles, opens the real editors and saves only on request', async () => {
    wizard();
    expect(await screen.findByText(/SYNTHETIC-Clinic/)).toBeInTheDocument();
    expect(button('admin2.sdx_next')).toBeDisabled();
    fireEvent.click(button('clinicWizard.new'));
    fireEvent.click(button('admin2.sdx_next'));
    expect(button('admin2.sdx_next')).toBeDisabled();
    const newEnt = screen.getByRole('link', { name: /clinicWizard.ent/ });
    expect(newEnt).not.toHaveAttribute('target');
    expect(newEnt).toHaveAttribute('href', '/admin/clinic-management?clinicTab=departments&firstService=ent');
    expect(screen.getByRole('link', { name: /admin2.qp_page_title/ })).toHaveAttribute('href',
      '/admin/services?servicesTab=queue-profiles');
    fireEvent.click(screen.getByRole('checkbox', { name: /X-ray/ }));
    fireEvent.click(button('admin2.sdx_next'));
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    api.put.mockResolvedValueOnce({ data: { ...saved, mode: 'new', step: 3 } });
    fireEvent.click(button('clinicWizard.save'));
    await screen.findByText('clinicWizard.saved');
    expect(api.put).toHaveBeenCalledWith('/admin/clinic-wizard',
      { expected_version: 0, mode: 'new', step: 3, selected: ['xray'] });
  });

  it('returns from the editor to the unsaved step and selection, using fresh server facts', async () => {
    wizard();
    fireEvent.click(await screen.findByRole('button', { name: 'clinicWizard.new' }));
    fireEvent.click(button('admin2.sdx_next'));
    fireEvent.click(screen.getByRole('checkbox', { name: /X-ray/ }));
    fireEvent.click(screen.getByRole('link', { name: /clinicWizard.ent/ }));
    const back = await screen.findByRole('button', { name: 'Back to wizard' });
    api.get.mockResolvedValueOnce({ data: { ...initial, profiles: [
      ...initial.profiles, { ...initial.profiles[0], key: 'ent', title: 'SYNTHETIC ENT' },
    ] } });
    fireEvent.click(back);
    expect(await screen.findByRole('checkbox', { name: /SYNTHETIC ENT/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('checkbox', { name: /X-ray/ })).toHaveAttribute('aria-checked', 'true');
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('resumes a saved step and checks actual readiness without a booking', async () => {
    api.get.mockResolvedValue({ data: saved });
    api.post.mockResolvedValueOnce({ data: {
      ready: false, profiles: [{
        ...saved.profiles[0], issues: ['lab_qc', 'lab_independent', 'lab_template'],
        service_issues: { lab_template: ['L01', 'L05'] },
      }], service_count: 5, bookable_count: 4,
    } });
    wizard();
    fireEvent.click(await screen.findByRole('button', { name: 'clinicWizard.run' }));
    await screen.findByText('clinicWizard.notReady');
    expect(screen.getByText('clinicWizard.lab_independent')).toBeVisible();
    expect(screen.getByText('clinicWizard.lab_qc')).toBeVisible();
    expect(screen.getByText(/L01, L05/)).toBeVisible();
    expect(screen.getByText('clinicWizard.manualChecks')).toBeVisible();
    expect(screen.getByText('clinicWizard.testVisit')).toBeVisible();
    expect(screen.getByText('clinicWizard.testReceipt')).toBeVisible();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/admin/clinic-wizard/check', { selected: ['xray'] });
    expect(api.put).not.toHaveBeenCalled();
  });

  it('counts only the current selection and refreshes visibility after a dry run', async () => {
    const hidden = { ...initial.profiles[0], key: 'other', title: 'SYNTHETIC Hidden', issues: ['registrar_tab_missing'] };
    const snapshot: ClinicSnapshot = {
      ...saved, step: 2, selected: ['other'], profiles: [...saved.profiles, hidden],
      checks: [{ code: 'registrar_tabs', count: 1, status: 'warning' }],
    };
    api.get.mockResolvedValue({ data: snapshot });
    wizard();
    fireEvent.click(await screen.findByRole('checkbox', { name: /SYNTHETIC Hidden/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /X-ray/ }));
    fireEvent.click(screen.getByRole('button', { name: /clinicWizard.check/ }));
    expect(screen.getByText('clinicWizard.ok (0)')).toBeVisible();
    expect(screen.queryByText('clinicWizard.registrar_tab_missing')).toBeNull();
    api.post.mockResolvedValueOnce({ data: {
      profiles: [{ ...saved.profiles[0], issues: ['registrar_tab_missing'] }],
      ready: false, service_count: 5, bookable_count: 4,
    } });
    fireEvent.click(button('clinicWizard.run'));
    await screen.findByText('clinicWizard.warning (1)');
    expect(screen.getByText('clinicWizard.registrar_tab_missing')).toBeVisible();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('preserves unsaved choices on refresh, then requires explicit conflict resolution', async () => {
    wizard();
    fireEvent.click(await screen.findByRole('button', { name: 'clinicWizard.add' }));
    fireEvent.click(button('admin2.sdx_next'));
    fireEvent.click(screen.getByRole('checkbox', { name: /X-ray/ }));
    fireEvent.click(button('admin2.sdx_refresh'));
    await waitFor(() => expect(button('admin2.sdx_next')).toBeEnabled());
    api.put.mockRejectedValueOnce({ response: { status: 409 } });
    fireEvent.click(button('clinicWizard.save'));
    await screen.findByText('clinicWizard.conflict');
    expect(button('clinicWizard.save')).toBeDisabled();
    api.get.mockResolvedValueOnce({ data: saved });
    fireEvent.click(button('clinicWizard.resume'));
    await screen.findByRole('button', { name: 'clinicWizard.run' });
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('does not replace personal tabs or reveal other hidden profiles when adding a department', () => {
    const hidden = { ...profile, target_id: 20, profile_key: 'other', visible: false };
    const choice = { ...saved, mode: 'add' as const };
    const proposal = proposeTabs({ ...desk, tabs: [doctor, hidden] }, choice);
    expect(proposal.next).toEqual([doctor, hidden, profile]);
    expect(proposeTabs({ ...desk, mode: 'legacy' }, { ...saved, mode: 'new' }).next).toEqual([profile]);
    expect(proposeTabs({ ...desk, options: [] }, choice).unmatched).toEqual(['xray']);
  });

  it('warns before replacing automatic tabs and never saves implicitly', async () => {
    api.get.mockResolvedValueOnce({ data: { ...saved, step: 5 } })
      .mockResolvedValueOnce({ data: { ...desk, mode: 'legacy' } });
    wizard();
    expect(await screen.findByText('clinicWizard.manualTabs')).toBeVisible();
    expect(button('clinicWizard.apply')).toBeDisabled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('lets an admin apply only chosen additions and asks again if the selection changes', async () => {
    const second = { ...profile, target_id: 11, title: 'SYNTHETIC-Lab', profile_key: 'lab' };
    api.get.mockResolvedValueOnce({ data: { ...desk, options: [...desk.options, second] } });
    api.put.mockResolvedValueOnce({ data: { ...desk, tabs: [doctor, profile], version: 13 } });
    render(<ClinicWizardTabs selection={{ ...saved, selected: ['xray', 'lab'] }}
      locked={false} onBusy={vi.fn()} onSaved={vi.fn()} />);
    const confirmation = await screen.findByRole('checkbox', { name: 'clinicWizard.confirmTabs' });
    fireEvent.click(confirmation);
    fireEvent.click(screen.getByRole('checkbox', { name: 'SYNTHETIC-Lab' }));
    expect(button('clinicWizard.apply')).toBeDisabled();
    fireEvent.click(confirmation);
    fireEvent.click(button('clinicWizard.apply'));
    await screen.findByText('clinicWizard.applied');
    expect(api.put.mock.calls[0][1].tabs.map((item: { target_id: number }) => item.target_id)).toEqual([3, 3]);
  });

  it('shows a comparison and requires consent before updating versioned registrar tabs', async () => {
    api.get.mockResolvedValueOnce({ data: { ...saved, step: 5 } }).mockResolvedValueOnce({ data: desk })
      .mockResolvedValue({ data: { ...saved, step: 5 } });
    api.put.mockResolvedValueOnce({ data: { ...desk, tabs: [doctor, profile], version: 13 } });
    wizard();
    await screen.findByText('clinicWizard.after');
    expect(button('clinicWizard.apply')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'clinicWizard.confirmTabs' }));
    expect(api.put).not.toHaveBeenCalled();
    fireEvent.click(button('clinicWizard.apply'));
    await screen.findByText('clinicWizard.applied');
    expect(api.put).toHaveBeenCalledWith('/admin/registrar-tabs', {
      expected_version: 12, reason: 'configure_registrar_tabs',
      tabs: [{ target_kind: 'doctor', target_id: 3, visible: true, title: 'SYNTHETIC' },
        { target_kind: 'profile', target_id: 3, visible: true, title: null }],
    });
  });

  it('requires confirmation before assigning an active nurse to the selected resource', async () => {
    api.get.mockResolvedValueOnce({ data: [
      { id: 7, active: true, code: 'xr', display_name: 'SYNTHETIC XR' },
      { id: 8, active: true, code: 'other', display_name: 'Other room' },
    ] }).mockResolvedValueOnce({ data: { users: [{ id: 22, role: 'Nurse', is_active: true, username: 'SYNTHETIC N' }],
      total_pages: 1 } }).mockResolvedValue({ data: { total: 0, items: [] } });
    api.post.mockResolvedValueOnce({ data: {} });
    render(<ClinicWizardStaff resourceIds={[7]} locked={false} onSaved={vi.fn()} onBusy={vi.fn()} />);
    fireEvent.click(await screen.findByText('clinicWizard.choose'));
    expect(screen.queryByText(/Other room/)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByText(/SYNTHETIC XR/));
    fireEvent.click(await screen.findByText('clinicWizard.choose'));
    fireEvent.click(await screen.findByText('SYNTHETIC N'));
    fireEvent.click(button('clinicWizard.assign'));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(button('clinicWizard.confirm'));
    expect(api.post).toHaveBeenCalledWith('/admin/nurse-workplace-assignments',
      { queue_resource_id: 7, user_id: 22, cabinet_override: null });
  });
});

it.each([true, false])('only changes the selected diagnostic signing assignment after confirmation (active=%s)', async active => {
  const options = {
    doctors: [{ id: 14, name: 'SYNTHETIC Dr' }],
    rooms: [{ id: 6, name: 'SYNTHETIC X', doctor_ids: active ? [] : [14] },
      { id: 8, name: 'Other room', doctor_ids: [] }],
  };
  api.get.mockResolvedValueOnce({ data: options });
  api.put.mockResolvedValueOnce({ data: { ...options,
    rooms: [{ id: 6, name: 'SYNTHETIC X', doctor_ids: active ? [14] : [] }] } });
  render(<DiagnosticStaff resourceIds={[6]} locked={false} onSaved={vi.fn()} onBusy={vi.fn()} />);
  fireEvent.click(await screen.findByText('clinicWizard.choose'));
  expect(screen.queryByText(/Other room/)).not.toBeInTheDocument();
  fireEvent.click(await screen.findByText('SYNTHETIC X'));
  fireEvent.click(await screen.findByText('clinicWizard.choose'));
  fireEvent.click(await screen.findByText(/SYNTHETIC Dr ·/));
  fireEvent.click(button(active ? 'clinicWizard.assign' : 'clinicWizard.remove'));
  expect(api.put).not.toHaveBeenCalled();
  fireEvent.click(button('clinicWizard.confirm'));
  await screen.findByText('clinicWizard.applied');
  expect(api.put).toHaveBeenCalledWith('/diagnostics/assignments',
    { queue_resource_id: 6, doctor_id: 14, active });
});

it('repairs only the explicitly confirmed private doctor name', async () => {
  const saved = vi.fn();
  api.put.mockResolvedValue({ data: {} });
  render(<ClinicWizardNames candidates={[
    { doctor_id: 3, user_id: 7, name: 'SYNTHETIC-A', specialty: 'ent', username: 'a' },
    { doctor_id: 4, user_id: 8, name: 'SYNTHETIC-B', specialty: 'ent', username: 'b' },
  ]} locked={false} onBusy={vi.fn()} onSaved={saved} />);
  fireEvent.click(screen.getAllByText('clinicWizard.copyName')[1]);
  expect(api.put).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('clinicWizard.confirmName'));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(api.put).toHaveBeenCalledExactlyOnceWith('/users/users/8', {
    repair_doctor_name: 4, full_name: 'SYNTHETIC-B',
  });
  cleanup();
});

it('limits department launch to one known template and the departments tab', () => {
  expect(clinicPresets.filter(item => item.kind === 'doctor')).toHaveLength(6);
  expect(clinicPresets.filter(item => item.kind === 'resource')).toHaveLength(5);
  for (const preset of clinicPresets) {
    expect(parseDepartmentLaunch('?clinicTab=departments&firstService=' + preset.key)).toEqual({
      departments: true, preset,
    });
  }
  expect(parseDepartmentLaunch('?firstService=xray')).toEqual({ departments: false, preset: undefined });
  expect(parseDepartmentLaunch('?clinicTab=departments&firstService=unknown').preset).toBeUndefined();
  expect(parseDepartmentLaunch('?clinicTab=departments&firstService=xray&firstService=ent').preset).toBeUndefined();
});

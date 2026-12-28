import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ClinicWizard from '../ClinicWizard';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock('../../../api/client', () => ({ api }));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (s: string) => s }) }));
const base = '/admin/permissions';
const employee = { id: 12, username: 'SYNTHETIC-lab', full_name: 'SYNTHETIC Reviewer' };
const profile = {
  key: 'laboratory', title: 'SYNTHETIC Lab', kind: 'resource', active: true, doctors: 0, resources: 1, nurses: 0,
  services: 1, bookable: 1, registration_ready: true, service_ready: false, result_ready: false, qr_ready: false,
};
const permissionCatalog = ['lab:qc', 'lab:review', 'lab:release', 'other'].map((codename, index) => ({
  id: index + 1, codename, name: 'SYNTHETIC ' + codename, category: 'lab', is_active: true,
}));
const mount = () => render(<MemoryRouter><ClinicWizard directions={[]} onRefresh={vi.fn()} /></MemoryRouter>);
const button = (name: string) => screen.getByRole('button', { name });
const access = base + '/users/12/permissions';
let mode: string;
let assigned: boolean;
let mapped: boolean;
let active: boolean;

beforeEach(() => {
  vi.resetAllMocks();
  mode = 'new';
  assigned = false;
  mapped = false;
  active = true;
  api.get.mockImplementation(async (path: string) => {
    switch (path) {
      case '/admin/clinic-wizard': return { data: {
        version: 1, mode, step: 4, selected: ['laboratory'], tabs_mode: 'legacy', checks: [],
        clinic: { name: 'SYNTHETIC-Clinic', timezone: 'UTC', currency: 'UZS' },
        profiles: [{ ...profile, issues: mapped ? ['lab_approval'] : ['lab_approval', 'lab_template'],
          service_issues: mapped ? {} : { lab_template: ['L01'] } }],
      } };
      case '/clinic/lab-physicians': return { data: active ? [employee] : [] };
      case '/lab/templates': return { data: [{ code: 'cbc_oak' }] };
      case base + '/permissions': return { data: permissionCatalog };
      case access: return { data: {
        user_id: employee.id, username: employee.username,
        permissions: assigned ? ['lab:qc', 'lab:review'] : ['lab:review'],
        lab_grants: assigned ? [{ permission_id: 1, override_id: 77 }] : [],
      } };
      default: throw new Error(path);
    }
  });
  api.post.mockImplementation(async (path: string) => {
    if (path === '/lab/template-resolutions/resolve') {
      mapped = true;
      return { data: { unmapped_service_codes: [] } };
    }
    if (path !== base + '/users/permission-override') throw new Error(path);
    assigned = true;
    return { data: { success: true, override_type: 'grant', override_id: 77 } };
  });
  api.delete.mockImplementation(async () => {
    assigned = false;
    return { data: { success: true } };
  });
});
afterEach(cleanup);

async function selectEmployee() {
  fireEvent.click(await screen.findByLabelText('setupLab.employee'));
  fireEvent.click(await screen.findByRole('option', { name: /SYNTHETIC Reviewer/ }));
  await screen.findByRole('button', { name: 'setupLab.grant · lab:qc' });
}

describe('Clinic wizard laboratory setup', () => {
  it('initializes standard templates only after explicit consent, without a patient or a clinical rule', async () => {
    mount();
    const load = await screen.findByRole('button', { name: 'setupLab.load' });
    expect(load).toBeDisabled();
    expect(api.get).not.toHaveBeenCalledWith('/lab/templates');
    fireEvent.click(screen.getByRole('checkbox', { name: 'setupLab.consent' }));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(load);
    await screen.findByText(/setupLab.loaded/);
    await waitFor(() => expect(screen.queryByText('setupLab.load')).toBeNull());
    expect(api.get).toHaveBeenCalledWith('/lab/templates');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/lab/template-resolutions/resolve', { service_codes: ['L01'] });
    expect(api.put).not.toHaveBeenCalled();
    expect(screen.getByText('clinicWizard.lab_approval')).toBeVisible();
  });

  it('does not offer baseline initialization for an existing clinic', async () => {
    mode = 'existing';
    mount();
    await screen.findByLabelText('setupLab.employee');
    expect(screen.queryByText('setupLab.load')).toBeNull();
    expect(api.get).not.toHaveBeenCalledWith('/lab/templates');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('confirms each individual change and never exposes removal of inherited privileges', async () => {
    mount();
    await selectEmployee();
    expect(screen.queryByText(/other/)).toBeNull();
    expect(screen.queryByRole('button', { name: /lab:review/ })).toBeNull();
    fireEvent.click(button('setupLab.grant · lab:qc'));
    expect(screen.getByText('setupLab.grantImpact')).toBeVisible();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(button('admin2.cancel'));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(button('setupLab.grant · lab:qc'));
    fireEvent.click(button('clinicWizard.confirm · lab:qc'));
    await waitFor(() => expect(button('setupLab.revoke · lab:qc')).toBeEnabled());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(base + '/users/permission-override', {
      user_id: 12, permission_id: 1, override_type: 'grant', reason: 'clinic_wizard_lab',
    });
    expect(api.get).toHaveBeenCalledWith(access, { params: { use_cache: false } });
    fireEvent.click(button('setupLab.revoke · lab:qc'));
    expect(api.delete).not.toHaveBeenCalled();
    fireEvent.click(button('clinicWizard.confirm · lab:qc'));
    await waitFor(() => expect(button('setupLab.grant · lab:qc')).toBeEnabled());
    expect(api.delete).toHaveBeenCalledWith(base + '/users/12/permission-override/77', { params: { permission_id: 1 } });
  });

  it('blocks a stale grant when the selected employee is no longer an active Lab user', async () => {
    mount();
    await selectEmployee();
    fireEvent.click(button('setupLab.grant · lab:qc'));
    active = false;
    fireEvent.click(button('clinicWizard.confirm · lab:qc'));
    await screen.findByText('clinicWizard.failed');
    expect(api.post).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });
});

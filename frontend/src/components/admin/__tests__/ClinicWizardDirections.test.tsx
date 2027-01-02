import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { ClinicSnapshot } from '../../../api/clinicWizard';
import ClinicWizard from '../ClinicWizard';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('../../../api/client', () => ({ api }));
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'ru' }),
}));

const directions = ['cardiology', 'neurology', 'endocrinology', 'pediatrics', 'ent', 'gynecology',
  'xray', 'ultrasound', 'laboratory', 'physiotherapy', 'procedures'];
const defaults = ['cardiology', 'laboratory'];
const service = (key: string, code: string, active = true) => ({
  service_code: code, department_key: key, queue_tag: key, active,
});
let active: string[];
let catalog: ReturnType<typeof service>[];
let specialties: string[];
function snapshot(): ClinicSnapshot {
  return {
    version: 1, mode: 'new', step: 2, selected: [], tabs_mode: 'legacy',
    clinic: { name: 'SYNTHETIC-Clinic', timezone: 'UTC', currency: 'UZS' }, checks: [],
    profiles: active.map(key => ({
      key, title: 'SYNTHETIC-' + key, kind: 'unresolved', active: true,
      doctors: 0, resources: 0, nurses: 0, services: catalog.filter(s => s.active && s.queue_tag === key).length,
      bookable: 0, registration_ready: false, service_ready: false, result_ready: null, qr_ready: false, issues: [],
    })),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  active = [...defaults];
  catalog = [];
  specialties = ['cardiology'];
  api.get.mockImplementation(async (path: string) => {
    switch (path) {
      case '/admin/clinic-wizard': return { data: snapshot() };
      case '/admin/departments': return { data: { success: true, data: active.map(key => ({ key, active: true })) } };
      case '/queue/admin/directions': return { data: { directions: active.map(key => ({
        profile: { key, queue_tags: [key], department_key: key, is_active: true }, effective_availability: 'available',
      })) } };
      case '/admin/doctors-catalog': return { data: specialties.map(code => ({ code, active: true })) };
      case '/services': return { data: catalog };
      default: throw new Error(path);
    }
  });
  api.post.mockImplementation(async (path, body) => {
    if (path === '/admin/doctors-catalog') {
      specialties.push(body.code);
      return { data: body };
    }
    if (path === '/services') {
      catalog.push(body);
      return { data: body };
    }
    if (path !== '/admin/departments') throw new Error(path);
    active.push(body.key);
    catalog.push(service(body.key, body.integration.service_code));
    return { data: { success: true, data: body, integration: {
      default_service_created: true, queue_profile_created: true,
    } } };
  });
});
afterEach(cleanup);

const button = (name: string) => screen.getByRole('button', { name });
const quick = () => within(screen.getByRole('region', { name: 'quickSetup.title' }));
const select = (key: string) => fireEvent.click(quick().getByRole('checkbox', { name: 'clinicWizard.' + key }));
const field = (key: string, field: string) => quick().getByRole('textbox',
  { name: 'clinicWizard.' + key + ' · admin2.dept_service_' + field + '_label' });
const change = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
function mount() {
  render(<MemoryRouter><ClinicWizard directions={[]} onRefresh={vi.fn()} /></MemoryRouter>);
}
async function open() {
  fireEvent.click(await screen.findByRole('button', { name: 'quickSetup.start' }));
  await screen.findByRole('checkbox', { name: 'quickSetup.all' });
}

describe('New clinic profile provisioning', () => {
  it('previews 11 profiles, reuses seeded departments and creates only missing specialties and priced services', { timeout: 30000 }, async () => {
    mount();
    await open();
    expect(button('quickSetup.preview · 0')).toBeDisabled();
    fireEvent.click(quick().getByRole('checkbox', { name: 'quickSetup.all' }));
    change(field('laboratory', 'price'), '18000');
    change(quick().getByRole('textbox', { name: /quickSetup.price/ }), '50000,25');
    fireEvent.click(button('quickSetup.fill'));
    expect(field('laboratory', 'price')).toHaveValue('18000');
    fireEvent.click(button('quickSetup.preview · 11'));
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(quick().getByText(/L01/)).toBeVisible();
    fireEvent.click(button('quickSetup.create · 11'));
    await screen.findByText(/clinicWizard.applied/);
    const departments = api.post.mock.calls.filter(([path]) => path === '/admin/departments').map(([, body]) => body);
    expect(departments.map(row => row.key)).toEqual(directions.filter(key => !defaults.includes(key)));
    expect(specialties).toEqual(directions.slice(0, 8));
    expect(api.post).toHaveBeenCalledWith('/admin/doctors-catalog', expect.objectContaining({
      code: 'neurology', completion_policy: 'saved',
    }));
    expect(api.post).toHaveBeenCalledWith('/services', expect.objectContaining({
      department_key: 'laboratory', queue_tag: 'laboratory', service_code: 'L01',
      requires_doctor: false, is_consultation: false, price: '18000', currency: 'UZS',
    }));
    expect(api.post).toHaveBeenCalledWith('/services', expect.objectContaining({
      department_key: 'cardiology', queue_tag: 'cardiology', requires_doctor: true, service_code: 'K01',
    }));
    departments.forEach(({ key, integration }) => expect(integration).toMatchObject({
      service_kind: directions.slice(0, 6).includes(key) ? 'doctor' : 'resource',
      queue_tag: key, service_price: '50000.25', service_currency: 'UZS',
    }));
    expect(catalog.map(s => s.service_code)).toEqual([
      'K01', 'N01', 'E01', 'PED01', 'ENT01', 'G01', 'X01', 'U01', 'L01', 'PHY01', 'P01',
    ]);
    expect(api.put).not.toHaveBeenCalled();
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(11);
    expect(button('admin2.sdx_next')).toBeEnabled();
  });

  it('protects inactive services, validates prices and codes and rechecks changes before writing', async () => {
    catalog = [service('laboratory', 'L01', false), service('other', 'N01')];
    mount();
    await open();
    expect(quick().queryByRole('checkbox', { name: 'clinicWizard.laboratory' })).toBeNull();
    select('neurology');
    fireEvent.click(button('quickSetup.preview · 1'));
    expect(screen.getByText('quickSetup.duplicate')).toBeVisible();
    change(field('neurology', 'code'), 'N02');
    change(field('neurology', 'price'), '-1');
    expect(screen.getByText('admin2.dept_first_price')).toBeVisible();
    change(field('neurology', 'price'), '0');
    fireEvent.click(button('quickSetup.preview · 1'));
    specialties.push('neurology');
    fireEvent.click(button('quickSetup.create · 1'));
    await screen.findByText('clinicWizard.conflict');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('reports a partial write and resumes only the unfinished steps after a catalog refresh', async () => {
    mount();
    await open();
    select('cardiology');
    select('neurology');
    change(field('cardiology', 'price'), '700');
    change(field('neurology', 'price'), '800');
    fireEvent.click(button('quickSetup.preview · 2'));
    const post = api.post.getMockImplementation()!;
    api.post.mockImplementationOnce(post).mockImplementationOnce(post).mockRejectedValueOnce({ response: { status: 409 } });
    fireEvent.click(button('quickSetup.create · 2'));
    await screen.findByText(/quickSetup.partial/);
    await waitFor(() => expect(button('quickSetup.start')).toBeEnabled());
    expect(screen.getByRole('checkbox', { name: /SYNTHETIC-cardiology/ })).toHaveAttribute('aria-checked', 'true');
    await open();
    expect(quick().queryByRole('checkbox', { name: 'clinicWizard.cardiology' })).toBeNull();
    expect(field('neurology', 'price')).toHaveValue('800');
    fireEvent.click(button('quickSetup.preview · 1'));
    fireEvent.click(button('quickSetup.create · 1'));
    await screen.findByText(/clinicWizard.applied/);
    expect(catalog).toHaveLength(2);
    expect(specialties).toEqual(['cardiology', 'neurology']);
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
  });
});

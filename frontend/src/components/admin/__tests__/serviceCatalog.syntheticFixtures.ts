import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, vi } from 'vitest';

// RQ-06.a — SYNTHETIC/DEV-DEMO fixtures only: service/category/doctor values are
// synthetic domain identifiers ("Синтетический …"), no PHI/PII values anywhere.
export const syntheticService = {
  id: 5,
  name: 'Синтетическая консультация',
  code: 'K01',
  service_code: 'K01',
  category_id: 3,
  price: 50000,
  price_revision: 1,
  currency: 'UZS',
  duration_minutes: 45,
  doctor_id: 7,
  active: true,
  department_key: 'cardiology',
  queue_tag: ''
};

export const syntheticCategories = [
  { id: 3, name_ru: 'Синтетическая категория', specialty: 'cardiology' }
];

export const syntheticDoctors = [
  { id: 7, specialty: 'cardiology', user: { id: 70, full_name: 'Синтетический врач' } }
];

export function createCatalogApiMock() {
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/services') {
        return Promise.resolve({ data: [syntheticService] });
      }

      if (url === '/services/categories') {
        return Promise.resolve({ data: syntheticCategories });
      }

      if (url === '/services/admin/doctors') {
        return Promise.resolve({ data: syntheticDoctors });
      }

      if (url === '/departments' || url === '/admin/departments') {
        return Promise.resolve({ data: { data: [] } });
      }

      if (url.startsWith('/queues/profiles')) {
        return Promise.resolve({ data: { profiles: [] } });
      }

      return Promise.resolve({ data: [] });
    }),
    post: vi.fn(() => Promise.resolve({ data: { id: 9 } })),
    put: vi.fn((_url: string, data: Record<string, unknown> = {}) => {
      const { expected_price_revision, ...fields } = data;
      return Promise.resolve({ data: { ...syntheticService, ...fields,
        price_revision: typeof expected_price_revision === 'number' ? expected_price_revision + 1 : 1 } });
    }),
    delete: vi.fn()
  };

  return {
    default: apiMock,
    api: apiMock,
    apiClient: apiMock
  };
}

export function catalogAction(name: string | RegExp) {
  const button = screen.getByLabelText(name, { selector: 'button' });
  expect(button).toHaveRole('button');
  expect(button).toBeVisible();
  expect(button).toHaveAccessibleName(name);
  return button;
}

export function serviceForm(title: string) {
  const modal = screen.getByText(title).closest('.admin-modal-overlay');
  expect(modal).not.toBeNull();
  return within(modal as HTMLElement);
}

// Both specs exercise exactly the same synthetic API responses independently.
// Verify the ordinary setup's cleanup boundary and discard queued once mocks
// even if a previous case aborts. Do not reset shared browser mock implementations.
export function registerCatalogFixtureIsolation(api: typeof import('../../../api/client').api) {
  beforeEach(() => {
    expect(document.body.childElementCount).toBe(0);
    expect(vi.isFakeTimers()).toBe(false);
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });
  afterEach(() => {
    cleanup();
    expect(document.body.childElementCount).toBe(0);
    vi.clearAllMocks();
    vi.mocked(api.get).mockReset();
    vi.mocked(api.put).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.delete).mockReset();
  });
}

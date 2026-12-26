import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import AdminPatients from '../AdminPatients';

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(),
}));
vi.mock('../../../api/client', () => ({ api: apiMocks }));
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'ru' }),
}));
vi.mock('../PatientModal', () => ({ default: () => null }));
vi.mock('../PatientActivationTokenDialog', () => ({ default: () => null }));

const birthDate = (age: number) => `${new Date().getFullYear() - age}-01-01`;
const fixtures = [
  { id: 101, first_name: 'Case', last_name: 'SYNTHETIC_A', sex: 'M', birth_date: birthDate(27), blood_type: 'A+' },
  { id: 102, first_name: 'Case', last_name: 'SYNTHETIC_B', sex: 'F', birth_date: birthDate(43), blood_type: 'O-' },
  { id: 103, first_name: 'Case', last_name: 'SYNTHETIC_C', sex: 'M', birth_date: birthDate(59), blood_type: 'B+' },
];
const allNames = fixtures.map((patient) => `${patient.last_name} Case`);

const selected = [
  { filter: 'gender', option: 'admin2.ap_gender_male', names: [allNames[0], allNames[2]] },
  { filter: 'age', option: 'admin2.ap_age_19_35', names: [allNames[0]] },
  { filter: 'blood_type', option: 'O-', names: [allNames[1]] },
];

describe('AdminPatients read-only filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.get.mockResolvedValue({ data: fixtures });
  });

  it.each(selected)('applies $filter and restores the full list on reset', async ({ filter, option, names }) => {
    render(<ThemeProvider><AdminPatients /></ThemeProvider>);
    const table = await screen.findByRole('table', { name: 'admin2.ap_table_aria' });
    for (const name of allNames) expect(within(table).getByText(name)).toBeInTheDocument();
    if (filter === 'blood_type') fireEvent.click(screen.getByText('admin2.ap_advanced_filters'));
    const select = screen.getByRole('button', { name: `admin2.ap_filter_${filter}_aria` });
    fireEvent.click(select);
    fireEvent.click(screen.getByRole('option', { name: option }));
    const filteredTable = screen.getByRole('table', { name: 'admin2.ap_table_aria' });
    for (const name of allNames) {
      const row = within(filteredTable).queryByText(name);
      if (names.includes(name)) expect(row).toBeInTheDocument();
      else expect(row).not.toBeInTheDocument();
    }
    expect(select).toHaveTextContent(option);
    fireEvent.click(screen.getByRole('button', { name: 'admin2.ap_reset_filters_aria' }));
    const resetTable = screen.getByRole('table', { name: 'admin2.ap_table_aria' });
    for (const name of allNames) expect(within(resetTable).getByText(name)).toBeInTheDocument();
    expect(apiMocks.get.mock.calls).toEqual([['/patients/?limit=1000']]);
    expect(apiMocks.post).not.toHaveBeenCalled();
    expect(apiMocks.put).not.toHaveBeenCalled();
    expect(apiMocks.delete).not.toHaveBeenCalled();
  });
});

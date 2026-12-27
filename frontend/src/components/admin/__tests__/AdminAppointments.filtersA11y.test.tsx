import React, { useState } from 'react';
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/renderWithProviders';
import i18n from '@/i18n';
import AdminAppointments from '../AdminAppointments';

const selected = vi.hoisted(() => ({ status: vi.fn(), doctor: vi.fn() }));

vi.mock('../../../hooks/useDoctors', () => ({
  default: () => ({ allDoctors: [{ id: 41, name: 'Synthetic Doctor' }] }),
}));
vi.mock('../../../hooks/usePatients', () => ({ default: () => ({ patients: [] }) }));
vi.mock('../AppointmentModal', () => ({ default: () => null }));
vi.mock('../../../hooks/useAppointments', () => ({
  default: function useMockAppointments() {
    const [filterStatus, setStatus] = useState('');
    const [filterDoctor, setDoctor] = useState('');
    return {
      appointments: [], loading: false, error: null,
      searchTerm: '', setSearchTerm: vi.fn(), filterDate: '', setFilterDate: vi.fn(),
      filterStatus, setFilterStatus: (value: string) => { selected.status(value); setStatus(value); },
      filterDoctor, setFilterDoctor: (value: string) => { selected.doctor(value); setDoctor(value); },
      createAppointment: vi.fn(), updateAppointment: vi.fn(), deleteAppointment: vi.fn(), refresh: vi.fn(),
      getStatusStats: () => ({}), getTodayAppointments: () => [], getTomorrowAppointments: () => [],
    };
  },
}));

function buttonWithText(text: string) {
  return screen.getByText(text, { selector: '.mac-select-trigger span' }).closest('button')!;
}

let originalLanguage: string;
beforeEach(() => {
  originalLanguage = i18n.language;
  vi.clearAllMocks();
});
afterEach(async () => { await i18n.changeLanguage(originalLanguage); });

describe('appointment filter accessibility and value contract', () => {
  it.each(['ru', 'en', 'uz-Latn', 'uz-Cyrl', 'kk'])('announces both initial selected labels and filter purposes (%s)', async (language) => {
    await i18n.changeLanguage(language);
    renderWithProviders(<AdminAppointments />);
    const allStatuses = i18n.t('admin2.appt_filter_all_statuses');
    const allDoctors = i18n.t('admin2.appt_filter_all_doctors');
    expect(buttonWithText(allStatuses)).toHaveAccessibleName(`${allStatuses} — ${i18n.t('admin2.appt_filter_status_aria')}`);
    expect(buttonWithText(allDoctors)).toHaveAccessibleName(`${allDoctors} — ${i18n.t('admin2.appt_filter_doctor_aria')}`);
  });

  it('selects a status and doctor, preserving their exact values and visible names; resets both', async () => {
    await i18n.changeLanguage('ru');
    renderWithProviders(<AdminAppointments />);
    fireEvent.click(buttonWithText('Все статусы'));
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'Подтверждена' }));
    expect(selected.status).toHaveBeenLastCalledWith('confirmed');
    expect(buttonWithText('Подтверждена')).toHaveAccessibleName('Подтверждена — Фильтр по статусу записи');
    fireEvent.click(buttonWithText('Все врачи'));
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'Synthetic Doctor' }));
    expect(selected.doctor).toHaveBeenLastCalledWith('41');
    expect(buttonWithText('Synthetic Doctor')).toHaveAccessibleName('Synthetic Doctor — Фильтр по врачу');
    fireEvent.click(screen.getByRole('button', { name: i18n.t('admin2.appt_reset_filters_aria') }));
    expect(selected.status).toHaveBeenLastCalledWith('');
    expect(selected.doctor).toHaveBeenLastCalledWith('');
    expect(buttonWithText('Все статусы')).toHaveAccessibleName('Все статусы — Фильтр по статусу записи');
    expect(buttonWithText('Все врачи')).toHaveAccessibleName('Все врачи — Фильтр по врачу');
  });
});

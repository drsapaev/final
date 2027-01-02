/**
 * PR-UI-15-2 unit contract: doctorViewmodel pure filters + view smoke
 * renders (verbatim extraction from DoctorPanel — registrar/cashier
 * decomposition precedent).
 */
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../test/renderWithProviders';
import { filterAppointments, filterPatients } from '../doctorViewmodel';
import type { AppointmentDto, PatientRecord } from '../doctorStatus';
import DoctorEmptyState from '../views/DoctorEmptyState';
import DoctorDashboardTab from '../views/DoctorDashboardTab';
import DoctorTabsNav from '../views/DoctorTabsNav';
import DoctorPatientInfo from '../views/DoctorPatientInfo';
import DoctorPatientsTab from '../views/DoctorPatientsTab';

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key;

describe('doctorViewmodel (PR-UI-15-2)', () => {
  const patients: PatientRecord[] = [
    { id: 1, name: 'SYNTHETIC-Patient-One', phone: 'SYNTHETIC-PHONE-1', status: 'active' },
    { id: 2, name: 'SYNTHETIC-Patient-Two', phone: 'SYNTHETIC-PHONE-2', status: 'critical' },
  ];

  it('offers one named view action per patient with no duplicate edit or inactive delete', () => {
    const open = vi.fn();
    const styles = { getColor: () => 'inherit' } as unknown as Parameters<typeof DoctorPatientsTab>[0]['styles'];
    renderWithProviders(<DoctorPatientsTab filteredPatients={patients} loading={false} loadError={null}
      searchQuery="" filterStatus="all" onSearchQueryChange={vi.fn()} onFilterStatusChange={vi.fn()}
      onPatientClick={open} onRetry={vi.fn()} styles={styles} t={t} />);
    expect(screen.getAllByRole('button', { name: /SYNTHETIC-Patient/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'doctor.view_patient — SYNTHETIC-Patient-Two (2)' }));
    expect(open).toHaveBeenCalledExactlyOnceWith(patients[1]);
  });

  it('filterPatients matches by name (case-insensitive) or phone', () => {
    expect(filterPatients(patients, 'synthetic-patient-one', 'all')).toHaveLength(1);
    expect(filterPatients(patients, 'SYNTHETIC-PATIENT-ONE', 'all')).toHaveLength(1);
    expect(filterPatients(patients, 'SYNTHETIC-PHONE-2', 'all')).toHaveLength(1);
    expect(filterPatients(patients, 'no-match', 'all')).toHaveLength(0);
  });

  it('filterPatients applies the status filter and passes all through', () => {
    expect(filterPatients(patients, '', 'all')).toHaveLength(2);
    expect(filterPatients(patients, '', 'critical')).toHaveLength(1);
    expect(filterPatients(patients, '', 'recovery')).toHaveLength(0);
  });

  it('filterPatients combines search AND status', () => {
    expect(filterPatients(patients, 'two', 'critical')).toHaveLength(1);
    expect(filterPatients(patients, 'two', 'active')).toHaveLength(0);
  });

  it('filterAppointments matches by patient name + status', () => {
    const appointments: AppointmentDto[] = [
      { id: 1, patientName: 'SYNTHETIC-Patient-One', status: 'scheduled' },
      { id: 2, patientName: 'SYNTHETIC-Patient-Two', status: 'completed' },
    ];
    expect(filterAppointments(appointments, 'two', 'all')).toHaveLength(1);
    expect(filterAppointments(appointments, '', 'completed')).toHaveLength(1);
    expect(filterAppointments(appointments, '', 'cancelled')).toHaveLength(0);
    expect(filterAppointments(appointments, 'one', 'completed')).toHaveLength(0);
  });
});

describe('doctor views (PR-UI-15-2)', () => {
  it('DoctorEmptyState renders icon, title, description and action', () => {
    renderWithProviders(
      <DoctorEmptyState
        icon={() => <span data-testid="icon" />}
        title="Нет пациентов"
        description="Попробуйте изменить фильтры"
        action={<button>Повторить</button>}
      />,
    );
    expect(screen.getByText('Нет пациентов')).toBeInTheDocument();
    expect(screen.getByText('Попробуйте изменить фильтры')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });

  const dashboard = {
    patientsCount: 4, appointmentStats: { scheduled: 3, inProgress: 2, completed: 1 },
    loading: false, loadError: null, onRetry: vi.fn(),
  };

  it('keeps all four worklist figures next to the diagnostic controls', () => {
    renderWithProviders(<DoctorDashboardTab {...dashboard} />);
    expect(screen.getAllByRole('definition').map(el => el.textContent)).toEqual(['4', '3', '2', '1']);
    expect(screen.getByRole('button', { name: /Результаты исследований/i })).toBeVisible();
  });

  it('does not imply zero patients when data is unavailable', () => {
    const retry = vi.fn();
    renderWithProviders(<DoctorDashboardTab {...dashboard} loadError="SYNTHETIC-Error" onRetry={retry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('SYNTHETIC-Error');
    expect(screen.queryByRole('definition')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('hides previous worklist figures while loading', () => {
    renderWithProviders(<DoctorDashboardTab {...dashboard} loading />);
    expect(screen.getByRole('status')).toBeVisible();
    expect(screen.queryByRole('definition')).toBeNull();
  });

  it('offers one labelled navigation with live queue count and AI warning', () => {
    const navigate = vi.fn();
    renderWithProviders(
      <DoctorTabsNav activeTab="queue" setDoctorTab={navigate} queueStatsWaiting={3} t={t} />,
    );
    expect(screen.getByRole('navigation')).toHaveAccessibleName('nav.doctor');
    expect(screen.getAllByRole('button')).toHaveLength(5);
    const queue = screen.getByRole('button', { current: 'page' });
    expect(queue).toHaveTextContent('doctor.tab_queue');
    expect(queue).toHaveTextContent('3');
    expect(queue).toHaveAccessibleName('doctor.tab_queue 3');
    expect(queue).toHaveAccessibleDescription(/misc.wta_in_queue.*3/);
    expect(screen.getByText('nav.ai_disclaimer_badge')).toBeVisible();
    const ai = screen.getByRole('button', { name: 'doctor.tab_ai nav.ai_disclaimer_badge' });
    expect(ai).toHaveAccessibleDescription('nav.ai_disclaimer_aria');
    expect(screen.queryByText('doctor.tab_reports')).toBeNull();
    fireEvent.click(screen.getByText('doctor.tab_patients'));
    expect(navigate).toHaveBeenCalledExactlyOnceWith('patients');
  });

  it('identifies the current section for a saved reports link without a false waiting badge', () => {
    renderWithProviders(
      <DoctorTabsNav activeTab="reports" setDoctorTab={vi.fn()} queueStatsWaiting={0} t={t} />,
    );
    expect(screen.getByRole('button', { current: 'page' })).toHaveTextContent('doctor.tab_reports');
    expect(screen.queryByText('0')).toBeNull();
  });

  it('DoctorPatientInfo renders patient info and closes via the close button', () => {
    const onClose = vi.fn();
    renderWithProviders(
      <DoctorPatientInfo
        patient={{ id: 7, name: 'SYNTHETIC-Patient-Seven', phone: 'SYNTHETIC-PHONE-7', age: 30, status: 'active' }}
        onClose={onClose}
        t={t}
      />,
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-Patient-Seven')).toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-PHONE-7')).toBeNull();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText('SYNTHETIC-PHONE-7')).toBeInTheDocument();
    screen.getByRole('button', { name: 'doctor.aria_close_patient_info' }).click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

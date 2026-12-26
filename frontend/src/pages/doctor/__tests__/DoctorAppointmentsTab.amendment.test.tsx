import { fireEvent, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../../test/renderWithProviders';
import type { DoctorStyles } from '../useDoctorStyles';
import DoctorAppointmentsTab from '../views/DoctorAppointmentsTab';

vi.mock('../../../components/emr-v2/EMRVisitReview', () => ({
  EMRVisitReview: ({ visitId, patientId, onBack }: { visitId: number; patientId: number; onBack: () => void }) =>
    <button onClick={onBack}>{visitId}/{patientId}</button>,
}));

it('opens only a linked visit and never treats a booking or patient ID as the visit', () => {
  const visit = { source: 'visit', id: 31, patientId: 42, status: 'completed' };
  renderWithProviders(<DoctorAppointmentsTab
    filteredAppointments={[visit, { ...visit, id: 32, status: 'in_progress' },
      { ...visit, id: 33, source: 'appointment' }, { ...visit, id: 34, patientId: null },
      { ...visit, id: 35, status: 'cancelled' }]}
    loading={false} loadError={null} searchQuery="" filterStatus="all" styles={{} as DoctorStyles}
    onRetry={vi.fn()} onSearchQueryChange={vi.fn()} onFilterStatusChange={vi.fn()}
    onScheduleNext={vi.fn()} t={key => key} />);
  expect(screen.getAllByRole('button', { name: /doctor.review_emr/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'doctor.review_emr №31' }));
  fireEvent.click(screen.getByRole('button', { name: '31/42' }));
  fireEvent.click(screen.getByRole('button', { name: 'doctor.review_emr №32' }));
  expect(screen.getByRole('button', { name: '32/42' })).toBeVisible();
});

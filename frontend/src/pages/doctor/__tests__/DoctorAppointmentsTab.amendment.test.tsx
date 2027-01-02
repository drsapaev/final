import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../../test/renderWithProviders';
import type { DoctorStyles } from '../useDoctorStyles';
import DoctorAppointmentsTab from '../views/DoctorAppointmentsTab';

const guard = vi.hoisted(() => vi.fn((leave: () => void) => leave()));
vi.mock('../../../components/laboratory/LabDirtyGuardContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../components/laboratory/LabDirtyGuardContext')>(),
  useLabDirtyGuard: () => ({ guardTransition: guard, hasPendingOperations: false }),
}));
vi.mock('../../../components/emr-v2/EMRContainerV2', () => ({
  EMRContainerV2: ({ visitId, patientId, readOnlyActions }: { visitId: number; patientId: number; readOnlyActions: string }) =>
    <textarea aria-label="SYNTHETIC" data-actions={readOnlyActions} defaultValue={`${visitId}/${patientId}`} />,
}));

it('opens only a linked visit and never treats a booking or patient ID as the visit', async () => {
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
  expect(await screen.findByLabelText('SYNTHETIC')).toHaveValue('31/42');
  expect(screen.getByLabelText('SYNTHETIC')).toHaveAttribute('data-actions', 'completed');
  fireEvent.click(screen.getByRole('button'));
  fireEvent.click(screen.getByRole('button', { name: 'doctor.review_emr №32' }));
  expect(await screen.findByLabelText('SYNTHETIC')).toHaveValue('32/42');
  expect(screen.getByLabelText('SYNTHETIC')).toHaveAttribute('data-actions', 'review');
});

it('retains the selected chart on day rollover and waits for the visit guard before going back', async () => {
  const visit = { source: 'visit', id: 31, patientId: 42, status: 'completed' };
  const view = (rows: typeof visit[], error: string | null) => (
    <DoctorAppointmentsTab filteredAppointments={rows} loadError={error} loading={false}
      searchQuery="" filterStatus="all" styles={{} as DoctorStyles} onRetry={vi.fn()}
      onSearchQueryChange={vi.fn()} onFilterStatusChange={vi.fn()} onScheduleNext={vi.fn()} t={key => key} />
  );
  const { rerender } = renderWithProviders(view([visit], null));
  fireEvent.click(screen.getByRole('button', { name: 'doctor.review_emr №31' }));
  const editor = await screen.findByLabelText('SYNTHETIC');
  fireEvent.change(editor, { target: { value: 'SYNTHETIC edit' } });
  rerender(view([], 'SYNTHETIC failed refresh'));
  rerender(view([{ ...visit, id: 95 }], null));
  expect(screen.getByLabelText('SYNTHETIC')).toHaveValue('SYNTHETIC edit');
  guard.mockImplementationOnce(() => {});
  fireEvent.click(screen.getByRole('button'));
  expect(guard).toHaveBeenLastCalledWith(expect.any(Function), { sourceIds: ['emr-visit-31'], intentPolicy: 'leave' });
  expect(editor).toBeVisible();
  act(() => guard.mock.calls.at(-1)?.[0]());
  await waitFor(() => expect(screen.getByRole('button', { name: 'doctor.review_emr №95' })).toBeVisible());
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DiagnosticRoom from '../DiagnosticRoom';
import { MemoryRouter } from 'react-router-dom';
import { LabDirtyGuardProvider } from '../../laboratory/LabDirtyGuardContext';
import { useDoctorTabState } from '../../../pages/doctor/useDoctorTabState';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../../api/client', () => ({ api: { get, post }, getAuthSessionGeneration: () => 1 }));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../ui/macos', () => ({ Button: 'button', Textarea: 'textarea', Modal: 'section' }));
vi.mock('../../ui/macos/Modal', () => ({
  ModalContent: 'div', ModalFooter: 'div', ModalHeader: 'header', ModalTitle: 'h2',
}));

beforeEach(() => {
  get.mockReset().mockResolvedValue({ data: [] });
  post.mockReset().mockResolvedValue({ data: {} });
});
it('binds the reviewed version to the selected study, including days without a queue', async () => {
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'Room A' }] })
    .mockRejectedValueOnce(new Error('closed'))
    .mockResolvedValueOnce({ data: [{ execution_id: 57, patient_id: 1, patient_name: 'Synthetic',
      visit_id: 22, service_name: 'Study', version: 2, conclusion: 'prior' }] });
  render(<DiagnosticRoom />);
  fireEvent.click(await screen.findByText('Room A'));
  fireEvent.click(await screen.findByText(/imaging.amend/));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'corrected' } });
  fireEvent.click(screen.getByText('imaging.review'));
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('imaging.sign'));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/diagnostics/rooms/9/studies/57/sign',
    { expected_version: 2, conclusion: 'corrected' }));
});
it('uses the room claim and does not offer a colleague’s active ticket', async () => {
  get.mockResolvedValueOnce({ data: [{ id: 7, name: 'Scan' }] })
    .mockResolvedValueOnce({ data: { queue_resource_id: 7, waiting: [], active: [
      { id: 3, patient_name: 'Other', is_my_claim: false, status: 'called' },
      { id: 8, patient_name: 'Mine', is_my_claim: true, status: 'called' },
    ] } }).mockResolvedValueOnce({ data: [] });
  render(<DiagnosticRoom />);
  fireEvent.click(await screen.findByText('Scan'));
  fireEvent.click(await screen.findByText('imaging.start'));
  expect(screen.queryByText(/Other/)).toBeNull();
  await waitFor(() => expect(post).toHaveBeenCalledWith('/diagnostics/rooms/7/start/8', undefined));
});

it('offers a shift handover only for a ticket released by the server', async () => {
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'SYNTHETIC-room' }] })
    .mockResolvedValueOnce({ data: { queue_resource_id: 9, waiting: [], active: [
      { id: 31, number: 1, patient_name: 'SYNTHETIC-active', status: 'called',
        is_my_claim: false, actionable_by_current_user: false },
      { id: 32, number: 2, patient_name: 'SYNTHETIC-relief', status: 'in_progress',
        is_my_claim: false, actionable_by_current_user: true,
        services: [{ visit_service_id: 71, name: 'SYNTHETIC-scan', in_progress_execution_id: 81 }] },
    ] } }).mockResolvedValueOnce({ data: [] });
  render(<DiagnosticRoom />);
  fireEvent.click(await screen.findByText('SYNTHETIC-room'));
  const complete = await screen.findByText(/imaging.complete/);
  expect(screen.queryByText(/SYNTHETIC-active/)).toBeNull();
  expect(screen.getByText(/SYNTHETIC-relief/)).toBeTruthy();
  fireEvent.click(complete);
  await waitFor(() => expect(post).toHaveBeenCalledWith('/diagnostics/executions/81/complete', undefined));
  expect(post).toHaveBeenCalledTimes(1);
});

it('reports opening and closing a room so visit counts remain separate from studies', async () => {
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'Room A' }] })
    .mockResolvedValueOnce({ data: { queue_resource_id: 9, waiting: [], active: [] } })
    .mockResolvedValueOnce({ data: [] });
  const onRoomOpenChange = vi.fn();
  render(<DiagnosticRoom onRoomOpenChange={onRoomOpenChange} />);
  const room = await screen.findByText('Room A');
  expect(onRoomOpenChange).toHaveBeenLastCalledWith(false);
  fireEvent.click(room);
  expect(onRoomOpenChange).toHaveBeenLastCalledWith(true);
  fireEvent.click(room);
  expect(onRoomOpenChange).toHaveBeenLastCalledWith(false);
});

it('keeps a changed conclusion until the doctor explicitly leaves the study, room or dashboard', async () => {
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'First' }, { id: 10, name: 'Other' }] })
    .mockResolvedValueOnce({ data: { queue_resource_id: 9, waiting: [], active: [] } })
    .mockResolvedValueOnce({ data: [{ execution_id: 57, patient_id: 1, patient_name: 'SYNTHETIC',
      visit_id: 22, service_name: 'Study', version: 2, conclusion: 'prior' }] });
  function Dashboard() {
    const { activeTab, setDoctorTab } = useDoctorTabState();
    return activeTab === 'queue' ? <p>Queue open</p> : <>
      <button onClick={() => setDoctorTab('queue')}>Queue</button><DiagnosticRoom />
    </>;
  }
  render(<MemoryRouter initialEntries={['/doctor']}><LabDirtyGuardProvider>
    <Dashboard />
  </LabDirtyGuardProvider></MemoryRouter>);
  fireEvent.click(await screen.findByText('First'));
  fireEvent.click(await screen.findByText(/imaging.amend/));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'SYNTHETIC revision' } });
  for (const button of ['imaging.back', 'First', 'Other', 'Queue']) {
    fireEvent.click(screen.getByText(button));
    expect(await screen.findByText('confirm.unsaved_title')).toBeInTheDocument();
    expect(screen.queryByText('confirm.unsaved_save_and_continue')).toBeNull();
    fireEvent.click(screen.getByText('confirm.unsaved_stay'));
    expect(screen.getByRole('textbox')).toHaveValue('SYNTHETIC revision');
  }
  fireEvent.click(screen.getByText('Queue'));
  fireEvent.click(await screen.findByText('confirm.unsaved_discard_and_continue'));
  expect(await screen.findByText('Queue open')).toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
});

it('requires a reason to stop the exact attempt, then offers to free its ticket', async () => {
  const entry = { id: 31, number: 1, patient_name: 'SYNTHETIC-active', status: 'in_progress',
    is_my_claim: true, services: [{ visit_service_id: 71, name: 'Study', in_progress_execution_id: 81 }] };
  const station = { queue_resource_id: 9, waiting: [], active: [entry] };
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'Room' }] })
    .mockResolvedValueOnce({ data: station }).mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ data: { ...station, active: [{ ...entry, services: [] }] } })
    .mockResolvedValueOnce({ data: [] });
  render(<DiagnosticRoom />);
  fireEvent.click(await screen.findByText('Room'));
  fireEvent.click(await screen.findByText(/imaging.interrupt · Study/));
  expect(screen.getByText('imaging.interrupt')).toBeDisabled();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'SYNTHETIC stop' } });
  fireEvent.click(screen.getByText('imaging.interrupt'));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/diagnostics/executions/81/incomplete', { reason: 'SYNTHETIC stop' }));
  fireEvent.click(await screen.findByText('imaging.endIncomplete'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'SYNTHETIC end' } });
  fireEvent.click(screen.getByText('imaging.endIncomplete'));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/diagnostics/rooms/9/entries/31/incomplete', { reason: 'SYNTHETIC end' }));
});

it.each([404, 409])('reloads shared queue after a colleague took the last ticket (%s)', async status => {
  const empty = { queue_resource_id: 9, waiting: [], active: [] };
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'SYNTHETIC-room' }] })
    .mockResolvedValueOnce({ data: { ...empty, waiting: [{ id: 42, status: 'waiting' }] } })
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ data: { ...empty, active: [
      { id: 42, status: 'called', patient_name: 'SYNTHETIC-claimed', is_my_claim: false, actionable_by_current_user: false },
    ] } }).mockResolvedValueOnce({ data: [] });
  post.mockRejectedValueOnce({ response: { status } });
  render(<DiagnosticRoom />);
  fireEvent.click(await screen.findByText('SYNTHETIC-room'));
  fireEvent.click(await screen.findByText('imaging.call (1)'));
  expect(await screen.findByText('nurse.notice_state_changed')).toBeVisible();
  expect(screen.getByText('imaging.call (0)')).toBeDisabled();
  expect(screen.queryByText('imaging.start')).toBeNull();
  expect(screen.queryByText(/SYNTHETIC-claimed/)).toBeNull();
  expect(post).toHaveBeenCalledExactlyOnceWith('/diagnostics/rooms/9/call', undefined);
  expect(get).toHaveBeenCalledTimes(5);
});

it('keeps an unsaved conclusion when another doctor signs the same version', async () => {
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'SYNTHETIC-room' }] })
    .mockResolvedValueOnce({ data: { queue_resource_id: 9, waiting: [], active: [] } })
    .mockResolvedValueOnce({ data: [{ execution_id: 57, patient_id: 1, patient_name: 'SYNTHETIC',
      visit_id: 22, service_name: 'Study', version: 2, conclusion: 'prior' }] });
  post.mockRejectedValueOnce({ response: { status: 409 } });
  render(<DiagnosticRoom />);
  fireEvent.click(await screen.findByText('SYNTHETIC-room'));
  fireEvent.click(await screen.findByText(/imaging.amend/));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'SYNTHETIC unsaved draft' } });
  fireEvent.click(screen.getByText('imaging.review'));
  fireEvent.click(screen.getByText('imaging.sign'));
  expect(await screen.findByText('imaging.error')).toBeVisible();
  expect(screen.getByRole('textbox')).toHaveValue('SYNTHETIC unsaved draft');
  expect(screen.queryByText('nurse.notice_state_changed')).toBeNull();
  expect(get).toHaveBeenCalledTimes(3);
  expect(post).toHaveBeenCalledTimes(1);
});

it('retries the same cursor without repeating the queue or hiding an unsigned study', async () => {
  const report = { execution_id: 15, patient_id: 1, patient_name: 'SYNTHETIC unsigned', visit_id: 7,
    service_name: 'SYNTHETIC', version: 0, conclusion: null };
  get.mockResolvedValueOnce({ data: [{ id: 9, name: 'SYNTHETIC Room' }] })
    .mockResolvedValueOnce({ data: { queue_resource_id: 9, waiting: [], active: [] } })
    .mockResolvedValueOnce({ data: [{ ...report, next_cursor: '0|15' }] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: [{ ...report, execution_id: 5, patient_name: 'SYNTHETIC prior',
      version: 1, conclusion: 'SYNTHETIC' }] });
  render(<DiagnosticRoom />);
  fireEvent.click(await screen.findByText('SYNTHETIC Room'));
  const more = await screen.findByText('doctor.diagnostic_more');
  fireEvent.click(more);
  expect(await screen.findByText('imaging.error')).toBeVisible();
  expect(screen.getByText(/SYNTHETIC unsigned/)).toBeVisible();
  fireEvent.click(more);
  expect(await screen.findByText(/SYNTHETIC prior/)).toBeVisible();
  expect(get).toHaveBeenLastCalledWith('/diagnostics/rooms/9/studies', expect.objectContaining({ params: { cursor: '0|15' } }));
  expect(get.mock.calls.filter(([path]) => path.endsWith('/queue'))).toHaveLength(1);
  expect(more).not.toBeInTheDocument();
});

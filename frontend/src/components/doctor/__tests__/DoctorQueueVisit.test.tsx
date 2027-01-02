import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../../test/renderWithProviders';
import DoctorQueuePanel from '../DoctorQueuePanel';
import { queuePatient, queueVisit, startedVisit } from '../queueVisitIdentity';

const { get, post, leave, session } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), leave: vi.fn((action: () => void) => action()), session: vi.fn(() => 3),
}));
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  api: { get, post }, getAuthSessionGeneration: session,
}));
vi.mock('../../laboratory/LabDirtyGuardContext', async original => ({
  ...await original<typeof import('../../laboratory/LabDirtyGuardContext')>(),
  useLabDirtyGuard: () => ({ guardTransition: leave, hasPendingOperations: false }),
}));
vi.mock('../../emr-v2/EMRContainerV2', () => ({
  EMRContainerV2: (props: {
    visitId: number; patientId: number; isReadOnly: boolean; specialty: string; requireVisitStatus: boolean;
    readOnlyActions?: string; onPersisted: () => void; onComplete?: () => void;
  }) => (
    <div>
      <output>{[props.specialty, props.patientId, props.visitId, props.requireVisitStatus,
        props.isReadOnly ? props.readOnlyActions : 'active'].join('/')}</output>
      <button onClick={props.onPersisted}>SYNTHETIC persist</button>
      {props.onComplete && <button onClick={props.onComplete}>SYNTHETIC complete</button>}
    </div>
  ),
}));

const active = {
  id: 58, number: 4, patient_id: 54, visit_id: 59, patient_name: 'SYNTHETIC-Neuro', patient: { id: 54 },
  status: 'in_progress', can_complete: false, available_actions: ['complete'],
  completion_policy: 'signed', emr_requirement_met: false,
};
const ack = { entry_id: 58, patient_id: 54, visit_id: 59, success: true, status: 'in_progress' };
let entry: Record<string, unknown>;
const show = (extra = {}) => renderWithProviders(<DoctorQueuePanel specialty="neurology" {...extra} />);
const open = async () => fireEvent.click(await screen.findByText('Открыть ЭМК'));

beforeEach(() => {
  entry = { ...active };
  session.mockReturnValue(3);
  get.mockReset().mockImplementation(async (url: string) => url.endsWith('my-info')
    ? { data: { specialty: 'neurology' } }
    : { data: { queue_exists: true, doctor: { specialty: 'neurology' }, entries: [entry], stats: {} } });
  post.mockReset();
  leave.mockClear();
});

it('uses the patient identity for the card and never opens a card by pressing a child control', async () => {
  const selected = vi.fn();
  show({ onPatientSelect: selected });
  const button = await screen.findByText('Открыть ЭМК');
  fireEvent.keyDown(button, { key: 'Enter' });
  expect(selected).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('SYNTHETIC-Neuro'));
  expect(selected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 54, name: 'SYNTHETIC-Neuro' }));
  expect(screen.queryByText('Завершить')).toBeNull();
});

it.each([null, undefined, '054', -3, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, 58])(
  'rejects missing, invalid or contradictory patient %s', patient_id => {
    expect(queuePatient({ ...active, patient_id })).toBeNull();
    expect(queueVisit({ ...active, patient_id })).toBeNull();
  });

it('only binds a new visit to a complete matching start response', () => {
  expect(startedVisit({ ...active, visit_id: null }, ack)).toEqual({
    entryId: 58, patientId: 54, visitId: 59, completed: false,
  });
  for (const invalid of [{ entry_id: 59 }, { visit_id: 58 }, { patient_id: 58 },
    { status: 'served' }, { success: false }, { visit_id: null }]) {
    expect(startedVisit(active, { ...ack, ...invalid })).toBeNull();
  }
  expect(queueVisit({ ...active, visit_id: undefined, appointment_id: 59 })).toBeNull();
});

it('opens the confirmed chart, rereads backend actions after persistence and completes the exact ticket', async () => {
  entry = { ...active, visit_id: null, status: 'called', can_start_visit: true };
  post.mockImplementationOnce(async () => { entry = active; return { data: ack }; });
  show();
  fireEvent.click(await screen.findByText('Начать'));
  expect(await screen.findByText('neurology/54/59/true/active')).toBeVisible();
  expect(screen.queryByText('SYNTHETIC complete')).toBeNull();
  expect(screen.getByText(/подпишите ЭМК/i)).toBeVisible();
  entry = { ...active, can_complete: true, emr_requirement_met: true };
  fireEvent.click(screen.getByText('SYNTHETIC persist'));
  post.mockImplementationOnce(async () => {
    entry = { ...active, status: 'served', can_complete: false, emr_requirement_met: true };
    return { data: { success: true } };
  });
  fireEvent.click(await screen.findByText('SYNTHETIC complete'));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/doctor/queue/58/complete', { patient_id: 54 }));
  await open();
  expect(await screen.findByText('neurology/54/59/true/completed')).toBeVisible();
  expect(screen.queryByText('SYNTHETIC complete')).toBeNull();
});

it('rejects a mismatched refreshed row after start', async () => {
  entry = { ...active, status: 'called', can_start_visit: true };
  post.mockImplementationOnce(async () => { entry = { ...active, visit_id: 60 }; return { data: ack }; });
  show();
  fireEvent.click(await screen.findByText('Начать'));
  expect(await screen.findByText(/Не удалось подтвердить пациента/)).toBeVisible();
  expect(screen.queryByText('SYNTHETIC persist')).toBeNull();
});

it('keeps a pinned chart through a queue change, blocks stale completion and guards Back', async () => {
  entry = { ...active, can_complete: true, emr_requirement_met: true };
  show();
  await open();
  const complete = await screen.findByText('SYNTHETIC complete');
  entry = { ...entry, visit_id: 60 };
  fireEvent.click(complete);
  await waitFor(() => expect(screen.queryByText('SYNTHETIC complete')).toBeNull());
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByText('neurology/54/59/true/active')).toBeVisible();
  leave.mockImplementationOnce(() => {});
  fireEvent.click(screen.getByText('Назад'));
  expect(leave).toHaveBeenCalledWith(expect.any(Function), { sourceIds: ['emr-visit-59'], intentPolicy: 'leave' });
  expect(screen.getByText('SYNTHETIC persist')).toBeVisible();
  act(() => leave.mock.calls.at(-1)?.[0]());
  expect(await screen.findByText('Открыть ЭМК')).toBeVisible();
});

import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ClinicWizardTeam from '../ClinicWizardTeam';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
const rooms = vi.hoisted(() => ({ listQueueResources: vi.fn(), createQueueResource: vi.fn() }));
vi.mock('../../../api/client', () => ({ api }));
vi.mock('../../../api/queueResources', () => rooms);
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'ru' }),
}));
vi.mock('../UserModal', () => ({
  default: (props: { staffOnly: boolean }) => props.staffOnly ? 'staffOnly' : 'all',
}));

const saved = vi.fn();
const profile = {
  active: true, title: 'УЗИ', key: 'ultrasound', kind: 'resource' as const,
  doctors: 1, resources: 0, nurses: 0, services: 1, bookable: 0, issues: [],
  result_ready: false, qr_ready: false, registration_ready: false, service_ready: false,
};
const doctor = { id: 3, specialty: 'ultrasound', user: { username: 'sonographer', is_active: true }, schedules: [] };
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
function show() {
  render(<ClinicWizardTeam profiles={[profile]} locked={false} onBusy={vi.fn()} onSaved={saved} />);
  click('clinicWizard.teamPlan');
}

describe('Clinic setup staff step', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.get.mockResolvedValue({ data: [
      doctor, { ...doctor, id: 4, specialty: 'neurology' },
      { ...doctor, id: 5, schedules: [{ active: true, weekday: 2 }] },
    ] });
    rooms.listQueueResources.mockResolvedValue([]);
  });
  afterEach(cleanup);

  it('requires a staff account and an explicit weekday and confirmation', async () => {
    show();
    click('admin2.umdl_title_add');
    expect(screen.getByText('staffOnly')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'clinicWizard.firstWeek' }));
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(1);
    fireEvent.click(options[0]);
    const save = screen.getByRole('button', { name: 'clinicWizard.saveWeek' });
    fireEvent.change(screen.getByLabelText('clinicWizard.fromTime'), { target: { value: '08:20' } });
    fireEvent.change(screen.getByLabelText('clinicWizard.toTime'), { target: { value: '11:50' } });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getAllByRole('checkbox')[3]);
    fireEvent.click(save);
    expect(api.put).not.toHaveBeenCalled();
    click('clinicWizard.confirm');
    expect(api.put).toHaveBeenCalledWith('/admin/doctors/3/schedule', {
      only_if_empty: true, schedules: [{ active: true, weekday: 3, start_time: '08:20', end_time: '11:50' }],
    });
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  });

  it('creates only the selected room after preview', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'clinicWizard.station' }));
    fireEvent.click(await screen.findByRole('option', { name: 'УЗИ' }));
    fireEvent.change(screen.getByLabelText('clinicWizard.roomNumber'), { target: { value: '203' } });
    click('clinicWizard.openRoom');
    expect(rooms.createQueueResource).not.toHaveBeenCalled();
    click('clinicWizard.confirm');
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(rooms.createQueueResource).toHaveBeenCalledWith({
      queue_tag: profile.key, code: profile.key, display_name: 'УЗИ', active: true, default_cabinet: '203',
    });
  });

  it('leaves disabled rooms unchanged and does not create a duplicate', async () => {
    rooms.listQueueResources.mockResolvedValue([{ queue_tag: 'ultrasound', active: false }]);
    show();
    await screen.findByRole('button', { name: 'clinicWizard.firstWeek' });
    expect(screen.queryByRole('button', { name: 'clinicWizard.openRoom' })).toBeNull();
  });
});

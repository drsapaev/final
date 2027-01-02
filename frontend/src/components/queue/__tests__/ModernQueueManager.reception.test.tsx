import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../contexts/ThemeContext';
import type { ReceptionQueue } from '../../../types/domain/queue';
import ModernQueueManager from '../ModernQueueManager';

const mock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), confirm: vi.fn() }));
vi.mock('../../../api/client', () => ({ api: mock }));
vi.mock('../../../hooks/useQueueWebSocket', () => ({ useQueueWebSocket: () => ({ state: 'disconnected' }) }));
vi.mock('../../common/ConfirmDialog', () => ({ useConfirm: () => [mock.confirm, null] }));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const day = '2026-12-24';
const version = '2026-12-24T07:00:00.123456+05:00';
const first = { id: 701, tag: 'A1', cabinet: '11', opened_at: null, active: true };
const second = { ...first, id: 702, tag: 'A2', cabinet: '12' };
let rows: ReceptionQueue[];
let clinicDate: string;
const view = (doctor = '7') => (
  <ThemeProvider>
    <ModernQueueManager mode="registrar" selectedDoctor={doctor} selectedDate={day} />
  </ThemeProvider>
);
const button = (key: string) => screen.getByRole('button', { name: 'misc.mqm_' + key });
const open = () => button('open_reception');
const close = () => button('btn_close_reception');
const choose = async (id: number) => {
  const select = await screen.findByLabelText('nav.queue');
  await userEvent.setup().selectOptions(select, String(id));
  await waitFor(() => expect(screen.getByLabelText('nav.queue')).toHaveValue(String(id)));
};

beforeEach(() => {
  mock.get.mockReset();
  mock.post.mockReset();
  mock.confirm.mockReset();
  rows = [first, second];
  clinicDate = day;
  mock.confirm.mockResolvedValue(true);
  mock.get.mockImplementation(async (url: string) => {
    if (url === '/queue/available-specialists') return { data: [{ id: 7, full_name: 'SYNTHETIC-A' }, { id: 8, full_name: 'SYNTHETIC-B' }] };
    if (url === '/registrar/reception') return { data: { clinic_date: clinicDate, queues: rows } };
    if (url === '/registrar/queues/today') return { data: { date: day, queues: [{
      queue_id: 2, specialist_id: 7, is_open: true,
      entries: [{ id: 3, daily_queue_id: 701, patient_name: 'SYNTHETIC-A1', status: 'waiting' }],
    }] } };
    throw new Error('Unexpected request');
  });
});

describe('registrar reception on the selected physical queue', () => {
  it('counts served and completed tickets only in the selected physical queue and displays both as completed', async () => {
    rows = [first];
    const get = mock.get.getMockImplementation()!;
    mock.get.mockImplementation(async (url: string) => {
      if (url === '/registrar/queues/today') return { data: { date: day, queues: [{
        queue_id: 2, specialist_id: 7, entries: [
          { id: 31, daily_queue_id: 701, queue_owner_kind: 'doctor', queue_owner_id: 7, patient_name: 'SYNTHETIC-A-SERVED', status: 'served' },
          { id: 32, daily_queue_id: 701, queue_owner_kind: 'doctor', queue_owner_id: 7, patient_name: 'SYNTHETIC-A-COMPLETED', status: 'completed' },
          { id: 33, daily_queue_id: 701, queue_owner_kind: 'doctor', queue_owner_id: 7, patient_name: 'SYNTHETIC-A-WAITING', status: 'waiting' },
          { id: 34, daily_queue_id: 703, queue_owner_kind: 'doctor', queue_owner_id: 8, patient_name: 'SYNTHETIC-B-SERVED', status: 'served' },
        ], stats: { total: 4, waiting: 1, served: 3 },
      }] } };
      return get(url);
    });
    render(view());
    await screen.findByText('SYNTHETIC-A-SERVED');
    expect(screen.queryByText('SYNTHETIC-B-SERVED')).toBeNull();
    expect(screen.getByText('misc.mqm_total_entries').previousElementSibling).toHaveTextContent('3');
    expect(screen.getByText('misc.mqm_completed').previousElementSibling).toHaveTextContent('2');
    expect(screen.getByText('misc.mqm_waiting').previousElementSibling).toHaveTextContent('1');
    expect(screen.getAllByText('Завершен')).toHaveLength(2);
    expect(mock.post).not.toHaveBeenCalled();
  });

  it.each([undefined, false])('keeps call disabled without server capability (%s)', async capability => {
    rows = [{ ...first, can_call_next: capability }];
    render(view());
    await waitFor(() => expect(open()).toBeEnabled());
    expect(button('call')).toBeDisabled();
    fireEvent.click(button('call'));
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('does not offer a specialist-wide call for an ambiguous selection', async () => {
    rows = [{ ...first, can_call_next: true }, { ...second, can_call_next: true }];
    render(view());
    await choose(701);
    await waitFor(() => expect(open()).toBeEnabled());
    expect(button('call')).toBeDisabled();
    fireEvent.click(button('call'));
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('sends the known allowed queue ID once and refreshes after a rejected call', async () => {
    rows = [{ ...first, can_call_next: true }];
    render(view());
    await waitFor(() => expect(button('call')).toBeEnabled());
    mock.post.mockImplementationOnce(async () => {
      rows = [{ ...first, can_call_next: false }];
      throw new Error('409');
    });
    fireEvent.click(button('call'));
    await waitFor(() => expect(mock.get.mock.calls.filter(([url]) => url === '/registrar/reception')).toHaveLength(2));
    expect(mock.post).toHaveBeenCalledTimes(1);
    expect(mock.post).toHaveBeenCalledWith('/queue/7/call-next', null, {
      params: { target_date: day, expected_daily_queue_id: 701 },
    });
    await waitFor(() => expect(button('call')).toBeDisabled());
  });

  it('requires a choice, shows only A2 and closes with the exact server version even when A2 is empty', async () => {
    const user = userEvent.setup();
    render(view());
    await screen.findByLabelText('nav.queue');
    expect(open()).toBeDisabled();
    await choose(701);
    expect(await screen.findByText('SYNTHETIC-A1')).toBeVisible();
    await choose(702);
    expect(screen.queryByText('SYNTHETIC-A1')).toBeNull();
    expect(screen.getByText('misc.mqm_queue_empty')).toBeVisible();
    mock.post.mockImplementationOnce(async () => {
      rows = [first, { ...second, opened_at: version }];
      return { data: { success: true } };
    }).mockImplementationOnce(async () => {
      rows = [first, second];
      return { data: { success: true } };
    });
    await user.click(open());
    await waitFor(() => expect(close()).toBeEnabled());
    expect(mock.confirm).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('A2'), description: 'misc.mqm_confirm_open_desc',
    }));
    const params = { day, specialist_id: '7', daily_queue_id: 702 };
    expect(mock.post).toHaveBeenNthCalledWith(1, '/registrar/open-reception', null, { params });
    await user.click(close());
    await waitFor(() => expect(open()).toBeEnabled());
    expect(mock.post).toHaveBeenNthCalledWith(2, '/queue/legacy/close', null, {
      params: { ...params, expected_opened_at: version },
    });
    expect(mock.confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('nav.queue')).toHaveValue('702');
  });

  it('refreshes on 409 without automatically repeating a stale close or switching to A1', async () => {
    rows = [{ ...second, opened_at: version }];
    mock.post.mockImplementationOnce(async () => {
      rows = [{ ...second, opened_at: '2026-12-24T08:08:00Z' }];
      throw new Error('409');
    });
    render(view());
    await waitFor(() => expect(close()).toBeEnabled());
    await userEvent.setup().click(close());
    await waitFor(() => expect(mock.get.mock.calls.filter(([url]) => url === '/registrar/reception')).toHaveLength(2));
    expect(mock.post).toHaveBeenCalledTimes(1);
    expect(close()).toBeEnabled();
    mock.confirm.mockResolvedValueOnce(false);
    await userEvent.setup().click(close());
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it('never substitutes a remaining sibling or creates a queue if the chosen ID disappears', async () => {
    render(view());
    await choose(702);
    rows = [first];
    await userEvent.setup().click(button('refresh_queue'));
    await waitFor(() => expect(screen.getByLabelText('nav.queue')).toHaveValue(''));
    expect(open()).toBeDisabled();
    expect(mock.post).not.toHaveBeenCalled();
  });

  it.each(['sibling', 'empty'])('does not replace a sole selected queue on refresh (%s)', async result => {
    rows = [second];
    render(view());
    await waitFor(() => expect(open()).toBeEnabled());
    rows = result === 'sibling' ? [first] : [];
    const user = userEvent.setup();
    await user.click(button('refresh_queue'));
    await waitFor(() => expect(mock.get.mock.calls.filter(([url]) => url === '/registrar/reception')).toHaveLength(2));
    expect(open()).toBeDisabled();
    expect(screen.queryByText('SYNTHETIC-A1')).toBeNull();
    expect(mock.post).not.toHaveBeenCalled();
    if (result === 'sibling') {
      await user.selectOptions(screen.getByLabelText('nav.queue'), '701');
      await waitFor(() => expect(open()).toBeEnabled());
      expect(await screen.findByText('SYNTHETIC-A1')).toBeVisible();
    }
  });

  it('does not reuse a confirmation after switching physical queues for the same doctor', async () => {
    let finish!: (value: boolean) => void;
    mock.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    render(view());
    await choose(702);
    await userEvent.setup().click(open());
    await choose(701);
    await act(async () => finish(true));
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('invalidates confirmation after changing doctor', async () => {
    rows = [second];
    let finish!: (value: boolean) => void;
    mock.confirm.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    // Flush the mocked initial reads before starting the pending confirmation.
    const page = await act(async () => render(view()));
    expect(open()).toBeEnabled();
    await userEvent.setup().click(open());
    rows = [first];
    await act(async () => page.rerender(view('8')));
    expect(open()).toBeEnabled();
    await act(async () => finish(true));
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('cannot close a newer opening under a pending confirmation', async () => {
    rows = [{ ...second, opened_at: version }];
    let finish!: (value: boolean) => void;
    mock.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await act(async () => render(view()));
    expect(close()).toBeEnabled();
    const user = userEvent.setup();
    await user.click(close());
    const reopened = '2026-12-24T07:00:00.123457+05:00';
    rows = [{ ...second, opened_at: reopened }];
    await user.click(button('refresh_queue'));
    await waitFor(() => expect(close()).toBeEnabled());
    await act(async () => finish(true));
    expect(mock.post).not.toHaveBeenCalled();
    mock.post.mockResolvedValueOnce({ data: { success: true } });
    await user.click(close());
    expect(mock.post).toHaveBeenCalledWith('/queue/legacy/close', null, {
      params: { day, specialist_id: '7', daily_queue_id: 702, expected_opened_at: reopened },
    });
  });

  it('fails closed on lost readback and only re-enables after a successful refresh', async () => {
    rows = [second];
    render(view());
    await waitFor(() => expect(open()).toBeEnabled());
    const user = userEvent.setup();
    mock.get.mockRejectedValueOnce(new Error('offline'));
    await user.click(button('refresh_queue'));
    await screen.findByText(/mqm_queue_load_failed/);
    expect(open()).toBeDisabled();
    expect(mock.post).not.toHaveBeenCalled();
    await user.click(button('retry_load'));
    await waitFor(() => expect(open()).toBeEnabled());
  });

  it('allows guarded creation only after a confirmed empty list and blocks offline writes', async () => {
    rows = [];
    render(view());
    await waitFor(() => expect(open()).toBeEnabled());
    fireEvent(window, new Event('offline'));
    expect(open()).toBeDisabled();
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(open()).toBeEnabled());
    mock.post.mockResolvedValueOnce({ data: { success: true } });
    await userEvent.setup().click(open());
    expect(mock.post).toHaveBeenCalledWith('/registrar/open-reception', null, {
      params: { day, specialist_id: '7', daily_queue_id: 0 },
    });
  });

  it.each(['inactive', 'other day', 'invalid version'])('blocks an unsafe target (%s)', async reason => {
    rows = [{ ...second, active: reason !== 'inactive', opened_at: reason === 'invalid version' ? '' : null }];
    if (reason === 'other day') clinicDate = '2026-12-25';
    render(view());
    await screen.findByText(reason === 'invalid version' ? /mqm_queue_load_failed/ : /A2/);
    expect(open()).toBeDisabled();
    expect(mock.post).not.toHaveBeenCalled();
  });
});

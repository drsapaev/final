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
const otherDoctorQueue = { ...first, id: 703, tag: 'B1', cabinet: '13' };
let rows: ReceptionQueue[];
let clinicDate: string;
const view = (doctor = '7', selectedDay = day) => (
  <ThemeProvider>
    <ModernQueueManager mode="registrar" selectedDoctor={doctor} selectedDate={selectedDay} />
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
  mock.get.mockImplementation(async (url: string, config?: { params?: { target_date?: string } }) => {
    if (url === '/queue/available-specialists') return { data: [{ id: 7, full_name: 'SYNTHETIC-A' }, { id: 8, full_name: 'SYNTHETIC-B' }] };
    if (url === '/registrar/reception') return { data: { clinic_date: clinicDate, queues: rows } };
    if (url === '/registrar/queues/today') return { data: { date: config?.params?.target_date ?? day, queues: [{
      queue_id: 2, specialist_id: 7, is_open: true,
      entries: [{ id: 3, daily_queue_id: 701, queue_owner_kind: 'doctor', queue_owner_id: 7, patient_name: 'SYNTHETIC-A1', status: 'waiting' }],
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

  it.each([
    ['mixed doctor/resource', { queue_owner_kind: 'resource', queue_owner_id: 55 }],
    ['unknown null owner', { queue_owner_kind: null, queue_owner_id: null }],
    ['absent owner fields', {}],
    ['invalid owner kind', { queue_owner_kind: 'unknown', queue_owner_id: 7 }],
    ['foreign doctor', { queue_owner_kind: 'doctor', queue_owner_id: 8 }],
    ['invalid owner ID', { queue_owner_kind: 'doctor', queue_owner_id: 0 }],
  ])('fails closed on %s in a selected physical queue and disables commands', async (_label, conflicting) => {
    rows = [{ ...first, can_call_next: true }];
    render(view());
    await screen.findByText('SYNTHETIC-A1');
    expect(button('call')).toBeEnabled();
    const get = mock.get.getMockImplementation()!;
    mock.get.mockImplementation(async (url: string) => {
      if (url === '/registrar/queues/today') return { data: { date: day, queues: [{
        queue_id: 2, specialist_id: 7, entries: [
          { ...conflicting, id: 4, daily_queue_id: 701, patient_name: 'SYNTHETIC-CONFLICT', status: 'waiting' },
          { id: 3, daily_queue_id: 701, queue_owner_kind: 'doctor', queue_owner_id: 7, patient_name: 'SYNTHETIC-A1', status: 'waiting' },
        ],
      }] } };
      return get(url);
    });
    await userEvent.setup().click(button('refresh_queue'));
    expect(await screen.findByText(/mqm_queue_load_failed/)).toBeVisible();
    expect(screen.queryByText('SYNTHETIC-A1')).toBeNull();
    expect(screen.queryByText('SYNTHETIC-CONFLICT')).toBeNull();
    expect(button('call')).toBeDisabled();
    expect(open()).toBeDisabled();
    fireEvent.click(button('call'));
    fireEvent.click(open());
    expect(mock.post).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves a consistent resource queue and rejects two different resource owners (%s)', async mixed => {
    rows = [{ ...first, can_call_next: true }];
    const get = mock.get.getMockImplementation()!;
    mock.get.mockImplementation(async (url: string) => {
      if (url === '/registrar/queues/today') return { data: { date: day, queues: [{
        queue_id: 2, specialist_id: null, queue_resource_id: 55, routing_specialists: [7], entries: [
          { id: 3, daily_queue_id: 701, queue_owner_kind: 'resource', queue_owner_id: 55, patient_name: 'SYNTHETIC-R1', status: 'waiting' },
          { id: 4, daily_queue_id: 701, queue_owner_kind: 'resource', queue_owner_id: mixed ? 56 : 55, patient_name: 'SYNTHETIC-R2', status: 'waiting' },
        ],
      }] } };
      return get(url);
    });
    render(view());
    if (mixed) {
      expect(await screen.findByText(/mqm_queue_load_failed/)).toBeVisible();
      expect(screen.queryByText('SYNTHETIC-R1')).toBeNull();
      expect(screen.queryByText('SYNTHETIC-R2')).toBeNull();
      expect(button('call')).toBeDisabled();
      expect(open()).toBeDisabled();
      fireEvent.click(button('call'));
    } else {
      expect(await screen.findByText('SYNTHETIC-R1')).toBeVisible();
      expect(screen.getByText('SYNTHETIC-R2')).toBeVisible();
      expect(button('call')).toBeEnabled();
    }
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
    const page = render(view());
    await waitFor(() => expect(open()).toBeEnabled());
    await userEvent.setup().click(open());
    rows = [otherDoctorQueue];
    page.rerender(view('8'));
    await waitFor(() => expect(open()).toBeEnabled());
    await act(async () => finish(true));
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('changes from A2 to an independently owned B1 row, rejects stale A consent, and opens only fresh B', async () => {
    const fallback = mock.get.getMockImplementation()!;
    const a2 = { id: 32, queue_entry_id: 32, daily_queue_id: 702, queue_owner_kind: 'doctor',
      queue_owner_id: 7, number: 7, queue_cabinet: '12', patient_name: 'SYNTHETIC-A2', status: 'waiting' };
    const b1 = { id: 33, queue_entry_id: 33, daily_queue_id: 703, queue_owner_kind: 'doctor',
      queue_owner_id: 8, number: 7, queue_cabinet: '13', patient_name: 'SYNTHETIC-B1', status: 'waiting' };
    mock.get.mockImplementation(async (url: string, config?: {
      params?: { specialist_id?: string; day?: string; target_date?: string }
    }) => {
      if (url === '/registrar/reception') {
        if (config?.params?.day !== day) throw new Error('unexpected reception day');
        if (config.params.specialist_id === '7') return { data: { clinic_date: day, queues: [second] } };
        if (config.params.specialist_id === '8') return { data: { clinic_date: day, queues: [otherDoctorQueue] } };
        throw new Error('unexpected reception owner');
      }
      if (url === '/registrar/queues/today') {
        if (config?.params?.target_date !== day) throw new Error('unexpected queue day');
        // Same specialty bucket, same displayed number, different persisted owners.
        return { data: { date: day, queues: [{ queue_id: 2, specialty: 'cardiology',
          specialist_id: 7, entries: [a2, b1] }] } };
      }
      return fallback(url, config);
    });
    let finish!: (value: boolean) => void;
    mock.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    mock.post.mockResolvedValueOnce({ data: { success: true } });

    const page = await act(async () => render(view('7')));
    expect(await screen.findByText(a2.patient_name)).toBeVisible();
    expect(screen.queryByText(b1.patient_name)).toBeNull();
    expect(mock.get).toHaveBeenCalledWith('/registrar/reception', {
      params: { day, specialist_id: '7' },
    });
    expect(mock.get).toHaveBeenCalledWith('/registrar/queues/today', { params: { target_date: day } });
    expect(screen.getByText('misc.mqm_total_entries').previousElementSibling).toHaveTextContent('1');
    await waitFor(() => expect(open()).toBeEnabled());
    await userEvent.setup().click(open());
    expect(mock.confirm).toHaveBeenCalledTimes(1);
    expect(mock.post).not.toHaveBeenCalled();

    const callsBeforeSwitch = mock.get.mock.calls.length;
    await act(async () => page.rerender(view('8')));
    expect(await screen.findByText(b1.patient_name)).toBeVisible();
    expect(screen.queryByText(a2.patient_name)).toBeNull();
    expect(mock.get.mock.calls.slice(callsBeforeSwitch)).toContainEqual([
      '/registrar/reception', { params: { day, specialist_id: '8' } },
    ]);
    expect(mock.get.mock.calls.slice(callsBeforeSwitch)).toContainEqual([
      '/registrar/queues/today', { params: { target_date: day } },
    ]);
    expect(screen.getByText('misc.mqm_total_entries').previousElementSibling).toHaveTextContent('1');
    await waitFor(() => expect(open()).toBeEnabled());

    await act(async () => finish(true));
    expect(mock.confirm).toHaveBeenCalledTimes(1);
    expect(mock.post).not.toHaveBeenCalled();
    expect(screen.getByText(b1.patient_name)).toBeVisible();
    expect(screen.queryByText(a2.patient_name)).toBeNull();

    // No blanket "never POST" guard can satisfy this positive control.
    await userEvent.setup().click(open());
    await waitFor(() => expect(mock.post).toHaveBeenCalledTimes(1));
    expect(mock.confirm).toHaveBeenCalledTimes(2);
    expect(mock.post).toHaveBeenCalledWith('/registrar/open-reception', null, {
      params: { day, specialist_id: '8', daily_queue_id: 703 },
    });
    expect(await screen.findByText(b1.patient_name)).toBeVisible();
    expect(screen.queryByText(a2.patient_name)).toBeNull();
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  describe.each([false, true])('committed reception consent (close=%s)', isOpen => {
    it.each(['doctor', 'round-trip', 'date', 'unmount', 'unchanged', 'cancelled'] as const)(
      'never reuses original consent after %s',
      async change => {
        const original = { ...second, opened_at: isOpen ? version : null };
        rows = [original];
        let finish!: (value: boolean) => void;
        mock.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
        mock.post.mockResolvedValue({ data: { success: true } });
        const action = isOpen ? close : open;
        const page = await act(async () => render(view()));
        await waitFor(() => expect(action()).toBeEnabled());
        await userEvent.setup().click(action());
        expect(mock.confirm).toHaveBeenCalledTimes(1);

        if (change === 'doctor' || change === 'round-trip') {
          rows = [{ ...otherDoctorQueue, opened_at: null }];
          await act(async () => page.rerender(view('8')));
          await waitFor(() => expect(open()).toBeEnabled());
        }
        if (change === 'round-trip') {
          rows = [original];
          await act(async () => page.rerender(view()));
          await waitFor(() => expect(action()).toBeEnabled());
        }
        if (change === 'date') {
          await act(async () => page.rerender(view('7', '2026-12-23')));
          await waitFor(() => expect(mock.get).toHaveBeenCalledWith('/registrar/reception', {
            params: { day: '2026-12-23', specialist_id: '7' },
          }));
          const staleAction = screen.queryByRole('button', { name: isOpen
            ? 'misc.mqm_btn_close_reception' : 'misc.mqm_open_reception' });
          if (staleAction) expect(staleAction).toBeDisabled();
        }
        if (change === 'unmount') page.unmount();

        await act(async () => finish(change !== 'cancelled'));
        if (change === 'unchanged') {
          expect(mock.post).toHaveBeenCalledTimes(1);
          expect(mock.post).toHaveBeenCalledWith(
            isOpen ? '/queue/legacy/close' : '/registrar/open-reception',
            null,
            { params: {
              day, specialist_id: '7', daily_queue_id: 702,
              ...(isOpen ? { expected_opened_at: version } : {}),
            } },
          );
        } else {
          expect(mock.post).not.toHaveBeenCalled();
        }
      },
    );
  });

  it('discards a delayed A reception read after selecting B, then opens only B physical queue', async () => {
    const fallback = mock.get.getMockImplementation()!;
    let resolveOld!: (data: { data: { clinic_date: string; queues: ReceptionQueue[] } }) => void;
    const pending = new Promise<{ data: { clinic_date: string; queues: ReceptionQueue[] } }>(
      resolve => { resolveOld = resolve; }
    );
    mock.get.mockImplementation(async (url: string, config?: { params?: { specialist_id?: string; target_date?: string } }) => {
      if (url === '/registrar/reception' && config?.params?.specialist_id === '7') return pending;
      if (url === '/registrar/reception' && config?.params?.specialist_id === '8') {
        return { data: { clinic_date: day, queues: [otherDoctorQueue] } };
      }
      return fallback(url, config);
    });
    const page = render(view());
    await waitFor(() => expect(mock.get).toHaveBeenCalledWith('/registrar/reception', {
      params: { day, specialist_id: '7' },
    }));
    await act(async () => page.rerender(view('8')));
    await waitFor(() => expect(open()).toBeEnabled());
    await act(async () => resolveOld({ data: { clinic_date: day, queues: [{ ...first, opened_at: version }] } }));
    expect(screen.queryByRole('button', { name: 'misc.mqm_btn_close_reception' })).toBeNull();
    mock.post.mockResolvedValueOnce({ data: { success: true } });
    await userEvent.setup().click(open());
    expect(mock.post).toHaveBeenCalledTimes(1);
    expect(mock.post).toHaveBeenCalledWith('/registrar/open-reception', null, {
      params: { day, specialist_id: '8', daily_queue_id: 703 },
    });
  });

  it('does not read registrar reception state in doctor mode', async () => {
    render(<ThemeProvider>
      <ModernQueueManager mode="doctor" selectedDoctor="7" selectedDate={day} />
    </ThemeProvider>);
    await waitFor(() => expect(mock.get).toHaveBeenCalledWith('/registrar/queues/today', {
      params: { target_date: day },
    }));
    await act(async () => {});
    expect(mock.get.mock.calls.some(([url]) => url === '/registrar/reception')).toBe(false);
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('cannot close a newer opening under a pending confirmation', async () => {
    rows = [{ ...second, opened_at: version }];
    let finish!: (value: boolean) => void;
    mock.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    render(view());
    await waitFor(() => expect(close()).toBeEnabled());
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

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearNotificationQueryCache } from '../../../api/services';
import { NotificationCenterProvider, useNotificationCenter } from '../../../contexts/NotificationCenterContext';
import GlobalNotificationCenter from '../GlobalNotificationCenter';

const mock = vi.hoisted(() => {
  let generation = 1;
  const profile = { id: 77, role: 'Lab' };
  let state = { token: 'synthetic-first', profile, expiredPrincipalWasPatient: false };
  const listeners = new Set<(value: typeof state) => void>();
  return {
    request: vi.fn(),
    readProfile: vi.fn(async () => ({ data: state.profile })),
    getState: () => state,
    getGeneration: () => generation,
    subscribe(fn: (value: typeof state) => void) {
      listeners.add(fn);
      fn(state);
      return () => { listeners.delete(fn); };
    },
    replaceOwner() {
      generation++;
      state = { ...state, token: 'synthetic-next' };
      listeners.forEach(fn => fn(state));
    },
    reset() {
      generation = 1;
      state = { ...state, token: 'synthetic-first', profile };
    },
  };
});
vi.mock('../../../api/client', () => ({
  apiRequest: mock.request,
  api: { get: mock.readProfile },
  getAuthSessionGeneration: mock.getGeneration,
}));
vi.mock('../../../stores/auth', () => ({ subscribe: mock.subscribe, getState: mock.getState }));
vi.mock('../NotificationInbox', () => ({
  default: ({ notificationRole }: { notificationRole: string }) => <div data-testid="drawer" data-role={notificationRole} />,
}));

const inbox = () => ({ items: [], role: 'lab', unread_count: 0 });
const inboxRequests = () => mock.request.mock.calls.filter(([method, url]) => method === 'GET' && String(url).includes('/inbox'));
function deferredInbox() {
  let resolve!: (value: ReturnType<typeof inbox>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<ReturnType<typeof inbox>>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function Bell() {
  const { inboxOpen, setInboxOpen } = useNotificationCenter();
  return <button type="button" onClick={() => setInboxOpen(!inboxOpen)}>{inboxOpen ? 'Close' : 'Open'}</button>;
}
async function mount() {
  render(<NotificationCenterProvider><Bell /><GlobalNotificationCenter /></NotificationCenterProvider>);
  await act(async () => {});
}
async function click(label: 'Open' | 'Close') {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: label })); });
}

let now: number;
let inboxResponses: Array<() => unknown>;
beforeEach(() => {
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  mock.reset();
  clearNotificationQueryCache();
  mock.request.mockReset();
  mock.readProfile.mockReset().mockImplementation(async () => ({ data: mock.getState().profile }));
  inboxResponses = [];
  mock.request.mockImplementation(async (method: string, url: string) => {
    if (method !== 'GET') throw new Error('Unexpected mutation');
    if (url.includes('/inbox')) return inboxResponses.shift()?.() ?? inbox();
    if (url.includes('unread-count')) return { total: 0, by_role: { lab: 0 } };
    throw new Error('Unexpected request');
  });
});
afterEach(() => { vi.restoreAllMocks(); clearNotificationQueryCache(); });

describe('NOTIFYRETRY-FE-001 — bell explicit retry', () => {
  it('retries a transient initial profile 503 only on explicit open and waits for confirmation', async () => {
    const profile = mock.getState().profile;
    let confirm!: (value: { data: typeof profile }) => void;
    const confirmation = new Promise<{ data: typeof profile }>(resolve => { confirm = resolve; });
    mock.readProfile.mockRejectedValueOnce({ response: { status: 503 } })
      .mockImplementationOnce(() => confirmation);

    await mount();
    expect(mock.readProfile).toHaveBeenCalledTimes(1);
    expect(inboxRequests()).toHaveLength(0);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
    await act(async () => {});
    expect(mock.readProfile).toHaveBeenCalledTimes(1);

    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    expect(mock.readProfile).toHaveBeenLastCalledWith('/auth/me', { expectedAuthSessionGeneration: 1 });
    expect(inboxRequests()).toHaveLength(0);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();

    await act(async () => confirm({ data: profile }));
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-role', 'lab');
    expect(mock.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('retries current profile after session replacement 503 without loading from the former scope', async () => {
    await mount();
    expect(mock.readProfile).toHaveBeenCalledTimes(1);
    expect(inboxRequests()).toHaveLength(1);
    await click('Open');
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-role', 'lab');

    const profile = mock.getState().profile;
    let confirm!: (value: { data: typeof profile }) => void;
    const confirmation = new Promise<{ data: typeof profile }>(resolve => { confirm = resolve; });
    mock.readProfile.mockRejectedValueOnce({ response: { status: 503 } })
      .mockImplementationOnce(() => confirmation);
    await act(async () => mock.replaceOwner());
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();

    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(3);
    expect(mock.readProfile).toHaveBeenLastCalledWith('/auth/me', { expectedAuthSessionGeneration: 2 });
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();

    await act(async () => confirm({ data: profile }));
    expect(inboxRequests()).toHaveLength(2);
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-role', 'lab');
    expect(mock.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('coalesces a pending manual profile retry and requires another explicit open after failure', async () => {
    const profile = mock.getState().profile;
    let reject!: (error: unknown) => void;
    const pending = new Promise<{ data: typeof profile }>((_, no) => { reject = no; });
    mock.readProfile.mockRejectedValueOnce({ response: { status: 503 } })
      .mockImplementationOnce(() => pending);

    await mount();
    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    await click('Close');
    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    expect(inboxRequests()).toHaveLength(0);
    // Treat 429 as returned by the ordinary API client; this UI must not
    // schedule rapid/automatic retries or use a different transport.
    await act(async () => reject({ response: { status: 429 } }));
    await act(async () => {});
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
    await click('Close');
    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(3);
    expect(mock.readProfile).toHaveBeenLastCalledWith('/auth/me', { expectedAuthSessionGeneration: 1 });
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.getByTestId('drawer')).toBeInTheDocument();
  });

  it('does not let an obsolete profile retry complete or unlock a pending new-session confirmation', async () => {
    const profile = mock.getState().profile;
    let resolveOld!: (value: { data: typeof profile }) => void;
    let resolveNew!: (value: { data: typeof profile }) => void;
    const old = new Promise<{ data: typeof profile }>(resolve => { resolveOld = resolve; });
    const current = new Promise<{ data: typeof profile }>(resolve => { resolveNew = resolve; });
    mock.readProfile.mockRejectedValueOnce({ response: { status: 503 } })
      .mockImplementationOnce(() => old)
      .mockRejectedValueOnce({ response: { status: 503 } })
      .mockImplementationOnce(() => current);

    await mount();
    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    await act(async () => mock.replaceOwner());
    expect(mock.readProfile).toHaveBeenCalledTimes(3);
    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(4);
    expect(mock.readProfile).toHaveBeenLastCalledWith('/auth/me', { expectedAuthSessionGeneration: 2 });

    await act(async () => resolveOld({ data: { ...profile, id: 999, role: 'Doctor' } }));
    expect(inboxRequests()).toHaveLength(0);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
    await click('Close');
    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(4);
    await act(async () => resolveNew({ data: profile }));
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-role', 'lab');
  });

  it('retries an invalid profile response without ever accepting a stored or malformed identity', async () => {
    mock.readProfile.mockResolvedValueOnce({ data: { id: 0, role: '' } });
    await mount();
    expect(mock.readProfile).toHaveBeenCalledTimes(1);
    expect(inboxRequests()).toHaveLength(0);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();

    await click('Open');
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-role', 'lab');
  });

  it('retries the failed initial inbox read on opening, then honors successful cooldown', async () => {
    inboxResponses.push(() => Promise.reject(new Error('Synthetic network failure')));
    await mount();
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
    await act(async () => {});
    expect(inboxRequests()).toHaveLength(1);
    await click('Open');
    expect(inboxRequests()).toHaveLength(2);
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-role', 'lab');
    await click('Close');
    await click('Open');
    expect(inboxRequests()).toHaveLength(2);
    expect(mock.readProfile).toHaveBeenCalledTimes(1);
  });

  it('does not retry automatically if a pending read fails while the bell is open', async () => {
    const pending = deferredInbox();
    inboxResponses.push(() => pending.promise);
    await mount();
    now += 16_000;
    await click('Open');
    expect(inboxRequests()).toHaveLength(1);
    await act(async () => pending.reject(new Error('Synthetic pending failure')));
    expect(inboxRequests()).toHaveLength(1);
    await click('Close');
    await click('Open');
    expect(inboxRequests()).toHaveLength(2);
    expect(screen.getByTestId('drawer')).toBeInTheDocument();
  });

  it('does not repeat a successful prefetch during cooldown', async () => {
    await mount();
    await click('Open');
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.getByTestId('drawer')).toBeInTheDocument();
  });

  it('respects the provider rate-limit cooldown and permits a subsequent explicit opening', async () => {
    inboxResponses.push(() => Promise.reject({ response: { status: 429 } }));
    await mount();
    await click('Open');
    expect(inboxRequests()).toHaveLength(1);
    await click('Close');
    now += 20_000;
    await click('Open');
    expect(inboxRequests()).toHaveLength(1);
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
    await click('Close');
    now += 41_000;
    await click('Open');
    expect(inboxRequests()).toHaveLength(2);
    expect(screen.getByTestId('drawer')).toBeInTheDocument();
  });

  it('keeps the new owner successful cooldown after an obsolete same-id rejection', async () => {
    const old = deferredInbox();
    inboxResponses.push(() => old.promise);
    await mount();
    expect(inboxRequests()).toHaveLength(1);
    await act(async () => mock.replaceOwner());
    expect(inboxRequests()).toHaveLength(2);
    await act(async () => old.reject(new Error('Synthetic old owner rejection')));
    await click('Open');
    expect(inboxRequests()).toHaveLength(2);
    expect(screen.getByTestId('drawer')).toBeInTheDocument();
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
  });
});

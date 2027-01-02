/**
 * CSH-FE-037/038 regression tests — PaymentWidget polling-budget vs terminal
 * status, and stale provider responses across currency switches (cashier
 * audit ledger 2026-11-01, follow-up to the #3813 batch).
 *
 * Fail-first proven on the pre-fix source:
 *  - 037: the interval callback applied `status_check_timeout` AFTER
 *    `await checkPaymentStatus()` unconditionally — when the very poll that
 *    exhausted the 60x5s budget observed 'paid' (and fired onSuccess), the
 *    timeout state overwrote it and a PAID visit rendered as timed out.
 *  - 038: `loadProviders` had no sequence guard — a currency switch could
 *    overlap two provider requests and the LATE response of the previous
 *    currency overwrote the state of the newer one, resurrecting a provider
 *    list (and a selected provider) under a currency it does not support;
 *    an empty list also kept the previously selected provider code, and
 *    `initializePayment` only checked truthiness, not list membership.
 *
 * Timer strategy (per the repo's fake-timer experience):
 *  - 037 runs on FAKE timers via act + advanceTimersByTimeAsync (the full
 *    60-poll budget has to elapse deterministically).
 *  - 038 runs on REAL timers with deferred provider responses (the race is
 *    orchestrated manually, so no timer control is needed).
 */
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('../../../api/client', () => ({
  api: {
    get: apiMocks.get,
    post: apiMocks.post,
    defaults: { headers: { common: {} } },
  },
  getToken: () => 'test-token-123',
}));

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

import PaymentWidget from '../PaymentWidget';
import { ThemeProvider } from '../../../contexts/ThemeContext';
import { useModal } from '../../../hooks/useModal';
import CashierDialogsLayer from '../../../pages/cashier/views/CashierDialogsLayer';

const renderWidget = (ui: React.ReactElement) => render(<ThemeProvider>{ui}</ThemeProvider>);

const providersResponse = () => ({
  data: {
    providers: [
      { code: 'click', name: 'Click', is_active: true, supported_currencies: ['UZS', 'KZT'] },
      { code: 'payme', name: 'Payme', is_active: true, supported_currencies: ['UZS', 'KZT'] },
      { code: 'kaspi', name: 'Kaspi', is_active: true, supported_currencies: ['UZS', 'KZT'] },
    ],
  },
});

const providerGetCalls = () =>
  apiMocks.get.mock.calls.filter(([url]) => url === '/payments/providers').length;

const originalLocation = window.location;
const originalOpen = window.open;

const disableLocalSmokeMode = () => {
  vi.stubEnv('DEV', false);
  Object.defineProperty(window, 'location', {
    value: {
      ...originalLocation,
      hostname: 'cashier.clinic.example',
      origin: 'https://cashier.clinic.example',
      href: 'https://cashier.clinic.example/cashier',
    },
    writable: true,
    configurable: true,
  });
  window.open = vi.fn();
};

const restoreEnvironment = () => {
  vi.unstubAllEnvs();
  Object.defineProperty(window, 'location', {
    value: originalLocation,
    writable: true,
    configurable: true,
  });
  window.open = originalOpen;
};

beforeEach(() => {
  apiMocks.get.mockReset();
  apiMocks.post.mockReset();
  apiMocks.get.mockImplementation(providersResponse);
  disableLocalSmokeMode();
});

afterEach(() => {
  restoreEnvironment();
  vi.useRealTimers();
});

describe('PaymentWidget — CSH-FE-037 polling budget vs terminal status (fake timers)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  const initRedirectedPayment = async (onSuccess?: () => void) => {
    apiMocks.post.mockResolvedValueOnce({
      data: {
        success: true,
        payment_id: 777,
        payment_url: 'https://provider.example/pay/777',
      },
    });

    renderWidget(<PaymentWidget visitId={1} amount={100} currency="UZS" onSuccess={onSuccess} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const payButton = screen.getByText(/pay_widg_pay_amount/);
    await act(async () => {
      fireEvent.click(payButton);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(window.open).toHaveBeenCalledWith('https://provider.example/pay/777', '_blank');
  };

  it('the poll that exhausts the budget keeps its terminal paid status (no timeout overwrite)', async () => {
    let statusCallCount = 0;
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') return Promise.resolve(providersResponse());
      statusCallCount += 1;
      // 'processing' for polls 1..59, the provider confirms 'paid' exactly
      // on the 60th — the poll that also exhausts the attempt budget.
      return Promise.resolve({ data: { status: statusCallCount >= 60 ? 'paid' : 'processing' } });
    });

    const onSuccess = vi.fn();
    await initRedirectedPayment(onSuccess);

    // 10s redirect delay + the full 60 attempts x 5s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000 + 60 * 5_000);
    });

    expect(statusCallCount).toBeGreaterThanOrEqual(60);
    expect(onSuccess).toHaveBeenCalled();
    // The visit is PAID — the success alert must survive the budget branch…
    expect(screen.getByText(/pay_widg_paid_success/)).toBeInTheDocument();
    // …and the monitoring-timeout warning must NOT replace it.
    expect(screen.queryByText(/pay_widg_timeout/)).toBeNull();
    expect(screen.queryByText(/pay_widg_check_status/)).toBeNull();
  }, 20000);

  it('a non-terminal status at budget exhaustion still yields the monitoring timeout (CSH-FE-031 kept)', async () => {
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') return Promise.resolve(providersResponse());
      return Promise.resolve({ data: { status: 'processing' } });
    });

    await initRedirectedPayment();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000 + 60 * 5_000);
    });

    expect(screen.getByText(/pay_widg_timeout/)).toBeInTheDocument();
  }, 20000);

  it('an errored status endpoint at budget exhaustion still yields the monitoring timeout (unknown status is not terminal)', async () => {
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') return Promise.resolve(providersResponse());
      return Promise.reject(new Error('network down'));
    });

    await initRedirectedPayment();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000 + 60 * 5_000);
    });

    expect(screen.getByText(/pay_widg_timeout/)).toBeInTheDocument();
  }, 20000);
});

describe('PaymentWidget — CSH-FE-038 stale provider responses (real timers)', () => {
  const createDeferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  };

  it('a late stale provider response from a previous currency is discarded', async () => {
    const deferreds: ReturnType<typeof createDeferred>[] = [];
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') {
        const deferred = createDeferred();
        deferreds.push(deferred);
        return deferred.promise;
      }
      return Promise.resolve({ data: { status: 'processing' } });
    });

    const uszProviders = {
      data: {
        providers: [
          { code: 'click', name: 'Click', is_active: true, supported_currencies: ['UZS'] },
        ],
      },
    };

    // UZS request goes out and hangs…
    const { rerender } = renderWidget(<PaymentWidget visitId={1} amount={100} currency="UZS" />);
    await waitFor(() => expect(deferreds.length).toBe(1));

    // …the cashier switches the currency: the KZT request goes out too.
    rerender(
      <ThemeProvider>
        <PaymentWidget visitId={1} amount={100} currency="KZT" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(deferreds.length).toBe(2));

    // The NEWER request resolves first: no provider supports KZT.
    deferreds[1].resolve(uszProviders);
    await waitFor(() => expect(screen.getByText(/pay_widg_no_methods/)).toBeInTheDocument());
    expect(screen.queryByText(/pay_widg_pay_amount/)).toBeNull();

    // The STALE UZS response lands late, out of order.
    await act(async () => {
      deferreds[0].resolve(uszProviders);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    // It must be discarded: the widget stays on the no-methods state for
    // KZT — no UZS provider list, no payable button with a mismatched
    // provider/currency pair.
    expect(providerGetCalls()).toBe(2);
    expect(screen.getByText(/pay_widg_no_methods/)).toBeInTheDocument();
    expect(screen.queryByText(/pay_widg_pay_amount/)).toBeNull();
  }, 10000);

  it('a refill after an empty list restores a valid selection paired with the current currency', async () => {
    const responses = [
      // render 1 (UZS): Click
      { data: { providers: [{ code: 'click', name: 'Click', is_active: true, supported_currencies: ['UZS'] }] } },
      // render 2 (KZT): nothing supports KZT → empty list
      { data: { providers: [{ code: 'click', name: 'Click', is_active: true, supported_currencies: ['UZS'] }] } },
      // render 3 (USD): Payme only
      { data: { providers: [{ code: 'payme', name: 'Payme', is_active: true, supported_currencies: ['USD'] }] } },
    ];
    let responseIndex = 0;
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') return Promise.resolve(responses[responseIndex++]);
      return Promise.resolve({ data: { status: 'processing' } });
    });

    apiMocks.post.mockResolvedValueOnce({ data: { success: true, payment_id: 901 } });

    const { rerender, container } = renderWidget(<PaymentWidget visitId={1} amount={100} currency="UZS" />);
    await waitFor(() => expect(container.querySelector('.mac-select-trigger')?.textContent).toContain('Click'));

    // KZT has no providers — the selection must not survive as a stale code.
    rerender(
      <ThemeProvider>
        <PaymentWidget visitId={1} amount={100} currency="KZT" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText(/pay_widg_no_methods/)).toBeInTheDocument());

    // Back to a payable currency: the new list's provider is selected.
    rerender(
      <ThemeProvider>
        <PaymentWidget visitId={1} amount={100} currency="USD" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(container.querySelector('.mac-select-trigger')?.textContent).toContain('Payme'));

    const payButton = screen.getByText(/pay_widg_pay_amount/);
    await act(async () => {
      fireEvent.click(payButton);
    });

    await waitFor(() => expect(apiMocks.post).toHaveBeenCalled());
    const initCall = apiMocks.post.mock.calls.find(([url]) => url === '/payments/init');
    expect(initCall).toBeDefined();
    // The POST must pair a provider from the CURRENT list with the CURRENT
    // currency — never a leftover selection from another currency.
    expect(initCall![1]).toMatchObject({ provider: 'payme', currency: 'USD', visit_id: 1 });
  }, 10000);
});

/**
 * #3854 review follow-up — the polling interval still allowed concurrent
 * status GETs (`setInterval(async () => …)`), and no rule kept a late
 * non-terminal response from overwriting a confirmed terminal one, or a
 * response of a REPLACED payment session from landing on the new one.
 *
 * Fail-first proven on the pre-fix branch source (a3fbaa03b):
 *  - reverse order: manual check resolves 'paid' while a poll GET hangs;
 *    the late poll response ('processing') overwrote 'paid' and re-enabled
 *    the pay button.
 *  - single-flight: while a poll GET hung, the next 5s tick fired a second
 *    concurrent GET.
 *  - payment identity: a poll GET that settled after "Отмена" resurrected
 *    'paid' for the cancelled session.
 *  - provider reload failure: a currency switch whose GET rejected kept the
 *    PREVIOUS currency's provider list rendered and payable.
 *
 * PR-3854 re-review follow-up (P2 restart race): stopping tracking does not
 * cancel the session's already-sent status GET, and restarting tracking
 * force-resets the single-flight guard — when the OLD GET then settled, its
 * `finally` released the lock held by the NEW session's in-flight GET and
 * its budget branch read the new session's attempt counter, so the next
 * tick stacked a concurrent request (single-flight broken again after a
 * stop → start cycle). Fixed with a polling-session epoch: only the current
 * epoch may release the guard or run the budget branch.
 */
describe('PaymentWidget — #3854 review follow-up: single-flight, identity, no terminal rollback', () => {
  const createDeferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  type Deferred<T> = ReturnType<typeof createDeferred<T>>;

  const initHangingPollPayment = async (onSuccess?: () => void) => {
    apiMocks.post.mockResolvedValueOnce({
      data: {
        success: true,
        payment_id: 777,
        payment_url: 'https://provider.example/pay/777',
      },
    });

    const statusDeferreds: Deferred<{ data: { status: string } }>[] = [];
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') return Promise.resolve(providersResponse());
      // Every payment-status GET hangs until the test resolves it manually.
      const deferred = createDeferred<{ data: { status: string } }>();
      statusDeferreds.push(deferred);
      return deferred.promise;
    });

    renderWidget(<PaymentWidget visitId={1} amount={100} currency="UZS" onSuccess={onSuccess} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByText(/pay_widg_pay_amount/));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(window.open).toHaveBeenCalledWith('https://provider.example/pay/777', '_blank');

    // Redirect delay (10s) elapses → polling starts → the first tick fires
    // after another POLLING_INTERVAL (5s) → the first status GET hangs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000 + 5_000);
    });
    return statusDeferreds;
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('single-flight: a 5s tick while the previous status GET hangs issues no second GET', async () => {
    const statusDeferreds = await initHangingPollPayment();

    expect(statusDeferreds.length).toBe(1);

    // Two more ticks fire while GET #1 is still in flight — neither may
    // start a concurrent request (attempt budget also stays unconsumed).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 5_000);
    });
    expect(statusDeferreds.length).toBe(1);
  }, 20000);

  it('restart race: a stopped session\'s late-settling GET cannot release the new session\'s single-flight lock (stop → start → old GET settles)', async () => {
    const statusDeferreds = await initHangingPollPayment();

    // GET #1 (session A) hangs. The cashier stops tracking: the interval is
    // cleared, but GET #1 is already on the wire and cannot be cancelled.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /pay_widg_stop_tracking/ }));
      await vi.advanceTimersByTimeAsync(0);
    });

    // …and starts tracking again right away. The new session (B) resets the
    // single-flight guard; its first tick fires GET #2, which also hangs.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /pay_widg_start_tracking/ }));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(statusDeferreds.length).toBe(2);

    // The OLD session's GET #1 settles NOW, while the new session's GET #2
    // is still in flight. Its late `finally` must not release the lock the
    // new session holds, and its continuation must not consume the new
    // session's attempt budget.
    await act(async () => {
      statusDeferreds[0].resolve({ data: { status: 'processing' } });
      await vi.advanceTimersByTimeAsync(0);
    });

    // The new session's next tick must be SKIPPED while GET #2 hangs: no
    // third concurrent status GET may go out, and the visible attempt
    // counter must still show the new session's own attempt 1 — not a tick
    // unlocked by the stale session's finally.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(statusDeferreds.length).toBe(2);
    const trackingLabel = screen.getByText(/pay_widg_auto_check/);
    expect(trackingLabel.textContent).toContain('"current":1');
  }, 20000);

  it('a late non-terminal poll response cannot roll back a confirmed paid status (responses in reverse order)', async () => {
    const onSuccess = vi.fn();
    const statusDeferreds = await initHangingPollPayment(onSuccess);

    // The cashier presses "Проверить статус" manually while poll GET #1 hangs.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /pay_widg_check_status/ }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(statusDeferreds.length).toBe(2);

    // The MANUAL response (the newer request) confirms 'paid' FIRST.
    await act(async () => {
      statusDeferreds[1].resolve({ data: { status: 'paid' } });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/pay_widg_paid_success/)).toBeInTheDocument();
    expect(onSuccess).toHaveBeenCalled();

    // The delayed poll response ('processing') lands LAST, out of order —
    // it must not roll the confirmed 'paid' back to a payable state.
    await act(async () => {
      statusDeferreds[0].resolve({ data: { status: 'processing' } });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText(/pay_widg_paid_success/)).toBeInTheDocument();
    const payButton = screen.getByText(/pay_widg_pay_amount/).closest('button');
    expect(payButton).not.toBeNull();
    expect(payButton).toBeDisabled();
  }, 20000);

  it('overlapping poll and manual paid observations notify success exactly once for the same payment', async () => {
    const onSuccess = vi.fn();
    const statusDeferreds = await initHangingPollPayment(onSuccess);
    const statusRequests = () => apiMocks.get.mock.calls
      .filter(([url]) => url !== '/payments/providers').map(([url]) => url);

    expect(statusDeferreds).toHaveLength(1);
    expect(statusRequests()).toEqual(['/payments/777']);
    expect(onSuccess).not.toHaveBeenCalled();

    // Deliberately ask for status while the automatic poll is unresolved.
    // Coalescing the manual check with that poll is also a safe solution;
    // every admitted GET must refer to the original synthetic payment.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /pay_widg_check_status/ }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const admitted = statusDeferreds.length;
    expect([1, 2]).toContain(admitted);
    expect(statusRequests()).toEqual(Array(admitted).fill('/payments/777'));
    expect(onSuccess).not.toHaveBeenCalled();

    // Both admitted observations confirm the same terminal status in a
    // single batch, before a parent could close the widget after callback.
    // Resolve the newer manual request first if it was sent.
    await act(async () => {
      [...statusDeferreds].reverse().forEach(({ resolve }) => resolve({ data: { status: 'paid' } }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ payment_id: 777, status: 'paid' }));
    expect(screen.getByText(/pay_widg_paid_success/)).toBeInTheDocument();
    expect(screen.getByText(/pay_widg_pay_amount/).closest('button')).toBeDisabled();

    // No second initialization, and no further poll after confirmed success.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(statusRequests()).toEqual(Array(admitted).fill('/payments/777'));
    expect(apiMocks.post.mock.calls.map(([url, payload]) => [url, payload.visit_id]))
      .toEqual([['/payments/init', 1]]);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  }, 20000);

  it('a distinct payment in the same mounted widget can notify its own paid status', async () => {
    const onSuccess = vi.fn();
    const statusDeferreds = await initHangingPollPayment(onSuccess);

    expect(statusDeferreds).toHaveLength(1);
    await act(async () => {
      statusDeferreds[0].resolve({ data: { status: 'paid' } });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenNthCalledWith(1, expect.objectContaining({ payment_id: 777, status: 'paid' }));

    // No parent unmount: this is a synthetic observation-only callback.
    // Closing local tracking resets the same widget, not its payment owner.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /pay_widg_cancel/ }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/pay_widg_select_method/)).toBeInTheDocument();
    expect(screen.queryByText(/pay_widg_paid_success/)).toBeNull();

    apiMocks.post.mockResolvedValueOnce({
      data: { success: true, payment_id: 888, payment_url: 'https://provider.example/pay/888' },
    });
    await act(async () => {
      fireEvent.click(screen.getByText(/pay_widg_pay_amount/));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(window.open).toHaveBeenLastCalledWith('https://provider.example/pay/888', '_blank');
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(statusDeferreds).toHaveLength(2);
    await act(async () => {
      statusDeferreds[1].resolve({ data: { status: 'paid' } });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onSuccess).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenNthCalledWith(2, expect.objectContaining({ payment_id: 888, status: 'paid' }));
    expect(screen.getByText(/pay_widg_paid_success/)).toBeInTheDocument();
    expect(apiMocks.get.mock.calls.filter(([url]) => url !== '/payments/providers').map(([url]) => url))
      .toEqual(['/payments/777', '/payments/888']);
    expect(apiMocks.post.mock.calls.map(([url, payload]) => [url, payload.visit_id]))
      .toEqual([['/payments/init', 1], ['/payments/init', 1]]);
  }, 20000);

  it.each(['paid', 'processing'] as const)(
    'parent close/reopen: late A %s must not notify the parent or close B; current B paid still does',
    async (oldStatus) => {
      const parentSuccess = vi.fn();
      const old = createDeferred<{ data: { payment_id: number; status: string } }>();
      const current = createDeferred<{ data: { payment_id: number; status: string } }>();
      apiMocks.post.mockImplementation((url: string, request: { visit_id: number }) => {
        expect(url).toBe('/payments/init');
        const id = request.visit_id === 1 ? 777 : 888;
        return Promise.resolve({ data: {
          success: true, payment_id: id, payment_url: `https://provider.example/pay/${id}`,
        } });
      });
      apiMocks.get.mockImplementation((url: string) => {
        if (url === '/payments/providers') return Promise.resolve(providersResponse());
        if (url === '/payments/777') return old.promise;
        if (url === '/payments/888') return current.promise;
        throw new Error(`Unexpected synthetic GET: ${url}`);
      });

      // Same parent lifecycle as the cashier: its close control uses useModal,
      // not PaymentWidget's internal cancel action. A success callback closes
      // whichever modal is current. All provider operations are test doubles.
      function Parent() {
        const modal = useModal();
        const [visitId, setVisitId] = useState(1);
        const open = (id: number) => { setVisitId(id); modal.openModal(); };
        return <>
          <button onClick={() => open(1)}>Synthetic open A</button>
          <button onClick={() => open(2)}>Synthetic open B</button>
          {modal.isOpen && <section aria-label={`Synthetic visit ${visitId}`}>
            <button onClick={modal.closeModal}>Synthetic parent close</button>
            <PaymentWidget visitId={visitId} amount={100} currency="UZS" onSuccess={(data) => {
              parentSuccess(data);
              modal.closeModal();
            }} />
          </section>}
        </>;
      }

      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const openAndRead = async (label: 'A' | 'B') => {
        fireEvent.click(screen.getByRole('button', { name: `Synthetic open ${label}` }));
        await advance(0);
        fireEvent.click(screen.getByText(/pay_widg_pay_amount/));
        await advance(0);
        await advance(15_000);
      };

      renderWidget(<Parent />);
      await openAndRead('A');
      expect(apiMocks.get).toHaveBeenCalledWith('/payments/777');
      fireEvent.click(screen.getByRole('button', { name: 'Synthetic parent close' }));
      await advance(300);
      expect(screen.queryByRole('region', { name: 'Synthetic visit 1' })).toBeNull();

      await openAndRead('B');
      expect(apiMocks.get).toHaveBeenCalledWith('/payments/888');
      expect(screen.getByRole('region', { name: 'Synthetic visit 2' })).toBeInTheDocument();
      expect(parentSuccess).not.toHaveBeenCalled();

      await act(async () => {
        old.resolve({ data: { payment_id: 777, status: oldStatus } });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(parentSuccess).not.toHaveBeenCalled();
      expect(screen.getByRole('region', { name: 'Synthetic visit 2' })).toBeInTheDocument();

      await act(async () => {
        current.resolve({ data: { payment_id: 888, status: 'paid' } });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(parentSuccess).toHaveBeenCalledTimes(1);
      expect(parentSuccess).toHaveBeenCalledWith(expect.objectContaining({ payment_id: 888, status: 'paid' }));
      expect(screen.queryByRole('region', { name: 'Synthetic visit 2' })).toBeNull();
      expect(apiMocks.post.mock.calls.map(([url, payload]) => [url, payload.visit_id])).toEqual([
        ['/payments/init', 1], ['/payments/init', 2],
      ]);
      expect(apiMocks.get.mock.calls.filter(([url]) => url !== '/payments/providers').map(([url]) => url))
        .toEqual(['/payments/777', '/payments/888']);
    },
    20000,
  );

  it('parent close window: A paid 100ms after close request must not trigger success', async () => {
    const parentSuccess = vi.fn();
    const pending = createDeferred<{ data: { payment_id: number; status: string } }>();
    apiMocks.post.mockResolvedValueOnce({ data: {
      success: true, payment_id: 777, payment_url: 'https://provider.example/pay/777',
    } });
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') return Promise.resolve(providersResponse());
      if (url === '/payments/777') return pending.promise;
      throw new Error(`Unexpected synthetic GET: ${url}`);
    });

    function Parent() {
      const paymentWidget = useModal(false, 'first');
      const paymentModal = useModal();
      const appointment = { visit_id: 1, can_create_direct_payment: true, remaining_amount: 100, patient_name: 'Synthetic', department: 'Synthetic' };
      const noop = () => {};
      return <>
        <button onClick={() => paymentWidget.openModal(appointment as unknown as null)}>Synthetic open A</button>
        <CashierDialogsLayer
          cancelDialogOpen={false} closeCancelDialog={noop} cancelPaymentContext={null}
          cancelReason="" setCancelReason={noop} handleCancelPayment={noop} processingAction={null}
          paymentModal={paymentModal} processPayment={async () => {}}
          paymentWidget={paymentWidget} handlePaymentSuccess={(data) => {
            parentSuccess(data);
            paymentWidget.closeModal();
          }} handlePaymentError={noop} handlePaymentCancel={paymentWidget.closeModal} paymentError={null}
          paymentSuccess={null} setPaymentSuccess={noop}
          refundDialogOpen={false} refundRequiresSelection={false} refundPaymentId={null} refundLimit={0} closeRefundDialog={noop} refundPaymentAmount={0}
          refundAmount="" setRefundAmount={noop} refundReason="" setRefundReason={noop} handleRefund={noop}
          showHourlyChart={false} closeHourlyChart={noop} hourlyStats={[]} selectedDate="2027-01-02"
          sessionWarning={null} sessionSecondsLeft={null} dismissSessionWarning={noop}
          confirmDialog={null} tI18n={(key) => key}
        />
      </>;
    }
    renderWidget(<Parent />);
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic open A' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByText(/pay_widg_pay_amount/));
    // Flush mocked init before starting the 10s redirect timer and first 5s poll.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(apiMocks.get).toHaveBeenCalledWith('/payments/777');
    expect(parentSuccess).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'cashier.close_btn' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    // Status arrives inside the original 300ms close delay, not after unmount.
    await act(async () => {
      pending.resolve({ data: { payment_id: 777, status: 'paid' } });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(parentSuccess).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(apiMocks.post).toHaveBeenCalledTimes(1);
    expect(apiMocks.get.mock.calls.filter(([url]) => url !== '/payments/providers').map(([url]) => url))
      .toEqual(['/payments/777']);
  }, 20000);

  it.each(['success', 'error'] as const)(
    'late init %s after logical parent close cannot redirect, report error or poll; current B still initializes',
    async (outcome) => {
      const parentSuccess = vi.fn();
      const parentError = vi.fn();
      const pending = createDeferred<{
        data: { success: boolean; payment_id: number; payment_url: string }
      }>();
      apiMocks.post.mockImplementation((url: string, request: { visit_id: number }) => {
        expect(url).toBe('/payments/init');
        if (request.visit_id === 1) return pending.promise;
        expect(request.visit_id).toBe(2);
        return Promise.resolve({ data: {
          success: true, payment_id: 888, payment_url: 'https://provider.example/pay/888',
        } });
      });
      apiMocks.get.mockImplementation((url: string) => {
        if (url === '/payments/providers') return Promise.resolve(providersResponse());
        if (url === '/payments/888') return Promise.resolve({ data: { status: 'processing' } });
        throw new Error(`Unexpected synthetic GET: ${url}`);
      });

      function Parent() {
        const paymentWidget = useModal(false, 'first');
        const paymentModal = useModal();
        const noop = () => {};
        const open = (visit_id: number) => paymentWidget.openModal({
          visit_id, can_create_direct_payment: true, remaining_amount: 100,
          patient_name: 'Synthetic', department: 'Synthetic',
        } as unknown as null);
        return <>
          <button onClick={() => open(1)}>Synthetic open A</button>
          <button onClick={() => open(2)}>Synthetic open B</button>
          <CashierDialogsLayer
            cancelDialogOpen={false} closeCancelDialog={noop} cancelPaymentContext={null}
            cancelReason="" setCancelReason={noop} handleCancelPayment={noop} processingAction={null}
            paymentModal={paymentModal} processPayment={async () => {}}
            paymentWidget={paymentWidget} handlePaymentSuccess={parentSuccess}
            handlePaymentError={parentError} handlePaymentCancel={paymentWidget.closeModal} paymentError={null}
            paymentSuccess={null} setPaymentSuccess={noop}
            refundDialogOpen={false} refundRequiresSelection={false} refundPaymentId={null} refundLimit={0} closeRefundDialog={noop} refundPaymentAmount={0}
            refundAmount="" setRefundAmount={noop} refundReason="" setRefundReason={noop} handleRefund={noop}
            showHourlyChart={false} closeHourlyChart={noop} hourlyStats={[]} selectedDate="2027-01-02"
            sessionWarning={null} sessionSecondsLeft={null} dismissSessionWarning={noop}
            confirmDialog={null} tI18n={(key) => key}
          />
        </>;
      }
      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      renderWidget(<Parent />);
      fireEvent.click(screen.getByRole('button', { name: 'Synthetic open A' }));
      await advance(0);
      fireEvent.click(screen.getByText(/pay_widg_pay_amount/));
      await advance(0);
      expect(apiMocks.post).toHaveBeenCalledTimes(1);
      expect(window.open).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'cashier.close_btn' }));
      await advance(100);
      expect(screen.queryByText(/pay_widg_pay_amount/)).toBeNull();
      await act(async () => {
        if (outcome === 'success') {
          pending.resolve({ data: {
            success: true, payment_id: 777, payment_url: 'https://provider.example/pay/777',
          } });
        } else {
          pending.reject(new Error('Synthetic retired initialization'));
        }
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(window.open).not.toHaveBeenCalled();
      expect(parentError).not.toHaveBeenCalled();
      expect(parentSuccess).not.toHaveBeenCalled();
      await advance(200);
      expect(screen.queryByRole('dialog')).toBeNull();
      await advance(15_000);
      expect(apiMocks.post).toHaveBeenCalledTimes(1);
      expect(apiMocks.get.mock.calls.filter(([url]) => url !== '/payments/providers')).toEqual([]);

      fireEvent.click(screen.getByRole('button', { name: 'Synthetic open B' }));
      await advance(0);
      fireEvent.click(screen.getByText(/pay_widg_pay_amount/));
      await advance(0);
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(window.open).toHaveBeenCalledWith('https://provider.example/pay/888', '_blank');
      await advance(15_000);
      expect(apiMocks.get.mock.calls.filter(([url]) => url !== '/payments/providers').map(([url]) => url))
        .toEqual(['/payments/888']);
      expect(apiMocks.post.mock.calls.map(([url, payload]) => [url, payload.visit_id]))
        .toEqual([['/payments/init', 1], ['/payments/init', 2]]);
      expect(parentError).not.toHaveBeenCalled();
      expect(parentSuccess).not.toHaveBeenCalled();
    },
    20000,
  );

  it.each(['paid', 'rejected'] as const)(
    'late localhost smoke confirmation %s from closed A cannot notify or close B; B still confirms',
    async (outcome) => {
      // Fully mocked existing localhost path, with DEV false, no provider or
      // actual confirmation calls and no real payment data.
      Object.defineProperty(window, 'location', {
        value: {
          ...window.location,
          hostname: 'localhost',
          origin: 'http://localhost',
          href: 'http://localhost/cashier',
        },
        writable: true,
        configurable: true,
      });
      const parentSuccess = vi.fn();
      const parentError = vi.fn();
      const old = createDeferred<{ data: { status: string } }>();
      const current = createDeferred<{ data: { status: string } }>();
      apiMocks.post.mockImplementation((url: string, request?: { visit_id: number }) => {
        if (url === '/payments/init') {
          expect([1, 2]).toContain(request?.visit_id);
          const id = request?.visit_id === 1 ? 777 : 888;
          return Promise.resolve({ data: {
            success: true, payment_id: id, payment_url: `https://provider.example/pay/${id}`,
          } });
        }
        if (url === '/cashier/payments/777/confirm') return old.promise;
        if (url === '/cashier/payments/888/confirm') return current.promise;
        throw new Error(`Unexpected synthetic POST: ${url}`);
      });
      apiMocks.get.mockImplementation((url: string) => {
        if (url === '/payments/providers') return Promise.resolve(providersResponse());
        throw new Error(`Unexpected synthetic GET: ${url}`);
      });

      function Parent() {
        const paymentWidget = useModal(false, 'first');
        const paymentModal = useModal();
        const noop = () => {};
        const open = (visit_id: number) => paymentWidget.openModal({
          visit_id, can_create_direct_payment: true, remaining_amount: 100,
          patient_name: 'Synthetic', department: 'Synthetic',
        } as unknown as null);
        return <>
          <button onClick={() => open(1)}>Synthetic open A</button>
          <button onClick={() => open(2)}>Synthetic open B</button>
          <CashierDialogsLayer
            cancelDialogOpen={false} closeCancelDialog={noop} cancelPaymentContext={null}
            cancelReason="" setCancelReason={noop} handleCancelPayment={noop} processingAction={null}
            paymentModal={paymentModal} processPayment={async () => {}}
            paymentWidget={paymentWidget} handlePaymentSuccess={(data) => {
              parentSuccess(data);
              paymentWidget.closeModal();
            }} handlePaymentError={parentError} handlePaymentCancel={paymentWidget.closeModal} paymentError={null}
            paymentSuccess={null} setPaymentSuccess={noop}
            refundDialogOpen={false} refundRequiresSelection={false} refundPaymentId={null} refundLimit={0} closeRefundDialog={noop} refundPaymentAmount={0}
            refundAmount="" setRefundAmount={noop} refundReason="" setRefundReason={noop} handleRefund={noop}
            showHourlyChart={false} closeHourlyChart={noop} hourlyStats={[]} selectedDate="2027-01-02"
            sessionWarning={null} sessionSecondsLeft={null} dismissSessionWarning={noop}
            confirmDialog={null} tI18n={(key) => key}
          />
        </>;
      }
      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const openAndInit = async (name: 'A' | 'B') => {
        fireEvent.click(screen.getByRole('button', { name: `Synthetic open ${name}` }));
        await advance(0);
        fireEvent.click(screen.getByText(/pay_widg_pay_amount/));
        await advance(0);
      };
      renderWidget(<Parent />);
      await openAndInit('A');
      expect(apiMocks.post.mock.calls.map(([url]) => url))
        .toEqual(['/payments/init', '/cashier/payments/777/confirm']);
      fireEvent.click(screen.getByRole('button', { name: 'cashier.close_btn' }));
      await advance(300);
      expect(screen.queryByRole('dialog')).toBeNull();

      await openAndInit('B');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(apiMocks.post.mock.calls.map(([url]) => url))
        .toEqual(['/payments/init', '/cashier/payments/777/confirm',
          '/payments/init', '/cashier/payments/888/confirm']);

      await act(async () => {
        if (outcome === 'paid') old.resolve({ data: { status: 'paid' } });
        else old.reject(new Error('Synthetic retired confirmation'));
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(parentSuccess).not.toHaveBeenCalled();
      expect(parentError).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      await act(async () => {
        current.resolve({ data: { status: 'paid' } });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(parentSuccess).toHaveBeenCalledTimes(1);
      expect(parentSuccess).toHaveBeenCalledWith(expect.objectContaining({
        payment_id: 888, status: 'paid', confirmed: true,
      }));
      expect(parentError).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(apiMocks.post.mock.calls.map(([url]) => url))
        .toEqual(['/payments/init', '/cashier/payments/777/confirm',
          '/payments/init', '/cashier/payments/888/confirm']);
      expect(apiMocks.get.mock.calls.filter(([url]) => url !== '/payments/providers')).toEqual([]);
      expect(window.open).not.toHaveBeenCalled();
    },
    20000,
  );

  it('programmatic useModal reopen: old close timer must not retire B opened 100ms later', async () => {
    // This is an imperative hook test, not a claim that a pointer can click
    // underlying cashier actions through the still-mounted full-screen overlay.
    const A = { visit_id: 1 };
    const B = { visit_id: 2 };
    const { result } = renderHook(() => useModal());
    act(() => result.current.openModal(A as unknown as null));
    expect(result.current.selectedItem).toBe(A);
    act(() => result.current.closeModal());
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    act(() => result.current.openModal(B as unknown as null));
    expect(result.current.isOpen).toBe(true);
    expect(result.current.selectedItem).toBe(B);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(result.current.isOpen).toBe(true);
    expect(result.current.selectedItem).toBe(B);
    expect(apiMocks.get).not.toHaveBeenCalled();
    expect(apiMocks.post).not.toHaveBeenCalled();
  });

  it('useModal ordinary close retains the shell 299ms, then clears only at 300ms despite repeat close', async () => {
    const item = { visit_id: 1 };
    const { result } = renderHook(() => useModal());
    act(() => result.current.openModal(item as unknown as null));
    act(() => result.current.closeModal());
    expect(result.current.isAnimating).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    act(() => result.current.closeModal());
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    expect(result.current.isOpen).toBe(true);
    expect(result.current.selectedItem).toBe(item);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result.current.isOpen).toBe(false);
    expect(result.current.selectedItem).toBeNull();
  });

  it('useModal timers belong to each instance and are cleared on unmount', async () => {
    const first = renderHook(() => useModal());
    const second = renderHook(() => useModal());
    const A = { visit_id: 1 };
    const B = { visit_id: 2 };
    const C = { visit_id: 3 };
    act(() => {
      first.result.current.openModal(A as unknown as null);
      second.result.current.openModal(B as unknown as null);
      first.result.current.closeModal();
      second.result.current.closeModal();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    act(() => first.result.current.openModal(C as unknown as null));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(second.result.current.isOpen).toBe(false);
    expect(second.result.current.selectedItem).toBeNull();
    expect(first.result.current.isOpen).toBe(true);
    expect(first.result.current.selectedItem).toBe(C);
    const existingTimers = vi.getTimerCount();
    act(() => first.result.current.closeModal());
    expect(vi.getTimerCount()).toBe(existingTimers + 1);
    first.unmount();
    expect(vi.getTimerCount()).toBe(existingTimers);
  });

  it('keeps explicit online first deadline and main default distinct from explicit latest deadline', async () => {
    const online = renderHook(() => useModal(false, 'first'));
    const ordinary = renderHook(() => useModal());
    const latest = renderHook(() => useModal(false, 'latest'));
    act(() => {
      for (const modal of [online, ordinary, latest]) {
        modal.result.current.openModal();
        modal.result.current.closeModal();
      }
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    act(() => {
      for (const modal of [online, ordinary, latest]) modal.result.current.closeModal();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    for (const modal of [online, ordinary, latest]) expect(modal.result.current.isOpen).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(online.result.current.isOpen).toBe(false);
    expect(ordinary.result.current.isOpen).toBe(false);
    expect(latest.result.current.isOpen).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(latest.result.current.isOpen).toBe(false);
    expect(apiMocks.get).not.toHaveBeenCalled();
    expect(apiMocks.post).not.toHaveBeenCalled();
  });

  it('a status response that settles after cancelling the payment session is discarded', async () => {
    const onSuccess = vi.fn();
    const statusDeferreds = await initHangingPollPayment(onSuccess);

    // The cashier cancels while poll GET #1 is still in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /pay_widg_cancel/ }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/pay_widg_select_method/)).toBeInTheDocument();

    // The stale response arrives with 'paid' — it belongs to the cancelled
    // session and must be discarded instead of marking the widget paid.
    await act(async () => {
      statusDeferreds[0].resolve({ data: { status: 'paid' } });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText(/pay_widg_select_method/)).toBeInTheDocument();
    expect(screen.queryByText(/pay_widg_paid_success/)).toBeNull();
    expect(onSuccess).not.toHaveBeenCalled();
  }, 20000);
});

describe('PaymentWidget — #3854 review follow-up: provider reload failure must invalidate the stale list', () => {
  it('a failed provider reload after a currency switch drops the previous currency list and surfaces the load error', async () => {
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') {
        return Promise.resolve({
          data: {
            providers: [
              { code: 'click', name: 'Click', is_active: true, supported_currencies: ['UZS'] },
            ],
          },
        });
      }
      return Promise.resolve({ data: { status: 'processing' } });
    });

    const { rerender } = renderWidget(<PaymentWidget visitId={1} amount={100} currency="UZS" />);
    await waitFor(() =>
      expect(screen.getByText(/pay_widg_pay_amount/)).toBeInTheDocument(),
    );

    // Currency switch: the new provider GET fails.
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') {
        return Promise.reject(new Error('providers endpoint down'));
      }
      return Promise.resolve({ data: { status: 'processing' } });
    });
    rerender(
      <ThemeProvider>
        <PaymentWidget visitId={1} amount={100} currency="KZT" />
      </ThemeProvider>,
    );

    // The stale UZS list must not stay rendered as if it were payable for
    // KZT: no provider picker, no pay button — and the failure surfaces as
    // the load error, not as "no methods configured".
    await waitFor(() =>
      expect(screen.getByText(/providers endpoint down/)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/pay_widg_no_methods/)).toBeNull();
    expect(screen.queryByText(/pay_widg_pay_amount/)).toBeNull();

    // Recovery: a working provider endpoint + a supported currency restores
    // the payable state (the reload is keyed by currency, so the cashier
    // switches to another payable currency).
    apiMocks.get.mockImplementation((url: string) => {
      if (url === '/payments/providers') {
        return Promise.resolve({
          data: {
            providers: [
              { code: 'payme', name: 'Payme', is_active: true, supported_currencies: ['USD'] },
            ],
          },
        });
      }
      return Promise.resolve({ data: { status: 'processing' } });
    });
    rerender(
      <ThemeProvider>
        <PaymentWidget visitId={1} amount={100} currency="USD" />
      </ThemeProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText(/pay_widg_pay_amount/)).toBeInTheDocument(),
    );
  }, 10000);
});

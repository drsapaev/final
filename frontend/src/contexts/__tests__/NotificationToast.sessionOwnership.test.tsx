import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { toast, ToastContainer } from 'react-toastify';
import { api, getAuthSessionGeneration } from '../../api/client';
import { clearToken, getState, setProfile, setToken } from '../../stores/auth';
import { NotificationCenterProvider, useNotificationCenter } from '../NotificationCenterContext';
import { NotificationWebSocketProvider } from '../NotificationWebSocketContext';

class SyntheticNotificationSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: SyntheticNotificationSocket[] = [];
  readyState = SyntheticNotificationSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = SyntheticNotificationSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: 'Synthetic close' });
  });
  constructor(_url: string, _protocols?: string | string[]) {
    SyntheticNotificationSocket.instances.push(this);
  }
  open() {
    this.readyState = SyntheticNotificationSocket.OPEN;
    this.onopen?.();
  }
  emit(id: string, role: string, title: string, severity = 'info') {
    this.onmessage?.({ data: JSON.stringify({
      type: 'notification', event_type: 'system_alert', delivery_id: id,
      notification: { delivery_id: id, event_type: 'system_alert',
        title, message: 'SYNTHETIC harmless text', role, severity },
    }) });
  }
}

const token = (id: number) => {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({ sub: String(id), exp: Math.floor(Date.now() / 1000) + 3600 }));
  // This is not a real credential or a signed server token.
  return `${header}.${payload}.synthetic-signature`;
};
const titleA = 'SYNTHETIC A toast';
const titleB = 'SYNTHETIC B toast';
const textA = `${titleA}: SYNTHETIC harmless text`;
const textB = `${titleB}: SYNTHETIC harmless text`;
const unrelated = 'SYNTHETIC unrelated application toast';
const forbiddenHttp = vi.fn(async () => { throw new Error('HTTP forbidden in synthetic toast test'); });
const previousAdapter = api.defaults.adapter;

function SessionControls() {
  const location = useLocation();
  const navigate = useNavigate();
  const { inbox } = useNotificationCenter();
  return <>
    <span data-testid="route">{location.pathname}</span>
    <span data-testid="inbox">{inbox.map(item => item.id).join(',')}</span>
    {location.pathname !== '/login'
      ? <button onClick={() => {
        // Same successful logout sequence as HeaderNew with no dirty draft:
        // real auth store retirement followed by SPA navigation.
        clearToken();
        setProfile(null);
        navigate('/login');
      }}>Synthetic logout</button>
      : <button onClick={() => {
        // Synthetic successful sign-in: install the real auth credentials
        // and profile, then navigate without replacing the application root.
        setToken(token(902));
        setProfile({ id: 902, role: 'registrar' });
        navigate('/registrar');
      }}>Synthetic login B</button>}
  </>;
}

const advance = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};
function toastNode(text: string): HTMLElement | null {
  return screen.queryByText(text)?.closest<HTMLElement>('.Toastify__toast') ?? null;
}
function activeToast(text: string) {
  const node = toastNode(text);
  return Boolean(node && node.getAttribute('data-in') === 'true' && toast.isActive(node.id));
}
async function finishExit(text: string) {
  const node = toastNode(text);
  if (node?.getAttribute('data-in') === 'false') {
    // JSDOM has no CSS animation engine. Dispatch the real exit event only
    // after Toastify itself has marked the toast inactive, then run collapse.
    fireEvent.animationEnd(node);
    await advance(400);
  }
}
async function finishProgressTimer(text: string) {
  const node = toastNode(text);
  if (!node) return;
  if (node.getAttribute('data-in') === 'true') {
    const progress = within(node).getByRole('progressbar');
    expect(progress).toHaveStyle({ animationDuration: '4000ms' });
    // The real countdown uses a CSS animation; the fake clock alone does
    // not fire animationend in JSDOM. Simulate that event at its deadline,
    // never before, rather than calling dismiss or mutating toast state.
    // React registers the WebKit event in JSDOM, where AnimationEvent is
    // missing but WebkitAnimation is supported. The progress listener is
    // a React handler, unlike the native Toastify root exit listener.
    const animationEvent = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
    await act(async () => { fireEvent(progress, new Event(animationEvent, { bubbles: true })); });
    expect(toast.isActive(node.id)).toBe(false);
    await advance(1);
    expect(toastNode(text)).toHaveAttribute('data-in', 'false');
  }
  await finishExit(text);
  expect(toastNode(text)).toBeNull();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
  vi.stubGlobal('WebSocket', SyntheticNotificationSocket);
  SyntheticNotificationSocket.instances = [];
  forbiddenHttp.mockClear();
  api.defaults.adapter = forbiddenHttp;
  clearToken();
  setToken(token(901));
  setProfile({ id: 901, role: 'admin' });
});

afterEach(() => {
  cleanup();
  clearToken();
  api.defaults.adapter = previousAdapter;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('retires a previously shown notification on logout before a new role can see it', async () => {
  const aGeneration = getAuthSessionGeneration();
  render(<MemoryRouter initialEntries={['/admin/users']}>
    <NotificationCenterProvider>
      <NotificationWebSocketProvider>
        <SessionControls />
        {/* Real stable global container with App.tsx settings; no mock and no
            key or route-dependent mount. Only the transport is synthetic. */}
        <ToastContainer position="bottom-right" autoClose={4000} newestOnTop closeOnClick pauseOnHover draggable theme="colored" />
      </NotificationWebSocketProvider>
    </NotificationCenterProvider>
  </MemoryRouter>);
  await advance(0);
  expect(SyntheticNotificationSocket.instances).toHaveLength(1);
  const socketA = SyntheticNotificationSocket.instances[0];
  await act(async () => { socketA.open(); socketA.emit('synthetic-a', 'admin', titleA); });
  const initialA = toastNode(textA);
  expect(initialA).not.toBeNull();
  expect(initialA).toBeVisible();
  expect(activeToast(textA)).toBe(true);
  fireEvent.animationEnd(initialA as HTMLElement); // enter animation only
  expect(screen.getByTestId('inbox')).toHaveTextContent('synthetic-a');
  await act(async () => { toast.info(unrelated); });
  expect(activeToast(unrelated)).toBe(true);
  // A profile event with unchanged credentials must not retire the same session.
  await act(async () => { setProfile({ id: 901, role: 'admin' }); });
  expect(getAuthSessionGeneration()).toBe(aGeneration);
  expect(activeToast(textA)).toBe(true);
  const originalTime = Date.now();

  await advance(100);
  fireEvent.click(screen.getByRole('button', { name: 'Synthetic logout' }));
  expect(getState().token).toBeNull();
  expect(getAuthSessionGeneration()).not.toBe(aGeneration);
  expect(screen.getByTestId('route')).toHaveTextContent('/login');
  expect(screen.getByTestId('inbox')).toBeEmptyDOMElement();
  expect(socketA.close).toHaveBeenCalled();
  await advance(100);
  const activeAfterLogout = activeToast(textA);
  expect(activeToast(unrelated)).toBe(true);
  await finishExit(textA);
  const leftoverAfterLogout = toastNode(textA) !== null;

  await advance(700);
  fireEvent.click(screen.getByRole('button', { name: 'Synthetic login B' }));
  await advance(0);
  expect(getState().profile).toMatchObject({ id: 902, role: 'registrar' });
  expect(screen.getByTestId('route')).toHaveTextContent('/registrar');
  expect(SyntheticNotificationSocket.instances).toHaveLength(2);
  const socketB = SyntheticNotificationSocket.instances[1];
  await act(async () => { socketB.open(); socketB.emit('synthetic-b', 'registrar', titleB); });
  expect(screen.getByTestId('inbox')).toHaveTextContent('synthetic-b');
  expect(activeToast(textB)).toBe(true);
  expect(toastNode(textB)).toBeVisible();
  fireEvent.animationEnd(toastNode(textB) as HTMLElement);
  const activeAfterNextLogin = activeToast(textA);
  const leftoverAfterNextLogin = toastNode(textA) !== null;
  expect(Date.now() - originalTime).toBeLessThan(4000);

  // Positive control for normal lifetime: leave the old countdown alone
  // until its configured deadline. The newly delivered B toast stays active
  // while only the old toast completes its timer/exit/collapse.
  await advance(Math.max(0, originalTime + 4000 - Date.now()));
  await finishProgressTimer(textA);
  expect(activeToast(textB)).toBe(true);
  expect(activeToast(unrelated)).toBe(true);
  expect(forbiddenHttp).not.toHaveBeenCalled();

  // Keep the true failure separate from an unfinished CSS exit animation.
  expect({ activeAfterLogout, leftoverAfterLogout, activeAfterNextLogin, leftoverAfterNextLogin })
    .toEqual({ activeAfterLogout: false, leftoverAfterLogout: false, activeAfterNextLogin: false, leftoverAfterNextLogin: false });
});

it('hides retired notification text during an immediate next login before the exit animation completes', async () => {
  render(<MemoryRouter initialEntries={['/admin/users']}>
    <NotificationCenterProvider>
      <NotificationWebSocketProvider>
        <SessionControls />
        <ToastContainer position="bottom-right" autoClose={4000} newestOnTop closeOnClick pauseOnHover draggable theme="colored" />
      </NotificationWebSocketProvider>
    </NotificationCenterProvider>
  </MemoryRouter>);
  await advance(0);
  const socketA = SyntheticNotificationSocket.instances[0];
  await act(async () => {
    socketA.open();
    socketA.emit('synthetic-a', 'admin', titleA);
    toast.error(unrelated);
  });
  expect(toastNode(textA)).toBeVisible();
  expect(activeToast(textA)).toBe(true);
  expect(toastNode(unrelated)).toHaveClass('Toastify__toast--error');
  fireEvent.animationEnd(toastNode(textA) as HTMLElement); // finish enter only
  const startTime = Date.now();
  const generationA = getAuthSessionGeneration();
  const oldShell = toastNode(textA) as HTMLElement;
  const oldToastId = oldShell.id;

  // No clock advance or CSS exit/collapse completion between these user actions.
  fireEvent.click(screen.getByRole('button', { name: 'Synthetic logout' }));
  expect(getAuthSessionGeneration()).not.toBe(generationA);
  expect(screen.getByTestId('inbox')).toBeEmptyDOMElement();
  expect(socketA.close).toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Synthetic login B' }));
  expect(getState().profile).toMatchObject({ id: 902, role: 'registrar' });
  expect(screen.getByTestId('route')).toHaveTextContent('/registrar');
  // Only flush the queued connection timer, without elapsed time or animation events.
  await advance(0);
  expect(Date.now()).toBe(startTime);
  expect(SyntheticNotificationSocket.instances).toHaveLength(2);
  const socketB = SyntheticNotificationSocket.instances[1];
  await act(async () => { socketB.open(); socketB.emit('synthetic-b', 'registrar', titleB, 'critical'); });
  expect(screen.getByTestId('inbox')).toHaveTextContent('synthetic-b');
  expect(activeToast(textB)).toBe(true);
  expect(toastNode(textB)).toBeVisible();
  expect(toastNode(textB)).toHaveClass('Toastify__toast--error');
  expect(activeToast(unrelated)).toBe(true);
  expect(toastNode(unrelated)).toBeVisible();
  expect(toastNode(unrelated)).toHaveClass('Toastify__toast--error');
  expect(forbiddenHttp).not.toHaveBeenCalled();
  expect(activeToast(textA)).toBe(false);
  expect(toast.isActive(oldToastId)).toBe(false);
  expect(oldShell.getAttribute('aria-label') ?? '').not.toContain(titleA);
  expect(oldShell.textContent ?? '').not.toContain(titleA);
  // The previous test waited for exit/collapse. This assertion deliberately
  // checks visible content without completing either animation.
  const oldText = screen.queryByText(textA);
  if (oldText) expect(oldText).not.toBeVisible();
});

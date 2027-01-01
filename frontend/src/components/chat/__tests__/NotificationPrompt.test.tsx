import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

const { requestPermissionMock, loggerLog, loggerWarn, loggerError } = vi.hoisted(() => ({
  requestPermissionMock: vi.fn(),
  loggerLog: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn()
}));

vi.mock('../../../services/pushNotifications', () => ({
  pushNotifications: {
    isSupported: true,
    requestPermission: requestPermissionMock
  }
}));

vi.mock('../../../services/notify', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn()
  }
}));

vi.mock('../../../utils/logger', () => ({
  default: {
    log: loggerLog,
    warn: loggerWarn,
    error: loggerError
  }
}));


// These providers are not under test; prevent auth, WebSocket, chat and
// other global side effects while retaining real route and banner behavior.
vi.mock('../../../contexts/AppDataContext', () => ({
  AppDataProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}));
vi.mock('../../../contexts/ChatContext', () => ({
  ChatProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}));
vi.mock('../../../contexts/NotificationCenterContext', () => ({
  NotificationCenterProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}));
vi.mock('../../../contexts/NotificationWebSocketContext', () => ({
  NotificationWebSocketProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}));
vi.mock('../../common/Toast', () => ({
  ToastProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}));
vi.mock('../../common/Form', () => ({
  FormProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}));
vi.mock('../../common/ErrorBoundary', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>
}));

import NotificationPrompt from '../NotificationPrompt';
import { AppProviders } from '../../../providers/AppProviders';

describe('NotificationPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    vi.stubGlobal('Notification', undefined);
    requestPermissionMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not crash when the Notification API is unavailable', () => {
    render(<NotificationPrompt />);
    expect(screen.queryByText(/включить уведомления/i)).not.toBeInTheDocument();
  });

  it('leaves EMR actions accessible and restores the offer on return to the queue', async () => {
    vi.stubGlobal('Notification', { permission: 'default' });
    const view = (inVisit: boolean) => (
      <>
        <NotificationPrompt />
        {inVisit && <div className="emr-v2-container"><div className="emr-v2-actions" /></div>}
      </>
    );
    const { rerender } = render(view(false));
    await act(async () => { vi.advanceTimersByTime(5000); });

    const offer = screen.getByText('Включить уведомления?');
    expect(offer).toBeVisible();
    rerender(view(true));
    expect(offer).not.toBeVisible();
    rerender(view(false));
    expect(offer).toBeVisible();
    expect(requestPermissionMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('notification-prompt-dismissed')).toBeNull();
  });

  it('shows the banner after the delay and remembers dismissal', async () => {
    vi.stubGlobal('Notification', {
      permission: 'default'
    });

    render(<NotificationPrompt />);

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(screen.getByText('Включить уведомления?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /закрыть/i }));

    expect(sessionStorage.getItem('notification-prompt-dismissed')).toBe('true');
    expect(screen.queryByText('Включить уведомления?')).not.toBeInTheDocument();
  });
});


// Exercise the real route-level provider, with every potentially stateful
// global provider replaced by a passive child wrapper. NotificationPrompt
// itself is deliberately real; its push service remains the synthetic mock.
describe('Route notification prompt on queue displays', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    vi.stubGlobal('Notification', { permission: 'default' });
    requestPermissionMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const view = (path: string) => (
    <MemoryRouter initialEntries={[path]}>
      <AppProviders><div>Route content</div></AppProviders>
    </MemoryRouter>
  );

  it.each(['/display-board', '/display-board/cardiology', '/display', '/queue-board'])(
    'never offers chat notification permission on %s after the delay',
    async (path) => {
      render(view(path));
      expect(screen.getByText('Route content')).toBeVisible();
      await act(async () => { vi.advanceTimersByTime(5000); });
      expect(screen.queryByText('Включить уведомления?')).not.toBeInTheDocument();
      expect(requestPermissionMock).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('notification-prompt-dismissed')).toBeNull();
    }
  );

  it.each(['/registrar', '/login'])(
    'preserves the existing five-second notification offer on %s',
    async (path) => {
      render(view(path));
      expect(screen.queryByText('Включить уведомления?')).not.toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(4999); });
      expect(screen.queryByText('Включить уведомления?')).not.toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(screen.getByText('Включить уведомления?')).toBeVisible();
      expect(requestPermissionMock).not.toHaveBeenCalled();
    }
  );

  it('keeps the public catalogue exception unchanged', async () => {
    render(view('/'));
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(screen.queryByText('Включить уведомления?')).not.toBeInTheDocument();
    expect(requestPermissionMock).not.toHaveBeenCalled();
  });
});

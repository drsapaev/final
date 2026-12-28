import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CompactConnectionStatus from './CompactConnectionStatus';

vi.mock('../../i18n/useTranslation', async () => {
  const { default: ru } = await import('../../i18n/locales/ru');
  return {
    useTranslation: () => ({
      t: (key: string) => ru.misc[key.slice(5) as keyof typeof ru.misc],
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CompactConnectionStatus', () => {
  it('reports the browser network with no service worker and follows offline events', () => {
    vi.stubGlobal('navigator', { onLine: true });
    render(<CompactConnectionStatus />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Сеть доступна');
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(status).toHaveTextContent('Нет сети');
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(status).toHaveTextContent('Сеть доступна');
  });

  it('keeps offline priority and worker sync signals without waiting for registration', () => {
    const worker = Object.assign(new EventTarget(), { ready: new Promise(() => {}) });
    vi.stubGlobal('navigator', { onLine: false, serviceWorker: worker });
    render(<CompactConnectionStatus />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Нет сети');
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(status).toHaveTextContent('Сеть доступна');
    const sync = (type: string) => act(() => {
      worker.dispatchEvent(new MessageEvent('message', { data: { type, timestamp: Date.now() } }));
    });
    sync('SYNC_START');
    expect(status).toHaveTextContent('Синхронизация');
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(status).toHaveTextContent('Нет сети');
    sync('SYNC_COMPLETE');
    expect(status).toHaveTextContent('Нет сети');
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(status).toHaveTextContent('Сеть доступна');
  });
});

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import nodePath from 'node:path';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';

const mocks = vi.hoisted(() => ({ get: vi.fn(), getUri: vi.fn(), generation: 1 }));
vi.mock('../../../api/client', () => ({
  api: { get: mocks.get, getUri: mocks.getUri },
  getAuthSessionGeneration: () => mocks.generation,
}));
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import ChatAttachment, { chatAttachmentRequestConfig, resolveChatAttachment } from '../ChatAttachment';

const filename = '20270102_080000_7_synthetic_отчёт.pdf';
const url = '/api/v1/messages/download/42/' + filename + '?name=отчёт.pdf';
const path = '/messages/download/42/' + encodeURIComponent(filename);
const imageName = '20270102_080000_7_synthetic_image.png';
const imageUrl = '/api/v1/messages/download/42/' + imageName + '?name=image.png';

const createUrl = vi.fn();
const revokeUrl = vi.fn();
const click = vi.fn();
const savedCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const savedRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
const restore = (name: string, descriptor: PropertyDescriptor | undefined) => {
  if (descriptor) Object.defineProperty(URL, name, descriptor);
  else Reflect.deleteProperty(URL, name);
};

const fresh = (data: Blob) => ({ data, headers: { 'cache-control': 'private, no-store' } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.get.mockReset();
  mocks.getUri.mockReset().mockImplementation(({ url }: { url: string }) => window.location.origin + '/api/v1' + url);
  mocks.generation = 1;
  createUrl.mockReset().mockReturnValue('blob:synthetic');
  revokeUrl.mockReset();
  click.mockReset();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    click(this.href, this.download);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  restore('createObjectURL', savedCreate);
  restore('revokeObjectURL', savedRevoke);
});

describe('authenticated chat attachment', () => {
  it('accepts canonical relative and legacy route, localized filename, without forwarding query', () => {
    expect(resolveChatAttachment(url, 42)).toEqual({ path, name: 'отчёт.pdf' });
    expect(resolveChatAttachment('/api/v1/messages/download/' + filename + '?name=' + encodeURIComponent('ҳисобот.pdf'), 42))
      .toEqual({ path: '/messages/download/' + encodeURIComponent(filename), name: 'ҳисобот.pdf' });
    expect(resolveChatAttachment(url + '&unexpected=ignored', 42)).toEqual({ path, name: 'отчёт.pdf' });
  });

  it.each([
    'https://attacker.example/api/v1/messages/download/42/' + filename,
    '//attacker.example/api/v1/messages/download/42/' + filename,
    '/api/v1/messages/download/43/' + filename,
    '/api/v1/messages/download/42/..',
    '/api/v1/messages/download/42/20270102_080000_bad%2f..',
    '/api/v1/messages/download/42/20270102_080000_bad%5c..',
    '/api/v1/messages/download/42/20270102_080000_bad%0a',
    '/api/v1/other/42/' + filename,
    'javascript:alert(1)',
  ])('refuses noncanonical attachment %s before any authenticated request', (content) => {
    expect(resolveChatAttachment(content, 42)).toBeNull();
    render(<ChatAttachment messageId={42} content={content} image sessionGeneration={1} participant />);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('does not read a stale attachment row whose current user is not a participant', () => {
    render(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={1} participant={false} />);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('downloads only after authenticated blob read, preserves localized name and revokes the URL', async () => {
    mocks.get.mockResolvedValueOnce(fresh(new Blob(['synthetic'], { type: 'text/html' })));
    render(<ChatAttachment messageId={42} content={url} image={false} sessionGeneration={1} participant />);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'отчёт.pdf' }));
    await waitFor(() => expect(click).toHaveBeenCalledExactlyOnceWith('blob:synthetic', 'отчёт.pdf'));
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith(path, {
      responseType: 'blob', signal: expect.any(AbortSignal), expectedAuthSessionGeneration: 1,
      adapter: 'fetch', fetchOptions: { cache: 'no-store' }, headers: { 'Cache-Control': 'no-store' },
    });
    expect(createUrl.mock.calls[0][0].type).toBe('application/octet-stream');
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:synthetic');
  });

  it.each([undefined, 'private', 'no-store=false', 'x="a,no-store,b"', 'x-no-store', 'no-store\r\n'])(
    'rejects an unverified 200 policy %s before any preview or download', async policy => {
      const headers = policy === undefined ? {} : { 'cache-control': policy };
      mocks.get.mockResolvedValue({ data: new Blob(['SYNTHETIC-cached-A'], { type: 'image/png' }), headers });
      render(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={1} participant />);
      expect(await screen.findByRole('alert')).toHaveTextContent('misc.ue_download_error_toast');
      expect(screen.queryByRole('img')).toBeNull();
      expect(createUrl).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'image.png' }));
      await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole('alert')).toHaveTextContent('misc.ue_download_error_toast');
      expect(createUrl).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
    },
  );

  it('accepts the standalone no-store directive case-insensitively, without widening cross-origin request headers', async () => {
    mocks.getUri.mockReturnValue('https://api.invalid/api/v1' + path);
    mocks.get.mockResolvedValueOnce({
      data: new Blob(['SYNTHETIC-B']), headers: { 'Cache-Control': 'private, No-Store' },
    });
    render(<ChatAttachment messageId={42} content={url} image={false} sessionGeneration={1} participant />);
    fireEvent.click(screen.getByRole('button', { name: 'отчёт.pdf' }));
    await waitFor(() => expect(click).toHaveBeenCalledExactlyOnceWith('blob:synthetic', 'отчёт.pdf'));
    expect(mocks.getUri).toHaveBeenCalledExactlyOnceWith({ url: path });
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith(path, {
      responseType: 'blob', signal: expect.any(AbortSignal), expectedAuthSessionGeneration: 1,
      adapter: 'fetch', fetchOptions: { cache: 'no-store' },
    });
  });

  it('does not add a header for an unresolved actual Axios target', () => {
    mocks.getUri.mockReturnValue('not-an-absolute-url');
    expect(chatAttachmentRequestConfig(new AbortController().signal, 1, path)).not.toHaveProperty('headers');
  });

  it.each([403, 404])('reports a refused attachment %s instead of downloading it', async (status) => {
    mocks.get.mockRejectedValueOnce({ response: { status } });
    render(<ChatAttachment messageId={42} content={url} image={false} sessionGeneration={1} participant />);
    fireEvent.click(screen.getByRole('button', { name: 'отчёт.pdf' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('misc.ue_download_error_toast');
    expect(createUrl).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'отчёт.pdf' })).toBeEnabled();
  });

  it('renders only an authenticated raster preview and revokes it on unmount', async () => {
    mocks.get.mockResolvedValueOnce(fresh(new Blob(['synthetic'], { type: 'image/png' })));
    const { unmount } = render(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={1} participant />);
    expect(await screen.findByRole('img', { name: 'image.png' })).toHaveAttribute('src', 'blob:synthetic');
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith('/messages/download/42/' + imageName, {
      responseType: 'blob', signal: expect.any(AbortSignal), expectedAuthSessionGeneration: 1,
      adapter: 'fetch', fetchOptions: { cache: 'no-store' }, headers: { 'Cache-Control': 'no-store' },
    });
    unmount();
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:synthetic');
  });

  it('does not render active image documents inline', async () => {
    const result = deferred<ReturnType<typeof fresh>>();
    mocks.get.mockReturnValueOnce(result.promise);
    render(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={1} participant />);
    await act(async () => { result.resolve(fresh(new Blob(['synthetic'], { type: 'image/svg+xml' }))); });
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('img')).toBeNull();
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('aborts the old image read on login replacement and does not relabel a retained row', async () => {
    const old = deferred<ReturnType<typeof fresh>>();
    mocks.get.mockReturnValueOnce(old.promise);
    const { rerender } = render(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={1} participant />);
    const firstSignal = mocks.get.mock.calls[0][1].signal as AbortSignal;
    act(() => {
      mocks.generation = 2;
      window.dispatchEvent(new Event('authStateChanged'));
    });
    expect(firstSignal.aborted).toBe(true);
    rerender(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={2} participant />);
    await act(async () => { old.resolve(fresh(new Blob(['old'], { type: 'image/png' }))); });
    expect(createUrl).not.toHaveBeenCalled();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it.each(['authStateChanged', 'authSessionEnded'])('retires a visible raster immediately on %s and never exposes it again', async (event) => {
    mocks.get.mockResolvedValueOnce(fresh(new Blob(['synthetic'], { type: 'image/png' })));
    const { rerender } = render(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={1} participant />);
    expect(await screen.findByRole('img', { name: 'image.png' })).toBeInTheDocument();
    act(() => {
      if (event === 'authStateChanged') mocks.generation = 2;
      window.dispatchEvent(new Event(event));
    });
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:synthetic');
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={mocks.generation} participant />);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it('authSessionEnded aborts an in-flight document download even when generation has not changed yet', async () => {
    const pending = deferred<ReturnType<typeof fresh>>();
    mocks.get.mockReturnValueOnce(pending.promise);
    render(<ChatAttachment messageId={42} content={url} image={false} sessionGeneration={1} participant />);
    fireEvent.click(screen.getByRole('button', { name: 'отчёт.pdf' }));
    const signal = mocks.get.mock.calls[0][1].signal as AbortSignal;
    act(() => { window.dispatchEvent(new Event('authSessionEnded')); });
    expect(signal.aborted).toBe(true);
    await act(async () => { pending.resolve(fresh(new Blob(['old']))); });
    expect(createUrl).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('recovers in retained parent only when a new message generation is proven and remounts the observer', async () => {
    mocks.get.mockResolvedValueOnce(fresh(new Blob(['old'], { type: 'image/png' })))
      .mockResolvedValueOnce(fresh(new Blob(['new'], { type: 'image/png' })));
    const row = (generation: number, participant: boolean) =>
      <ChatAttachment key={`42:${generation}`} messageId={42} content={imageUrl} image
        sessionGeneration={generation} participant={participant} />;
    const { rerender } = render(row(1, true));
    expect(await screen.findByRole('img', { name: 'image.png' })).toBeInTheDocument();
    act(() => {
      mocks.generation = 2;
      window.dispatchEvent(new Event('authStateChanged'));
    });
    rerender(row(1, false));
    expect(screen.queryByRole('img')).toBeNull();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    rerender(row(2, true));
    expect(await screen.findByRole('img', { name: 'image.png' })).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.get.mock.calls[1][1]).toMatchObject({ expectedAuthSessionGeneration: 2 });
  });

  it('a freshly mounted observer with a current explicit generation can read its own attachment', async () => {
    mocks.generation = 2;
    mocks.get.mockResolvedValueOnce(fresh(new Blob(['new'], { type: 'image/png' })));
    render(<ChatAttachment messageId={42} content={imageUrl} image sessionGeneration={2} participant />);
    expect(await screen.findByRole('img', { name: 'image.png' })).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith('/messages/download/42/' + imageName, {
      responseType: 'blob', signal: expect.any(AbortSignal), expectedAuthSessionGeneration: 2,
      adapter: 'fetch', fetchOptions: { cache: 'no-store' }, headers: { 'Cache-Control': 'no-store' },
    });
  });

  it.each([false, true])('real Axios fetch adapter sends cache:no-store to the controlling SW (offline=%s)', async (offline) => {
    // This uses only an isolated actual Axios instance, not application
    // credentials or a real backend. Both the adapter's fetch and global
    // fallback are mocked before importing Axios.
    const cacheMatch = vi.fn(async () => new Response('STALE_SYNTHETIC_A'));
    const cachePut = vi.fn();
    const upstream = vi.fn(async () => {
      if (offline) throw new Error('Synthetic transport unavailable');
      return new Response('LIVE_SYNTHETIC_B', { headers: { 'Cache-Control': 'private, no-store' } });
    });
    const code = readFileSync(nodePath.resolve(process.cwd(), 'sw.template.js'), 'utf8');
    const factory = new Function('self', 'caches', 'location', 'clients', 'console', 'fetch',
      code + '\nreturn { handleRequest };');
    const sw = factory(
      { addEventListener: vi.fn(), skipWaiting: vi.fn(), registration: {}, clients: {} },
      { match: cacheMatch, open: async () => ({ put: cachePut, delete: vi.fn() }), keys: async () => [] },
      { origin: window.location.origin }, {}, { log: vi.fn(), warn: vi.fn(), error: vi.fn() }, upstream,
    ) as { handleRequest: (request: Request) => Promise<Response> };
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.cache).toBe('no-store');
      expect(request.headers.get('Authorization')).toBe('Bearer SYNTHETIC_ONLY');
      expect(request.headers.get('Cache-Control')).toBe('no-store');
      expect(request.url).toBe(window.location.origin + '/api/v1/messages/download/42/' + imageName);
      return sw.handleRequest(request);
    });

    vi.stubGlobal('fetch', transport);
    try {
      vi.resetModules();
      const { default: axios } = await import('axios');
      const client = axios.create({
        baseURL: window.location.origin + '/api/v1',
        env: { fetch: transport },
      });
      client.interceptors.request.use(config => {
        config.headers.set('Authorization', 'Bearer SYNTHETIC_ONLY');
        return config;
      });
      mocks.getUri.mockImplementation(config => client.getUri(config));
      const requestPath = '/messages/download/42/' + imageName;
      const request = client.get<Blob>(requestPath,
        chatAttachmentRequestConfig(new AbortController().signal, 1, requestPath));
      if (offline) await expect(request).rejects.toMatchObject({ response: { status: 503 } });
      else await expect(request).resolves.toMatchObject({ status: 200 });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(cacheMatch).not.toHaveBeenCalled();
      expect(cachePut).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects an authorized old-server Blob without no-store and downloads after an explicit same-login retry through the real Axios adapter', async () => {
    // This is the actual component and an isolated real Axios fetch adapter,
    // not the app-wide authentication interceptor or a live server. The only
    // credential is a synthetic marker and both 200 responses are fake fetches.
    const received: AxiosResponse<Blob>[] = [];
    let attempt = 0;
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(window.location.origin + '/api/v1' + path);
      expect(request.headers.get('Authorization')).toBe('Bearer SYNTHETIC_ONLY');
      expect(request.headers.get('Cache-Control')).toBe('no-store');
      expect(request.cache).toBe('no-store');
      attempt += 1;
      return new Response(attempt === 1 ? 'SYNTHETIC-authorized-old-server' : 'SYNTHETIC-authorized-current-server', {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          ...(attempt === 1 ? {} : { 'Cache-Control': 'private, no-store' }),
        },
      });
    });
    const ended = vi.fn();
    const changed = vi.fn();
    let view: ReturnType<typeof render> | undefined;
    window.addEventListener('authSessionEnded', ended);
    window.addEventListener('authStateChanged', changed);
    try {
      // A browser's native Response.blob() and Blob constructor share a realm.
      // jsdom and Node's Fetch globals can differ, so use the actual Response's
      // Blob constructor in this isolated test if needed; no Blob is fabricated.
      const responseBlob = await new Response('SYNTHETIC-probe').blob();
      const responseBlobConstructor = responseBlob.constructor;
      if (!(responseBlob instanceof Blob)) vi.stubGlobal('Blob', responseBlobConstructor);
      vi.stubGlobal('fetch', transport);
      vi.resetModules();
      const { default: axios } = await import('axios');
      const client = axios.create({
        baseURL: window.location.origin + '/api/v1',
        env: { fetch: transport },
      });
      client.interceptors.request.use(config => {
        config.headers.set('Authorization', 'Bearer SYNTHETIC_ONLY');
        return config;
      });
      mocks.getUri.mockImplementation(config => client.getUri(config));
      mocks.get.mockImplementation(async (target: string, config: AxiosRequestConfig) => {
        const response = await client.get<Blob>(target, config);
        received.push(response);
        return response;
      });
      view = render(<ChatAttachment messageId={42} content={url} image={false} sessionGeneration={1} participant />);
      fireEvent.click(screen.getByRole('button', { name: 'отчёт.pdf' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('misc.ue_download_error_toast');
      expect(received).toHaveLength(1);
      expect(received[0].status).toBe(200);
      expect(received[0].data).toBeInstanceOf(Blob);
      expect(await received[0].data.text()).toBe('SYNTHETIC-authorized-old-server');
      expect(received[0].headers['cache-control']).toBeUndefined();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(createUrl).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(ended).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(mocks.generation).toBe(1);
      expect(screen.getByRole('button', { name: 'отчёт.pdf' })).toBeEnabled();

      // No automatic retry. The user explicitly tries again in the same login.
      fireEvent.click(screen.getByRole('button', { name: 'отчёт.pdf' }));
      await waitFor(() => expect(click).toHaveBeenCalledExactlyOnceWith('blob:synthetic', 'отчёт.pdf'));
      expect(received).toHaveLength(2);
      expect(received[1].status).toBe(200);
      expect(received[1].headers['cache-control']).toBe('private, no-store');
      expect(transport).toHaveBeenCalledTimes(2);
      expect(mocks.get.mock.calls.map(([, config]) => config.expectedAuthSessionGeneration)).toEqual([1, 1]);
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(await createUrl.mock.calls[0][0].text()).toBe('SYNTHETIC-authorized-current-server');
      expect(createUrl.mock.calls[0][0].type).toBe('application/octet-stream');
      expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:synthetic');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(ended).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(mocks.generation).toBe(1);
    } finally {
      view?.unmount();
      window.removeEventListener('authSessionEnded', ended);
      window.removeEventListener('authStateChanged', changed);
      vi.unstubAllGlobals();
    }
  });

  it('does not download a late response after replacement login even without rerender', async () => {
    const pending = deferred<ReturnType<typeof fresh>>();
    mocks.get.mockReturnValueOnce(pending.promise);
    render(<ChatAttachment messageId={42} content={url} image={false} sessionGeneration={1} participant />);
    fireEvent.click(screen.getByRole('button', { name: 'отчёт.pdf' }));
    mocks.generation = 2;
    await act(async () => { pending.resolve(fresh(new Blob(['old']))); });
    expect(click).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
  });
});

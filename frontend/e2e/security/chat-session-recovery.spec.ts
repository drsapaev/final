import { expect, test, type WebSocketRoute } from '@playwright/test';

// Real app UI/store; isolated synthetic transport, never a backend or real
// browser profile. The service-worker lifecycle has separate security tests.
const origin = 'http://localhost:5173';
const wsOrigin = 'ws://localhost:5173';
// Playwright owns the fresh context and teardown, including failure traces.
test.use({ baseURL: origin, serviceWorkers: 'block' });
const peerId = 99003;
const profile = (id: number, label: 'A' | 'B') => ({
  id, username: `SYNTHETIC-chat-${label}`, full_name: `SYNTHETIC Chat ${label}`,
  first_name: 'SYNTHETIC', last_name: `Chat ${label}`, role: 'Admin',
  role_name: 'Admin', roles: ['Admin'], permissions: ['*'], is_admin: true, is_superuser: true,
});
const A = profile(99001, 'A');
const B = profile(99002, 'B');
const token = (id: number) => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: String(id), role: 'Admin',
    roles: ['Admin'], exp: Math.floor(Date.now() / 1000) + 3600 })}.SYNTHETIC`;
};
const tokenA = token(A.id);
const tokenB = token(B.id);
const imagePath = (label: 'A' | 'B') => `/api/v1/messages/download/${label === 'A' ? 99101 : 99102}/20270102_090000_SYNTHETIC-${label}.png`;
const row = (label: 'A' | 'B') => ({
  id: label === 'A' ? 99101 : 99102, sender_id: peerId, recipient_id: label === 'A' ? A.id : B.id,
  sender_name: 'SYNTHETIC Peer', message_type: 'image', is_read: true,
  content: `${imagePath(label)}?name=SYNTHETIC-${label}.png`, created_at: '2027-01-02T09:00:00Z',
});
const png = {
  A: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'),
  B: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNgYPgPRAAFAgH/wSuWnwAAAABJRU5ErkJggg==', 'base64'),
};
const shellReads: Record<string, unknown> = {
  '/api/v1/admin/stats': { totalUsers: 0, appointmentsToday: 0, visitsToday: 0 },
  '/api/v1/admin/activity-chart': { labels: [], data: [] },
  '/api/v1/admin/recent-activities': [],
  '/api/v1/admin/morning-assignment/queue-summary': { success: true, total_entries: 0, queues_count: 0, queues: [] },
  '/api/v1/appointments/': [],
  '/api/v1/doctor/departments': [],
  '/api/v1/departments': { success: true, data: [], count: 0 },
  '/api/v1/notifications/history/stats': { recent_activity: [] },
  '/api/v1/notifications/inbox': { role: 'admin', items: [], unread_count: 0 },
  '/api/v1/notifications/unread-count': { role: 'admin', unread_count: 0 },
};

// Only GET/HEAD for known local Vite app/static paths may reach the server.
// No API or WebSocket is allowed to reach the dev proxy or another host.
function localAsset(path: string): boolean {
  return path === '/admin' || path === '/@vite/client' || path === '/@react-refresh' ||
    path.startsWith('/src/') || path.startsWith('/node_modules/') || /^\/(?:assets|fonts|icons|locales)\//.test(path) ||
    /^\/(?:favicon[^/]*|manifest\.webmanifest|manifest\.json|logo[^/]*)$/.test(path);
}

test('retained chat window requires a freshly confirmed login and fresh history before opening B attachments', async ({ context, page }) => {
  page.setDefaultTimeout(7000);
  const checkpoint = (stage: string) => console.log(`[SYNTHETIC chat recovery] ${stage}`);
  let socketA: WebSocketRoute | undefined;
  let socketBSeen = false;
  let phase: 'A' | 'retired' | 'token-B' | 'profile-B' = 'A';
  let releaseProfile: () => void = () => {};
  const profilePublished = new Promise<void>(resolve => { releaseProfile = resolve; });
  const attachmentReads: Array<{ actor: 'A' | 'B' | 'none'; file: 'A' | 'B'; phase: string; noStore: boolean }> = [];
  const historyReads: Array<{ actor: 'A' | 'B'; phase: string }> = [];
  const deniedChat: string[] = [];
  try {
    checkpoint('install isolation');
    // The managed page is still about:blank; interceptors precede navigation. No connectToServer,
    // generic success for writes, or real API fallback.
    await context.routeWebSocket('**/*', ws => {
      const url = new URL(ws.url());
      if (url.origin !== wsOrigin || url.search || url.hash || url.pathname !== '/ws/chat') {
        ws.close(); return;
      }
      ws.onMessage(message => {
        let payload: { type?: string; token?: string };
        try { payload = JSON.parse(typeof message === 'string' ? message : message.toString('utf8')); }
        catch { ws.close(); return; }
        if (payload.type !== 'auth') return;
        if (payload.token === tokenA && phase === 'A') socketA = ws;
        else if (payload.token === tokenB && (phase === 'token-B' || phase === 'profile-B')) socketBSeen = true;
        else ws.close({ code: 4001, reason: 'SYNTHETIC unexpected identity' });
      });
    });
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      const path = url.pathname;
      if (url.origin !== origin) { await route.abort('blockedbyclient'); return; }
      if (!/^\/api(?:\/|$)/.test(path)) {
        if ((method === 'GET' || method === 'HEAD') && localAsset(path)) await route.continue();
        else await route.abort('blockedbyclient');
        return;
      }
      const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
      const authorization = req.headers().authorization;
      const actor = authorization === `Bearer ${tokenA}` ? 'A' : authorization === `Bearer ${tokenB}` ? 'B' : 'none';
      const validActor = (actor === 'A' && phase === 'A') || (actor === 'B' && (phase === 'token-B' || phase === 'profile-B'));
      if (method === 'GET' && path === '/api/v1/setup/status') { await json({ initialized: true }); return; }
      if (method === 'GET' && path === '/api/v1/auth/csrf-token') { await json({ csrf_token: 'SYNTHETIC-csrf' }); return; }
      if (method === 'GET' && (path === '/api/v1/auth/me' || path === '/api/v1/authentication/profile')) {
        if (!validActor) { await json({ detail: 'SYNTHETIC denied' }, 403); return; }
        // A shell refresh cannot prematurely publish B during the controlled gap.
        if (actor === 'B' && phase === 'token-B') await profilePublished;
        await json(actor === 'A' ? A : B); return;
      }
      if (path.startsWith('/api/v1/messages/')) {
        if (method !== 'GET') { deniedChat.push(method); await json({ detail: 'SYNTHETIC read-only' }, 403); return; }
        if (path === imagePath('A') || path === imagePath('B')) {
          const file = path === imagePath('A') ? 'A' : 'B';
          attachmentReads.push({ actor, file, phase, noStore: req.headers()['cache-control'] === 'no-store' });
          if (!validActor || actor !== file || url.search) { await json({ detail: 'SYNTHETIC denied' }, 403); return; }
          await route.fulfill({ status: 200, contentType: 'image/png', headers: { 'Cache-Control': 'private, no-store' }, body: png[file] });
          return;
        }
        if (actor === 'none' || !validActor) { await json({ detail: 'SYNTHETIC denied' }, 403); return; }
        if (path === '/api/v1/messages/conversations') {
          await json({ conversations: [{ user_id: peerId, user_name: 'SYNTHETIC Peer', last_message: row(actor).content,
            last_message_time: row(actor).created_at, unread_count: 0 }], total_unread: 0 }); return;
        }
        if (path === '/api/v1/messages/unread') { await json({ unread_count: 0 }); return; }
        if (path === '/api/v1/messages/users/available') { await json([{ id: peerId, username: 'SYNTHETIC-peer', full_name: 'SYNTHETIC Peer' }]); return; }
        if (path === `/api/v1/messages/conversation/${peerId}` && url.searchParams.get('skip') === '0' && url.searchParams.get('limit') === '50') {
          historyReads.push({ actor, phase });
          await json({ messages: [row(actor)], has_more: false, total: 1 }); return;
        }
        deniedChat.push('unmocked read');
        await json({ detail: 'SYNTHETIC unmocked chat route' }, 403); return;
      }
      if (method === 'GET' && validActor && Object.hasOwn(shellReads, path)) { await json(shellReads[path]); return; }
      await json({ detail: 'SYNTHETIC unmocked route' }, 403);
    });
    await page.addInitScript(({ authToken, authProfile }) => {
      sessionStorage.clear();
      sessionStorage.setItem('auth_token', authToken);
      sessionStorage.setItem('auth_profile', JSON.stringify(authProfile));
      sessionStorage.setItem('user', JSON.stringify(authProfile));
      localStorage.setItem('language', 'ru');
      localStorage.setItem('theme', 'light');
      // Observe the actual native revocation, never replace its behavior.
      const revoked = new Set<string>();
      Object.defineProperty(window, '__syntheticRevokedChatBlobs', { value: revoked });
      const nativeRevoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = (url) => { nativeRevoke(url); revoked.add(url); };
    }, { authToken: tokenA, authProfile: A });
    checkpoint('navigate to admin');
    await page.goto('/admin', { waitUntil: 'domcontentloaded', timeout: 12000 });
    checkpoint('admin navigation complete');
    const button = page.getByRole('button', { name: /^Открыть сообщения(?:, офлайн)?$/ });
    await expect(button).toBeVisible();
    const originalButton = await button.elementHandle();
    expect(originalButton).not.toBeNull();
    await expect.poll(() => Boolean(socketA)).toBe(true);
    checkpoint('A socket authenticated, open retained chat');
    await button.click();
    const dialog = page.getByRole('dialog', { name: 'Чат', exact: true });
    const peer = dialog.locator(`.conversation-item[data-user-id="${peerId}"]`);
    const preview = dialog.locator('.message-image img');
    const selectPeer = async () => { await expect(peer).toBeVisible(); await peer.click(); };
    await selectPeer();
    await expect(preview).toHaveAttribute('alt', 'SYNTHETIC-A.png');
    await expect(preview).toHaveAttribute('src', /^blob:/);
    const aBlob = await preview.getAttribute('src');
    expect(aBlob).toMatch(/^blob:/);
    await expect.poll(() => preview.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(1);
    // StrictMode may replace an aborted same-owner effect. The relevant
    // assertion is the actual actor and phase of EVERY attachment GET.
    expect(attachmentReads.length).toBeGreaterThan(0);
    expect(attachmentReads.every(read => read.actor === 'A' && read.file === 'A' && read.phase === 'A' && read.noStore)).toBe(true);
    const initialAttachmentReads = attachmentReads.length;
    checkpoint('A image loaded with matching actor and no-store');

    // Current chat socket rejection performs actual credential retirement;
    // auth_profile and the retained HeaderNew/ChatButton still exist.
    checkpoint('retire A socket');
    phase = 'retired';
    socketA?.close({ code: 4001, reason: 'SYNTHETIC expired session' });
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('auth_token') === null)).toBe(true);
    await expect(preview).toHaveCount(0);
    await expect(dialog.locator('.file-link')).toHaveCount(0);
    expect(await originalButton?.evaluate(node => node.isConnected)).toBe(true);
    await expect(page).toHaveURL(`${origin}/admin`);
    // Observe the actual revoked URL as well as DOM hiding. The old test's
    // fetch of a blob under catch-all routing could itself be intercepted or
    // hang; neither case proves that the application called native revoke.
    await expect.poll(() => page.evaluate(blobUrl => {
      const observed = Reflect.get(window, '__syntheticRevokedChatBlobs') as Set<string>;
      return typeof blobUrl === 'string' && observed.has(blobUrl);
    }, aBlob)).toBe(true);
    // Separately retain the local URL-unusable assertion with a bounded wait;
    // a timeout is a failure, not a successful revocation observation.
    expect(await page.evaluate(async blobUrl => {
      if (!blobUrl?.startsWith('blob:')) return 'invalid';
      let timer: number | undefined;
      try {
        return await Promise.race([
          fetch(blobUrl).then(() => 'readable', () => 'unreadable'),
          new Promise<string>(resolve => { timer = window.setTimeout(() => resolve('timeout'), 3000); }),
        ]);
      } finally { if (timer !== undefined) window.clearTimeout(timer); }
    }, aBlob)).toBe('unreadable');
    checkpoint('A credential and native blob revoked');
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('auth_profile') || '{}').id)).toBe(A.id);

    checkpoint('publish B token only');
    phase = 'token-B';
    await page.evaluate(async (newToken) => {
      const modulePath = '/src/stores/auth.ts';
      const store = await import(modulePath);
      store.setToken(newToken);
    }, tokenB);
    await expect.poll(() => socketBSeen).toBe(true);
    checkpoint('B socket authenticated during profile gap');
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('auth_profile') || '{}').id)).toBe(A.id);
    await expect(preview).toHaveCount(0);
    // A fresh read using B transport during partial publication is unowned.
    await dialog.getByRole('button', { name: 'Назад', exact: true }).click();
    checkpoint('read history during profile gap');
    const [gapHistory] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/messages/conversation/${peerId}`, { timeout: 7000 }),
      selectPeer(),
    ]);
    expect(gapHistory.status()).toBe(200);
    await expect(dialog.locator('.chat-header-name')).toHaveText('SYNTHETIC Peer');
    await expect(dialog.locator('.message-file')).toHaveCount(1);
    await expect(preview).toHaveCount(0);
    await expect(dialog.locator('.file-link')).toHaveCount(0);
    expect(historyReads).toContainEqual({ actor: 'B', phase: 'token-B' });
    expect(attachmentReads).toHaveLength(initialAttachmentReads);

    checkpoint('gap history visible only as unowned row; publish B profile');
    phase = 'profile-B';
    await page.evaluate(async (newProfile) => {
      const modulePath = '/src/stores/auth.ts';
      const store = await import(modulePath);
      store.setProfile(newProfile);
    }, B);
    releaseProfile();
    await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem('user') || '{}').id)).toBe(B.id);
    await expect(preview).toHaveCount(0);
    expect(await originalButton?.evaluate(node => node.isConnected)).toBe(true);
    // Close/reopen the same retained component; no implicit relabeling.
    checkpoint('close and reopen retained chat');
    await dialog.getByRole('button', { name: 'Закрыть чат', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await button.click();
    await expect(dialog).toBeVisible();
    await expect(preview).toHaveCount(0);
    expect(attachmentReads).toHaveLength(initialAttachmentReads);
    await dialog.getByRole('button', { name: 'Назад', exact: true }).click();
    checkpoint('explicit fresh B history read');
    await selectPeer();
    await expect(preview).toHaveAttribute('alt', 'SYNTHETIC-B.png');
    await expect(preview).toHaveAttribute('src', /^blob:/);
    expect(await preview.getAttribute('src')).not.toBe(aBlob);
    await expect.poll(() => preview.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(2);
    expect(historyReads).toContainEqual({ actor: 'B', phase: 'profile-B' });
    const replacementReads = attachmentReads.slice(initialAttachmentReads);
    expect(replacementReads.length).toBeGreaterThan(0);
    expect(replacementReads.every(read => read.actor === 'B' && read.file === 'B' && read.phase === 'profile-B' && read.noStore)).toBe(true);
    expect(await originalButton?.evaluate(node => node.isConnected)).toBe(true);
    expect(deniedChat).toEqual([]);
    checkpoint('all retained-window assertions passed');
  } finally {
    // Never leave the intentionally deferred /me fixture outstanding. The
    // built-in context fixture closes after the test, preserving primary errors.
    releaseProfile();
  }
});

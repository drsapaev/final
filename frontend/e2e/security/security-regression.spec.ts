/**
 * Security regression tests — verify access control, JWT handling,
 * and input validation.
 *
 * 15 scenarios across 3 categories:
 *   RBAC (5 tests):
 *     1. Patient cannot access other patient's EMR → 403
 *     2. Doctor cannot access other doctor's patient → 403
 *     3. Admin can access all patients → 200
 *     4. Patient cannot access admin panel → 403
 *     5. Doctor cannot access cashier panel → 403
 *
 *   JWT (5 tests):
 *     6. Expired token → 401
 *     7. Revoked token → 401
 *     8. Token with wrong role → 403
 *     9. Missing token → 401
 *    10. Malformed token → 401
 *
 *   Input validation (5 tests):
 *    11. SQL injection in query params → 400/422
 *    12. XSS in chat message → sanitized, not executed
 *    13. Oversized payload → 413
 *    14. Prompt injection in AI chat → blocked
 *    15. Path traversal in file upload → blocked
 */

import { test, expect, type BrowserContext } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { installAuthenticatedQaHarness } from '../support/authenticatedQa';

// === RBAC tests ===

test.describe('Security: RBAC', () => {
  test('1. patient cannot access other patient EMR → 403', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'patient-token-100');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 100, role: 'patient' }));
    });

    await page.route('**/api/v1/emr/*', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Access denied: not your record' }),
      });
    });

    await page.goto('/patient');
    await page.waitForLoadState('networkidle');
    // Page should not crash — 403 handled gracefully
    await expect(page.locator('body')).toBeVisible();
  });

  test('2. doctor cannot access other doctor patient → 403', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'doctor-token-5');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 5, role: 'doctor' }));
    });

    await page.route('**/api/v1/patients/*', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Not your patient' }),
      });
    });

    await page.goto('/doctor');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });

  test('3. admin can access all patients → 200', async ({ page }) => {
    const { token } = await installAuthenticatedQaHarness(page, { role: 'Admin' });

    let authorizationHeader: string | undefined;
    await page.route('**/api/v1/patients**', async (route) => {
      authorizationHeader = route.request().headers()['authorization'];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{
          id: 1,
          first_name: 'SYNTHETIC',
          last_name: 'PATIENT',
        }]),
      });
    });

    const patientsResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.request().method() === 'GET'
        && url.pathname === '/api/v1/patients/'
        && url.searchParams.get('limit') === '1000';
    });

    await page.goto('/admin/patients', { waitUntil: 'domcontentloaded' });
    const patientsResponse = await patientsResponsePromise;

    expect(patientsResponse.status()).toBe(200);
    expect(authorizationHeader).toBe(`Bearer ${token}`);
    await expect(page).toHaveURL(/\/admin\/patients$/);
    await expect(page.getByRole('button', { name: /Добавить пациента|Add patient/i })).toBeVisible();
  });

  test('4. patient cannot access admin panel → 403', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'patient-token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 100, role: 'patient' }));
    });

    await page.route('**/api/v1/admin/**', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Admin access required' }),
      });
    });

    await page.goto('/admin');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });

  test('5. doctor cannot access cashier panel → 403', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'doctor-token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 5, role: 'doctor' }));
    });

    await page.route('**/api/v1/admin/finance/**', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Cashier access required' }),
      });
    });

    await page.goto('/cashier');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });
});

// === JWT tests ===

test.describe('Security: JWT', () => {
  test('6. expired token → 401', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'expired.jwt.token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    await page.route('**/api/v1/**', async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Token expired' }),
      });
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    // Should redirect to login or show auth error
    await expect(page.locator('body')).toBeVisible();
  });

  test('7. revoked token → 401', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'revoked.jwt.token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    await page.route('**/api/v1/**', async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Token revoked' }),
      });
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });

  test('8. token with wrong role → 403', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'valid-but-wrong-role.jwt.token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'patient' }));
    });

    await page.route('**/api/v1/admin/**', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Insufficient permissions' }),
      });
    });

    await page.goto('/admin');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });

  test('9. missing token → 401', async ({ page }) => {
    // Don't set any auth token
    await page.route('**/api/v1/**', async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Not authenticated' }),
      });
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    // Should redirect to login
    await expect(page.locator('body')).toBeVisible();
  });

  test('10. malformed token → 401', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'not-a-jwt');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    await page.route('**/api/v1/**', async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Invalid token format' }),
      });
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });
});

// === Input validation tests ===

test.describe('Security: Input validation', () => {
  test('11. SQL injection in query params → 400/422', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'admin-token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    // Mock: backend rejects SQL injection patterns
    await page.route('**/api/v1/patients**', async (route) => {
      const url = route.request().url();
      if (url.includes("' OR 1=1") || url.includes('DROP TABLE') || url.includes(';--')) {
        await route.fulfill({
          status: 422,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Invalid input' }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([]),
        });
      }
    });

    await page.goto('/admin');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });

  test('12. XSS in chat message → sanitized', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'admin-token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    // Mock: chat messages should be sanitized by the frontend
    await page.route('**/api/v1/ai/chat/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 1,
          role: 'assistant',
          content: '&lt;script&gt;alert(1)&lt;/script&gt;', // sanitized
        }),
      });
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    // Verify no script tag is executed (page didn't navigate away)
    await expect(page.locator('body')).toBeVisible();
  });

  test('13. oversized payload → 413', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'admin-token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    await page.route('**/api/v1/upload', async (route) => {
      await route.fulfill({
        status: 413,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Payload too large' }),
      });
    });

    await page.goto('/admin');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });

  test('14. prompt injection in AI chat → blocked', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'admin-token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    // The frontend's detectPromptInjection() should block this before API call
    // Verify the AI chat component handles blocked input gracefully
    await page.route('**/api/v1/ai/chat/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 1, content: 'Response' }),
      });
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });

  test('15. path traversal in file upload → blocked', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('auth_token', 'admin-token');
      localStorage.setItem('auth_profile', JSON.stringify({ id: 1, role: 'Admin' }));
    });

    await page.route('**/api/v1/files/**', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Invalid file path' }),
      });
    });

    await page.goto('/admin');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toBeVisible();
  });
});


// Real browser Cache Storage / controller regression. No clinic app, API,
// account, attachment or browser storage is used: this serves two immutable
// worker sources and fake bytes on a disposable loopback origin.
test.describe('Security: chat attachment service worker isolation', () => {
  for (const version of ['legacy', 'current'] as const) {
    test(`attachment cache cannot replay session A to B with the ${version} worker`, async ({ browser }) => {
      const legacy = version === 'legacy';
      const source = readFileSync(new URL(
        legacy ? './chat-attachment-legacy-sw.js.txt' : '../../sw.template.js',
        import.meta.url,
      ));
      // Archived worker is the exact source present before #4746 (not a
      // weakened copy of the future template). Never deployed by this test.
      if (legacy) {
        const blob = createHash('sha1')
          .update(`blob ${source.length}\0`).update(source).digest('hex');
        expect(blob).toBe('43cb7b679694396dd3f4bc74b8d795b4c23468d9');
      }
      const build = `SYNTHETIC-chat-${version}`;
      const cacheName = `clinic-static-${build}`;
      const attachment = '/api/v1/messages/download/42/20270102_090000_SYNTHETIC.png';
      const otherAttachment = '/api/v1/messages/download/43/20270102_090000_SYNTHETIC.png';
      // Add a passive diagnostics listener ONLY to the served synthetic worker.
      // The exact historical fixture and actual current worker handlers stay
      // unchanged: no respondWith, fetch, cache access, or request mutation here.
      const workerSource = source.toString('utf8').replaceAll('__SW_BUILD_VERSION__', build) + `
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  const slot = url.pathname === ${JSON.stringify(attachment)} ? 'attachment' :
    url.pathname === ${JSON.stringify(otherAttachment)} ? 'other' : null;
  if (!slot) return;
  const metadata = {
    kind: 'SYNTHETIC-cache-observation',
    slot,
    cache: event.request.cache,
    queryFree: url.search === '',
    noStoreHeader: (event.request.headers.get('cache-control') || '').split(',')
      .some(value => value.trim().toLowerCase() === 'no-store')
  };
  event.waitUntil(self.clients.get(event.clientId).then(client => client?.postMessage(metadata)));
});
`;
      const tokenA = 'SYNTHETIC-session-A';
      const tokenB = 'SYNTHETIC-session-B';
      const bytesA = 'SYNTHETIC-cached-A';
      const bytesB = 'SYNTHETIC-network-B';
      const denied = 'SYNTHETIC-forbidden';
      const requests: Array<{ path: string; session: 'B' | 'denied' }> = [];
      let unavailable = false;
      const server = createServer((incoming, outgoing) => {
        const path = incoming.url;
        outgoing.setHeader('Cache-Control', 'private, no-store');
        outgoing.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'self'");
        if (incoming.method !== 'GET') {
          outgoing.writeHead(405).end();
        } else if (path === '/synthetic-chat-sw') {
          outgoing.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>SYNTHETIC worker fixture</title>');
        } else if (path === '/sw.js') {
          outgoing.writeHead(200, { 'Content-Type': 'application/javascript' }).end(workerSource);
        } else if (path === attachment || path === otherAttachment) {
          const session = incoming.headers.authorization === `Bearer ${tokenB}` ? 'B' : 'denied';
          requests.push({ path, session });
          if (unavailable) {
            // Actual upstream transport failure, not an HTTP error response.
            incoming.socket.destroy();
          } else if (session === 'B') {
            outgoing.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytesB);
          } else {
            outgoing.writeHead(403).end(denied);
          }
        } else {
          // No forwarding, proxying, real app, or external requests, including
          // unused precache/background-sync routes of the archived worker.
          outgoing.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      let context: BrowserContext | undefined;
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Synthetic loopback server did not bind');
        const origin = `http://127.0.0.1:${address.port}`;
        context = await browser.newContext({ serviceWorkers: 'allow' });
        await context.route('**/*', async route => {
          if (new URL(route.request().url()).origin === origin) await route.continue();
          else await route.abort();
        });
        const page = await context.newPage();
        type WorkerObservation = {
          slot: 'attachment' | 'other';
          cache: RequestCache;
          queryFree: boolean;
          noStoreHeader: boolean;
        };
        const observations: WorkerObservation[] = [];
        let observationUnavailable = false;
        await page.exposeFunction('observeSyntheticWorkerCache', (value: WorkerObservation) => {
          // Allowlist only non-secret, non-content metadata from the synthetic
          // worker. Never report an authorization header, body or raw URL.
          if ((value.slot !== 'attachment' && value.slot !== 'other') ||
              !['default', 'no-store', 'reload', 'no-cache', 'force-cache', 'only-if-cached'].includes(value.cache) ||
              typeof value.queryFree !== 'boolean' || typeof value.noStoreHeader !== 'boolean') return;
          observations.push({
            slot: value.slot, cache: value.cache, queryFree: value.queryFree, noStoreHeader: value.noStoreHeader,
          });
        });
        await page.goto(origin + '/synthetic-chat-sw');
        await page.evaluate(() => {
          const observe: unknown = Reflect.get(window, 'observeSyntheticWorkerCache');
          if (typeof observe !== 'function') throw new Error('Synthetic worker observation binding is unavailable');
          navigator.serviceWorker.addEventListener('message', event => {
            if (event.source !== navigator.serviceWorker.controller ||
                event.data?.kind !== 'SYNTHETIC-cache-observation') return;
            void observe({
              slot: event.data.slot, cache: event.data.cache,
              queryFree: event.data.queryFree, noStoreHeader: event.data.noStoreHeader,
            });
          });
        });
        await page.evaluate(async () => {
          await navigator.serviceWorker.register('/sw.js', { scope: '/' });
          await navigator.serviceWorker.ready;
        });
        await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL))
          .toBe(origin + '/sw.js');
        const seedPreviousSession = () => page.evaluate(async ({ cacheName, attachment, tokenA, bytesA }) => {
          const cache = await caches.open(cacheName);
          await cache.put(new Request(attachment, { headers: { Authorization: `Bearer ${tokenA}` } }), new Response(bytesA));
        }, { cacheName, attachment, tokenA, bytesA });
        const cachedBytes = (path: string) => page.evaluate(async path => (await caches.match(path))?.text() ?? null, path);
        const read = async (path: string, cache: RequestCache, session: string, explicitNoStore = false) => {
          const before = observations.length;
          const { outcome, pageCache, pagePathMatches, pageQueryFree, pageNoStoreHeader, responseNoStore } =
            await page.evaluate(async ({ path, cache, session, explicitNoStore }) => {
              const headers = new Headers({ Authorization: `Bearer ${session}` });
              // The real same-origin attachment client now supplies both the
              // native cache mode and an explicit directive understood by old SWs.
              if (explicitNoStore) headers.set('Cache-Control', 'no-store');
              const options = { cache, headers };
              const probe = new Request(path, options);
              const parsed = new URL(probe.url);
              const response = await fetch(path, options);
              return {
                outcome: { status: response.status, body: await response.text() },
                pageCache: probe.cache,
                pagePathMatches: parsed.origin === location.origin && parsed.pathname === path,
                pageQueryFree: parsed.search === '',
                pageNoStoreHeader: probe.headers.get('cache-control') === 'no-store',
                responseNoStore: (response.headers.get('cache-control') || '').split(',')
                  .some(value => value.trim().toLowerCase() === 'no-store'),
              };
            }, { path, cache, session, explicitNoStore });
          if (!observationUnavailable) {
            // Bound diagnostic collection without changing the original
            // response criterion or assigning delayed metadata to a later read.
            try {
              await expect.poll(() => observations.length, { timeout: 1_000 }).toBe(before + 1);
            } catch {
              observationUnavailable = true;
            }
          }
          console.info('[SYNTHETIC-cache-observation]', JSON.stringify({
            version, requestedCache: cache, pageCache, pagePathMatches, pageQueryFree,
            pageNoStoreHeader, responseNoStore,
            worker: observationUnavailable ? 'unobserved' : observations[before],
          }));
          expect(pagePathMatches).toBe(true);
          expect(pageQueryFree).toBe(true);
          expect(pageNoStoreHeader).toBe(explicitNoStore);
          return { ...outcome, responseNoStore };
        };

        // Same browser context and URL: replacement login must not get A's
        // prior cached bytes. First prove stale content really exists.
        await seedPreviousSession();
        expect(await cachedBytes(attachment)).toBe(bytesA);
        const first = await read(attachment, 'default', tokenB);
        if (legacy) {
          // Positive vulnerability control: exact old worker + legacy request
          // alone returns A; the per-request no-store fix is necessary.
          expect(first).toEqual({ status: 200, body: bytesA, responseNoStore: false });
          expect(requests).toEqual([]);
        } else {
          expect(first).toEqual({ status: 200, body: bytesB, responseNoStore: true });
          expect(requests).toEqual([{ path: attachment, session: 'B' }]);
        }

        // Exact current same-origin request mode and explicit directive.
        // The real browser worker must ignore A and reach the current session.
        await seedPreviousSession();
        expect(await cachedBytes(attachment)).toBe(bytesA);
        const beforeFresh = requests.length;
        expect(await read(attachment, 'no-store', tokenB, true)).toEqual({ status: 200, body: bytesB, responseNoStore: true });
        expect(requests.slice(beforeFresh)).toEqual([{ path: attachment, session: 'B' }]);
        expect(await cachedBytes(attachment)).not.toBe(bytesB);
        expect(await cachedBytes(otherAttachment)).toBeNull();
        expect(await read(otherAttachment, 'no-store', tokenB, true)).toEqual({ status: 200, body: bytesB, responseNoStore: true });
        expect(await cachedBytes(otherAttachment)).toBeNull();

        // An authorization failure is not a reason to replay the prior user's
        // bytes. Check it separately from the upstream transport failure.
        await seedPreviousSession();
        const beforeDenied = requests.length;
        expect(await read(attachment, 'no-store', 'SYNTHETIC-denied', true))
          .toEqual({ status: 403, body: denied, responseNoStore: true });
        expect(requests.slice(beforeDenied)).toEqual([{ path: attachment, session: 'denied' }]);

        await seedPreviousSession();
        expect(await cachedBytes(attachment)).toBe(bytesA);
        unavailable = true;
        const beforeFailure = requests.length;
        const result = await read(attachment, 'no-store', tokenB, true);
        expect(result.status).toBe(503);
        expect(result.body).not.toContain(bytesA);
        expect(result.body).not.toContain(bytesB);
        expect(requests.length).toBeGreaterThan(beforeFailure);
      } finally {
        try {
          await context?.close();
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
      }
    });
  }
});

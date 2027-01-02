/**
 * Real controlled service-worker/Cache Storage transport probe for EMR.
 * No clinic app, database, real user or network endpoint. Serves the exact archived
 * worker and lock-installed browser Axios on a disposable loopback
 * server. The first case uses the same pure request config as production useEMR;
 * the second is an independent same-origin explicit directive control. This is
 * transport evidence, not a mount of useEMR or a backend RBAC test.
 */
import { expect, test, type BrowserContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { buildEMRReadRequestConfig } from '../../src/api/emrReadConfig';

test.describe.configure({ retries: 0 });
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

const recordPath = '/api/v1/v2/emr/501';
const harmlessPath = '/api/v1/synthetic-worker-control';
const formerText = 'SYNTHETIC-previous-EMR';
const currentText = 'SYNTHETIC-current-EMR';
const tokenA = 'SYNTHETIC-session-A';
const tokenB = 'SYNTHETIC-session-B';
const record = (text: string, rowVersion: number) => ({
  id: 901, visit_id: 501, patient_id: 101, version: 1, row_version: rowVersion,
  status: 'draft', data: { complaints: text, specialty: 'therapy' },
});
type Observation = { cache: RequestCache; noStoreHeader: boolean };

for (const explicitControl of [false, true]) {
  test(`EMR controlled worker rejects previous-login bytes after denial and upstream failure (${explicitControl ? 'explicit directive control' : 'production EMR read config'})`, async ({ browser }) => {
    const archivedWorker = readFileSync(new URL('./chat-attachment-legacy-sw.js.txt', import.meta.url));
    // Exact deployed-before-fix worker tested in the original RED and shared
    // with the chat regression; do not let later worker routing fix this case.
    const blob = createHash('sha1').update(`blob ${archivedWorker.length}\0`).update(archivedWorker).digest('hex');
    expect(blob).toBe('43cb7b679694396dd3f4bc74b8d795b4c23468d9');
    const workerTemplate = archivedWorker.toString('utf8');
    const axiosScript = readFileSync(new URL('../../node_modules/axios/dist/axios.min.js', import.meta.url));
    const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')) as {
      packages: Record<string, { version: string }>;
    };
    const expectedAxiosVersion = lock.packages['node_modules/axios'].version;
    const build = `SYNTHETIC-EMR-${explicitControl ? 'header' : 'mode'}`;
    const cacheName = `clinic-dynamic-${build}`;
    // Passive observation only. No fetch, respondWith, cache access, or
    // request mutation in this listener; the real handlers are unchanged.
    const workerSource = workerTemplate.replaceAll('__SW_BUILD_VERSION__', build) + `
self.addEventListener('fetch', event => {
  const path = new URL(event.request.url).pathname;
  if (event.request.method !== 'GET' || path !== ${JSON.stringify(recordPath)}) return;
  const metadata = {
    kind: 'SYNTHETIC-EMR-worker-observation',
    cache: event.request.cache,
    noStoreHeader: (event.request.headers.get('cache-control') || '').split(',')
      .some(value => value.trim().toLowerCase() === 'no-store')
  };
  event.waitUntil(self.clients.get(event.clientId).then(client => client?.postMessage(metadata)));
});
`;
    type Phase = 'deny' | 'unavailable' | 'allow';
    let phase: Phase = 'deny';
    const requests: Array<{ phase: Phase; owner: 'B' | 'unexpected'; noStoreHeader: boolean }> = [];
    let harmlessAttempts = 0;
    let mutations = 0;
    const server = createServer((incoming, outgoing) => {
      // The worker and document cannot connect outside this origin. All
      // endpoints terminate here, and there is no forwarding or proxying.
      outgoing.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'self'");
      if (incoming.method !== 'GET') {
        mutations += 1;
        outgoing.writeHead(405).end();
        return;
      }
      if (incoming.url === '/synthetic-emr-sw') {
        outgoing.setHeader('Cache-Control', 'no-store');
        outgoing.writeHead(200, { 'Content-Type': 'text/html' })
          .end('<!doctype html><title>SYNTHETIC EMR transport</title><script src="/synthetic-axios.js"></script>');
      } else if (incoming.url === '/synthetic-axios.js') {
        outgoing.setHeader('Cache-Control', 'no-store');
        outgoing.writeHead(200, { 'Content-Type': 'application/javascript' }).end(axiosScript);
      } else if (incoming.url === '/sw.js') {
        outgoing.setHeader('Cache-Control', 'no-store');
        outgoing.writeHead(200, { 'Content-Type': 'application/javascript' }).end(workerSource);
      } else if (incoming.url === harmlessPath) {
        harmlessAttempts += 1;
        incoming.socket.destroy();
      } else if (incoming.url === recordPath) {
        const owner = incoming.headers.authorization === `Bearer ${tokenB}` ? 'B' : 'unexpected';
        const noStoreHeader = (incoming.headers['cache-control'] || '').split(',')
          .some(value => value.trim().toLowerCase() === 'no-store');
        requests.push({ phase, owner, noStoreHeader });
        // Exact b809 EMR GET does not define a blanket response no-store
        // contract. Deliberately omit it here: avoid accidentally evicting
        // the seeded A entry and masking a deficient request-side guard.
        if (phase === 'unavailable') incoming.socket.destroy();
        else if (phase === 'deny' || owner !== 'B') {
          outgoing.writeHead(403, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ detail: 'SYNTHETIC forbidden' }));
        } else {
          outgoing.writeHead(200, { 'Content-Type': 'application/json' })
            .end(JSON.stringify(record(currentText, 6)));
        }
      } else outgoing.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    let context: BrowserContext | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Synthetic loopback server unavailable');
      const origin = `http://127.0.0.1:${address.port}`;
      context = await browser.newContext({ serviceWorkers: 'allow' });
      await context.route('**/*', async route => {
        const req = route.request();
        if (new URL(req.url()).origin === origin && req.method() === 'GET') await route.continue();
        else await route.abort();
      });
      const page = await context.newPage();
      await page.goto(origin + '/synthetic-emr-sw');
      expect(await page.evaluate(() => Reflect.get(window, 'axios')?.VERSION)).toBe(expectedAxiosVersion);
      const observations: Observation[] = [];
      await page.exposeFunction('observeSyntheticEmrWorker', (value: Observation) => {
        if (['default', 'no-store', 'reload', 'no-cache', 'force-cache', 'only-if-cached'].includes(value.cache)
            && typeof value.noStoreHeader === 'boolean') observations.push(value);
      });
      await page.evaluate(async () => {
        navigator.serviceWorker.addEventListener('message', event => {
          if (event.source !== navigator.serviceWorker.controller ||
              event.data?.kind !== 'SYNTHETIC-EMR-worker-observation') return;
          const observe: unknown = Reflect.get(window, 'observeSyntheticEmrWorker');
          if (typeof observe === 'function') void observe({
            cache: event.data.cache, noStoreHeader: event.data.noStoreHeader,
          });
        });
        await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        await navigator.serviceWorker.ready;
      });
      await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL))
        .toBe(origin + '/sw.js');

      // Positive harness control: actual Cache Storage fallback is active for
      // an unrelated, harmless non-sensitive path when its network fails.
      await page.evaluate(async ({ name, path }) => {
        await (await caches.open(name)).put(path, new Response('SYNTHETIC-harmless-cache'));
      }, { name: cacheName, path: harmlessPath });
      const harmless = await page.evaluate(async path => {
        const response = await fetch(path);
        return { status: response.status, body: await response.text() };
      }, harmlessPath);
      expect(harmless).toEqual({ status: 200, body: 'SYNTHETIC-harmless-cache' });
      expect(harmlessAttempts).toBeGreaterThan(0);

      const staleRecord = record(formerText, 5);
      await page.evaluate(async ({ name, path, session, data }) => {
        const cache = await caches.open(name);
        await cache.put(new Request(path, { headers: { Authorization: `Bearer ${session}` } }),
          new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));
      }, { name: cacheName, path: recordPath, session: tokenA, data: staleRecord });
      const cachedRecord = () => page.evaluate(async path => {
        const cached = await caches.match(path);
        return cached ? await cached.json() : null;
      }, recordPath);
      expect(await cachedRecord()).toEqual(staleRecord);

      // Exercise the exact production helper used by useEMR, not a manually
      // repaired fixture. Keep the independent explicitly configured positive
      // control so a transport failure can be distinguished from wiring.
      const config = explicitControl ? {
        adapter: 'fetch', fetchOptions: { cache: 'no-store' as const },
        expectedAuthSessionGeneration: 20, silent: true,
        headers: { 'Cache-Control': 'no-store' },
        validateStatus: (status: number) => status === 404 || (status >= 200 && status < 300),
      } : buildEMRReadRequestConfig(20, () => origin + recordPath, origin);
      const { validateStatus, ...transportConfig } = config;
      // Functions do not serialize through Playwright; preserve the actual
      // helper's complete HTTP-status predicate over the protocol range.
      const acceptedStatuses = Array.from({ length: 500 }, (_, index) => index + 100).filter(validateStatus);
      expect(transportConfig.headers).toEqual({ 'Cache-Control': 'no-store' });
      expect(transportConfig.expectedAuthSessionGeneration).toBe(20);
      const read = () => page.evaluate(async ({ path, session, transportConfig, acceptedStatuses }) => {
        // Real lock-installed browser axios; synthetic credentials only.
        // The application interceptor itself is separately covered by the
        // useEMR context/session tests (not mounted in this transport probe).
        const axios = Reflect.get(window, 'axios') as {
          get: (url: string, config: {
            adapter: string; fetchOptions: { cache: RequestCache }; headers: Record<string, string>;
            validateStatus: (status: number) => boolean;
          }) => Promise<{ status: number; data: unknown }>;
        };
        const headers = { ...transportConfig.headers, Authorization: `Bearer ${session}` };
        try {
          const response = await axios.get(path, {
            ...transportConfig, headers, validateStatus: status => acceptedStatuses.includes(status),
          });
          return { status: response.status, data: response.data };
        } catch (error) {
          const response = (error as { response?: { status: number; data: unknown } }).response;
          if (!response) throw new Error('Synthetic worker must return an HTTP response, not an unclassified transport error');
          return { status: response.status, data: response.data };
        }
      }, { path: recordPath, session: tokenB, transportConfig, acceptedStatuses });

      expect(await read()).toEqual({ status: 403, data: { detail: 'SYNTHETIC forbidden' } });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ owner: 'B', phase: 'deny' });
      expect(requests[0].noStoreHeader).toBe(true);
      // Do not force a stale entry to remain: a future safe worker may
      // evict it on denial. It was proven present before the denial above.
      const beforeUnavailable = requests.length;
      phase = 'unavailable';
      const unavailable = await read();
      console.info('[SYNTHETIC-EMR-worker-observation]', JSON.stringify({ explicitControl, observations }));
      expect(requests.length).toBeGreaterThan(beforeUnavailable);
      expect(unavailable.status).toBe(503);
      expect(JSON.stringify(unavailable.data)).not.toContain(formerText);
      expect(JSON.stringify(unavailable.data)).not.toContain(currentText);

      // Authoritative network access returning to B must remain usable,
      // but its fresh data must not populate Cache Storage either.
      phase = 'allow';
      expect(await read()).toEqual({ status: 200, data: record(currentText, 6) });
      expect(await cachedRecord()).not.toEqual(record(currentText, 6));
      expect(requests.every(request => request.owner === 'B')).toBe(true);
      expect(requests.every(request => request.noStoreHeader)).toBe(true);
      expect(mutations).toBe(0);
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

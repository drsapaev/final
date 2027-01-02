/**
 * Synthetic browser coverage for #4745: a second doctor reopens the same
 * visit via the existing browser history without reloading the JS document.
 * Uses the existing Playwright split-origin frontend (:5199) and a fully
 * intercepted mock API (:5999). No backend, clinical write, or real login.
 * Service workers are intentionally blocked here; this proves app/session
 * ownership in the browser, not installed service-worker cache behavior.
 */
import { expect, test } from '@playwright/test';

// The Business group is informational in CI; this particular regression
// must expose a genuine first-attempt result in the log, not a retry pass.
test.describe.configure({ retries: 0 });
test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' });

const frontendOrigin = 'http://localhost:5199';
const mockApiOrigin = 'http://localhost:5999';
const target = '/doctor/dermatology?visitId=501&patientId=101';
const recordPath = '/api/v1/v2/emr/501';
const oldText = 'SYNTHETIC FORMER LOGIN COMPLAINT';
const currentText = 'SYNTHETIC CURRENT LOGIN COMPLAINT';

const doctor = (id: number) => ({
  id, username: `synthetic-doctor-${id}@example.invalid`,
  email: `synthetic-doctor-${id}@example.invalid`, full_name: `SYNTHETIC Doctor ${id}`,
  role: 'Doctor', specialty: 'dermatology', is_active: true, is_superuser: false,
});
const former = doctor(50);
const current = doctor(51);
const token = (profile: ReturnType<typeof doctor>) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: String(profile.id), user_id: profile.id, username: profile.username,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.synthetic`;
};
const formerToken = token(former);
const currentToken = token(current);

test('EMR same-visit reopen after another doctor signs in must read and honor current authorization', async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.addInitScript(({ profile, access }) => {
    // Initial synthetic session only. A second session must come from
    // LoginForm, not storage injection; document identity is asserted below.
    sessionStorage.setItem('auth_token', access);
    sessionStorage.setItem('refresh_token', access);
    sessionStorage.setItem('auth_profile', JSON.stringify(profile));
    sessionStorage.setItem('user', JSON.stringify(profile));
    localStorage.setItem('language', 'ru');
    localStorage.setItem('app_language', 'ru');
  }, { profile: former, access: formerToken });
  await page.routeWebSocket('**/*', ws => ws.close());

  const clinicalWrites: string[] = [];
  const reads: Array<{
    owner: 'former' | 'current' | 'unexpected';
    transport: string;
    phase: 'denied' | 'authorized';
  }> = [];
  const currentReadKinds = () => reads.filter(read => read.owner === 'current')
    .map(read => `${read.transport}:${read.phase}`).sort();
  let loginCount = 0;
  let currentAuthorized = false;
  let releaseDenied!: () => void;
  const waitForDenied = new Promise<void>(resolve => { releaseDenied = resolve; });
  let heldCurrentRead = false;
  const cors = {
    'access-control-allow-origin': frontendOrigin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type,x-csrf-token,x-request-id',
  };

  // One catch-all: only local frontend GET assets may leave this mock.
  // Unknown hosts and all non-mocked mutations are denied, including if
  // deployment configuration unexpectedly points at a real backend.
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const headers = await req.allHeaders();
    const auth = headers['authorization'];
    const owner = auth === `Bearer ${formerToken}` ? 'former'
      : auth === `Bearer ${currentToken}` ? 'current' : 'unexpected';
    const profile = owner === 'current' ? current : former;
    const respond = (body: unknown, status = 200) => route.fulfill({ status, headers: cors, json: body });

    const staticResource = ['document', 'script', 'stylesheet', 'font', 'image', 'manifest'].includes(req.resourceType());
    if (url.origin === frontendOrigin && !path.startsWith('/api/') && method === 'GET' && staticResource) {
      await route.continue();
      return;
    }
    if (url.origin !== mockApiOrigin || !path.startsWith('/api/v1/')) {
      await route.abort();
      return;
    }
    if (method === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: {
        ...cors,
        'access-control-allow-headers': headers['access-control-request-headers'] || cors['access-control-allow-headers'],
      } });
      return;
    }
    if (path.startsWith('/api/v1/v2/emr/') && method !== 'GET') {
      clinicalWrites.push(`${method} ${path}`);
      await respond({ detail: 'Synthetic test disallows clinical writes' }, 405);
      return;
    }
    if (method === 'POST' && path === '/api/v1/authentication/login') {
      loginCount += 1;
      const body = req.postDataJSON() as { username?: string; password?: string };
      if (body.username !== current.username || body.password !== 'SYNTHETIC_ONLY_PASSWORD') {
        await respond({ detail: 'Synthetic credentials rejected' }, 401);
        return;
      }
      await respond({ access_token: currentToken, refresh_token: currentToken, token_type: 'bearer', user: current });
      return;
    }
    if (method !== 'GET') {
      await route.abort();
      return;
    }
    if (path === '/api/v1/setup/status') { await respond({ initialized: true }); return; }
    if (path === '/api/v1/auth/csrf-token') { await respond({ csrf_token: 'SYNTHETIC-CSRF' }); return; }
    if (path === '/api/v1/auth/me') {
      await respond(owner === 'unexpected' ? { detail: 'Synthetic login required' } : profile,
        owner === 'unexpected' ? 401 : 200);
      return;
    }
    if (path === '/api/v1/doctor/my-info') {
      await respond({ doctor: { id: profile.id, specialty: 'dermatology' } }); return;
    }
    if (path === '/api/v1/registrar/queues/today') {
      // Same synthetic target is discoverable for both fixture logins.
      // Actual authorization is modeled only at the EMR record GET below.
      await respond({ queues: [{
        queue_id: 1, specialist_id: profile.id, specialist_name: profile.full_name,
        specialty: 'derma', cabinet: '12', entries: [{
          id: 1001, queue_entry_id: 1001, number: 1, visit_id: 501, patient_id: 101,
          patient_fio: 'SYNTHETIC EMR Patient', patient_name: 'SYNTHETIC EMR Patient',
          patient_birth_year: 1990, patient_phone: '',
          services: [{ id: 101, code: 'D001', name: 'SYNTHETIC Service', price: 100 }],
          cost: 100, total_amount: 100, payment_status: 'paid', payment_type: 'cash',
          canonical_status: 'queued', status: 'queued', queue_position: 1,
          queue_tag: 'derma', appointment_date: '2026-08-29', appointment_time: '10:00',
          created_at: '2026-08-29T09:00:00+05:00', doctor_id: profile.id,
          doctor_name: profile.full_name, department: 'derma', available_actions: ['in_cabinet', 'complete'],
          can_start_visit: true, record_kind: 'appointment', source_kind: 'manual',
        }],
        stats: { total: 1, waiting: 1, called: 0, served: 0, online_entries: 0 },
        opened_at: '2026-08-29T09:00:00+05:00',
      }], total_queues: 1, date: '2026-08-29', timezone: 'Asia/Tashkent' }); return;
    }
    if (path === '/api/v1/registrar/services') { await respond({ services_by_group: {} }); return; }
    if (path === recordPath) {
      // The no-appointment-ID dermatology fixture has two independent
      // consumers of this path: parent visit-status via default XHR and
      // useEMR's network-only fetch adapter. Attribute both to the phase.
      reads.push({ owner, transport: req.resourceType(),
        phase: owner === 'current' && !currentAuthorized ? 'denied' : 'authorized' });
      if (owner === 'unexpected') { await respond({ detail: 'Unexpected synthetic login' }, 403); return; }
      if (owner === 'current' && !currentAuthorized) {
        heldCurrentRead = true;
        await waitForDenied;
        await respond({ detail: 'SYNTHETIC current doctor denied' }, 403);
        return;
      }
      await respond({
        id: 901, patient_id: 101, visit_id: 501, version: 1,
        row_version: owner === 'former' ? 5 : 6, status: 'in_progress',
        data: { specialty: 'dermatology', complaints: owner === 'former' ? oldText : currentText },
      });
      return;
    }
    if (path === `${recordPath}/workspace`) {
      await respond({
        patient: { id: 101, full_name: 'SYNTHETIC EMR Patient', birth_date: '1990-02-12',
          legacy_allergies: null, legacy_conditions: null },
        visit: { id: 501, date: '2026-08-29', status: 'open' },
        allergy_state: 'not_checked', clinical_entries: [], history: [], has_more_history: false,
      }); return;
    }
    if (path === `${recordPath}/workspace/labs`) {
      await respond({ orders: [], unlinked_reports: [], executions: [], invoices: [] }); return;
    }
    if (path === `${recordPath}/workspace/prescription`) { await respond(null); return; }
    if (path === '/api/v1/derma/examinations' || path === '/api/v1/derma/procedures') {
      await respond({ items: [], total: 0, page: 1, size: 20, pages: 0 }); return;
    }
    if (path === '/api/v1/notifications/history/stats') { await respond({ recent_activity: [] }); return; }
    // Same inert GET fallback as the existing synthetic EMR visual fixture.
    await respond({ success: true });
  });

  const editor = page.locator('.emr-v2-container');
  const complaint = editor.getByRole('textbox', { name: 'Жалобы', exact: true });
  const visibleFormerComplaint = async () => page.evaluate(text =>
    Array.from(document.querySelectorAll('textarea')).some(input => input.value.includes(text)), oldText);

  try {
    await page.goto(frontendOrigin + target);
    await expect(complaint).toHaveValue(oldText);
    await expect(complaint).toBeEnabled();
    expect(reads.some(read => read.owner === 'former')).toBe(true);
    const documentStartedAt = await page.evaluate(() => performance.timeOrigin);

    // Use the actual HeaderNew logout, and LoginForm's ordinary submit.
    await page.getByRole('button', { name: /Профиль пользователя/ }).click();
    await page.locator('#logout-header-btn').click();
    await expect(page).toHaveURL(/\/login(?:[?#].*)?$/);
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('auth_token'))).toBeNull();
    await expect.poll(visibleFormerComplaint).toBe(false);
    await page.locator('input[name="username"]').fill(current.username);
    await page.locator('input[type="password"]').fill('SYNTHETIC_ONLY_PASSWORD');
    await page.locator('form').filter({ has: page.locator('input[name="username"]') })
      .locator('button[type="submit"]').click();
    await expect(page).toHaveURL(/\/doctor\/dermatology(?:[?#].*)?$/);
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('auth_token'))).toBe(currentToken);
    expect(loginCount).toBe(1);

    // Browser Back reopens the original visit in the same SPA. A full page
    // reload would erase module history and make this regression ineffective.
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(frontendOrigin + target);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
    await expect.poll(() => heldCurrentRead).toBe(true);
    // On entry, both consumers must read for the replacement login while
    // authorization is still denied. No retry or duplicate editor read.
    await expect.poll(currentReadKinds).toEqual(['fetch:denied', 'xhr:denied']);
    await expect.poll(visibleFormerComplaint).toBe(false);
    releaseDenied();
    await expect(editor.getByRole('alert').filter({ hasText: 'Нет прав на сохранение этой EMR' })).toBeVisible();
    await expect(complaint).toBeDisabled();
    await expect(complaint).not.toHaveValue(oldText);

    // Only a subsequent explicit, authorized current-session GET restores
    // the current record. No clinical mutation is needed at any stage.
    currentAuthorized = true;
    const refresh = page.waitForResponse(response =>
      new URL(response.url()).pathname === recordPath && response.request().method() === 'GET'
      && response.request().resourceType() === 'fetch' && response.status() === 200);
    await editor.locator('.emr-v2-action-menu > summary').click();
    await editor.getByRole('button', { name: 'Обновить EMR', exact: true }).click();
    await refresh;
    await expect(complaint).toHaveValue(currentText);
    await expect(complaint).toBeEnabled();
    await expect(editor.getByRole('alert').filter({ hasText: 'Нет прав на сохранение этой EMR' })).toHaveCount(0);
    expect(reads.filter(read => read.owner === 'unexpected')).toHaveLength(0);
    expect(clinicalWrites).toEqual([]);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
    // Exactly two editor fetches (denial and explicit authorized recheck)
    // and the distinct, denied parent status XHR. An extra read from either
    // consumer still fails; do not accept three undifferentiated requests.
    expect(currentReadKinds()).toEqual(['fetch:authorized', 'fetch:denied', 'xhr:denied']);
  } finally {
    releaseDenied();
  }
});

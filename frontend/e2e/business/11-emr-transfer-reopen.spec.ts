/**
 * M13.10 synthetic browser regression: select a signed historical field in
 * the real workspace, save the current visit and reopen it through the queue.
 * All API responses (including the save ACK/readback) are in-memory fixtures.
 * No actual clinical service, authentication, database, or physician verdict.
 */
import { expect, test } from '@playwright/test';

test.describe.configure({ retries: 0 });
test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' });

const frontendOrigin = 'http://localhost:5199';
const mockApiOrigin = 'http://localhost:5999';
const targetUrl = '/doctor/dermatology?visitId=501&patientId=101&tab=visit';
const targetPath = '/api/v1/v2/emr/501';
const historyPath = targetPath + '/workspace/history/499/2';
const priorPlan = 'SYNTHETIC signed previous recommendations';
const currentPlan = 'SYNTHETIC independent current recommendations';
const fixtureDate = '2026-08-29';
const profile = {
  id: 50, doctor_id: 50, username: 'synthetic-doctor@example.invalid',
  email: 'synthetic-doctor@example.invalid', full_name: 'SYNTHETIC Doctor',
  role: 'Doctor', specialty: 'dermatology', is_active: true, is_superuser: false,
};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const access = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
  sub: String(profile.id), user_id: profile.id, username: profile.username,
  exp: Math.floor(Date.now() / 1000) + 3600,
})}.synthetic`;

const source = {
  id: 899, visit_id: 499, version: 2, visit_date: '2026-08-01',
  signed_at: '2026-08-01T10:00:00+05:00', status: 'signed',
  complaints: '', diagnosis: '', treatment: '', recommendations: priorPlan,
  vitals: {}, echo: {}, laboratory: [],
};
const selected = {
  field: 'recommendations', source_visit_id: 499, source_version: 2,
  source_document_id: 899, source_patient_id: 101, source_visit_date: source.visit_date,
  text: priorPlan, confirmed_current: false,
};
const canonical = { ...selected, transferred_by: profile.id, transferred_at: '2026-08-29T10:00:00+05:00' };

type SaveBody = {
  data: { recommendations?: string; follow_up?: { mode?: string; transferred_fields?: unknown[] }; [field: string]: unknown };
  expected_patient_id: number;
  row_version: number;
  client_session_id: string;
  is_draft: boolean;
};

test('transfers a signed prior plan as history, saves the current plan and reopens the same visit with provenance', async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  // Fix the clinic date, not the timers: the normal autosave still runs.
  await page.clock.setFixedTime(new Date('2026-08-29T12:00:00+05:00'));
  await page.addInitScript(({ syntheticProfile, syntheticAccess }) => {
    sessionStorage.setItem('auth_token', syntheticAccess);
    sessionStorage.setItem('refresh_token', syntheticAccess);
    sessionStorage.setItem('auth_profile', JSON.stringify(syntheticProfile));
    sessionStorage.setItem('user', JSON.stringify(syntheticProfile));
    localStorage.setItem('language', 'ru');
    localStorage.setItem('app_language', 'ru');
  }, { syntheticProfile: profile, syntheticAccess: access });
  await page.routeWebSocket('**/*', ws => ws.close());

  const writes: SaveBody[] = [];
  const unexpectedWrites: string[] = [];
  const historyReads: string[] = [];
  const unauthorized: string[] = [];
  const targetReads: string[] = [];
  let preferenceReads = 0;
  let reopening = false;
  let heldReopen = false;
  let releaseReopen!: () => void;
  const allowReopen = new Promise<void>(resolve => { releaseReopen = resolve; });
  let saved: { id: number; patient_id: number; visit_id: number; version: number; row_version: number;
    status: 'draft' | 'in_progress'; is_draft: boolean; data: SaveBody['data'] } = {
    id: 901, patient_id: 101, visit_id: 501, version: 1, row_version: 4,
    status: 'draft', is_draft: true, data: { specialty: 'dermatology', recommendations: '' },
  };
  const entry = {
    id: 1001, queue_entry_id: 1001, number: 1, visit_id: 501, patient_id: 101,
    patient_fio: 'SYNTHETIC EMR Patient', patient_name: 'SYNTHETIC EMR Patient',
    patient_birth_year: 1990, patient_phone: '', cost: 100, total_amount: 100,
    services: [{ id: 101, code: 'D001', name: 'SYNTHETIC Service', price: 100 }],
    payment_status: 'paid', payment_type: 'cash', canonical_status: 'in_progress', status: 'in_progress',
    queue_position: 1, queue_tag: 'derma', appointment_date: fixtureDate, appointment_time: '10:00',
    created_at: fixtureDate + 'T09:00:00+05:00', doctor_id: profile.doctor_id, doctor_name: profile.full_name,
    department: 'derma', available_actions: ['complete'], can_start_visit: false,
    record_kind: 'appointment', source_kind: 'manual',
  };
  const stats = { total: 1, waiting: 0, called: 0, served: 0, online_entries: 0 };
  const cors = {
    'access-control-allow-origin': frontendOrigin, 'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type,x-csrf-token,x-request-id',
  };

  // One owner-scoped catch-all; no request can reach an actual API. Only
  // loopback frontend static assets may continue, all other hosts are blocked.
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const headers = await req.allHeaders();
    const respond = (body: unknown, status = 200) => route.fulfill({ status, headers: cors, json: body });
    const staticResource = ['document', 'script', 'stylesheet', 'font', 'image', 'manifest'].includes(req.resourceType());
    if (url.origin === frontendOrigin && !path.startsWith('/api/') && method === 'GET' && staticResource) {
      await route.continue();
      return;
    }
    if (url.origin !== mockApiOrigin || !path.startsWith('/api/v1/')) { await route.abort(); return; }
    if (method === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: {
        ...cors, 'access-control-allow-headers': headers['access-control-request-headers'] || cors['access-control-allow-headers'],
      } });
      return;
    }
    if (path === '/api/v1/setup/status' && method === 'GET') { await respond({ initialized: true }); return; }
    if (path === '/api/v1/auth/csrf-token' && method === 'GET') { await respond({ csrf_token: 'SYNTHETIC-CSRF' }); return; }
    const protectedRead = path.startsWith('/api/v1/v2/emr/') || path === '/api/v1/auth/me'
      || path === '/api/v1/users/me/preferences'
      || path.startsWith('/api/v1/doctor/') || path.startsWith('/api/v1/registrar/');
    if ((protectedRead || method !== 'GET') && headers.authorization !== `Bearer ${access}`) {
      unauthorized.push(`${method} ${path}`);
      await respond({ detail: 'Synthetic login required' }, 403);
      return;
    }
    if (method === 'POST' && path === targetPath) {
      const body = req.postDataJSON() as SaveBody;
      writes.push(body);
      // Model the same-patient target CAS and canonical response only. A
      // mismatch is a failed mock write, never silently treated as success.
      if (body.expected_patient_id !== 101 || body.row_version !== saved.row_version
          || typeof body.is_draft !== 'boolean' || !body.client_session_id) {
        await respond({ detail: 'Synthetic target identity/version mismatch' }, 409);
        return;
      }
      const fields = body.data.follow_up?.transferred_fields;
      if (fields?.length && (fields.length !== 1
          || !fields.every(field => Object.entries(selected).every(([key, value]) =>
            (field as Record<string, unknown>)[key] === value)))) {
        await respond({ detail: 'Synthetic transferred field mismatch' }, 400);
        return;
      }
      const data = { ...body.data, ...(fields?.length ? {
        follow_up: { ...body.data.follow_up, transferred_fields: [canonical] },
      } : {}) };
      const nextStatus = body.is_draft ? saved.status : 'in_progress';
      saved = { ...saved, data, row_version: saved.row_version + 1,
        is_draft: nextStatus === 'draft', status: nextStatus };
      await respond(saved);
      return;
    }
    if (method !== 'GET') {
      unexpectedWrites.push(`${method} ${path}`);
      await respond({ detail: 'Synthetic test disallows other writes' }, 405);
      return;
    }
    if (path === '/api/v1/auth/me') { await respond(profile); return; }
    // A clean context defaults to light. Model the existing remote theme
    // instead of an invalid generic GET response that triggers a redundant
    // ThemeContext preference PUT. All preference mutations remain forbidden.
    if (path === '/api/v1/users/me/preferences') {
      preferenceReads += 1;
      await respond({ theme: 'light' }); return;
    }
    if (path === '/api/v1/doctor/my-info') {
      await respond({ doctor: { id: profile.doctor_id, specialty: 'dermatology' } }); return;
    }
    if (path === '/api/v1/registrar/queues/today') {
      await respond({ queues: [{
        queue_id: 1, specialist_id: profile.doctor_id, specialist_name: profile.full_name,
        specialty: 'derma', cabinet: '12', entries: [entry], stats, opened_at: fixtureDate + 'T09:00:00+05:00',
      }], total_queues: 1, date: fixtureDate, timezone: 'Asia/Tashkent' }); return;
    }
    if (path === '/api/v1/doctor/dermatology/queue/today') {
      await respond({ doctor: { id: profile.doctor_id }, date: fixtureDate, queue_exists: true, entries: [entry], stats }); return;
    }
    if (path === '/api/v1/registrar/services') { await respond({ services_by_group: {} }); return; }
    if (path === targetPath) {
      targetReads.push(`${reopening ? 'reopen' : 'initial'}:${req.resourceType()}`);
      if (reopening && req.resourceType() === 'fetch') {
        heldReopen = true;
        await allowReopen;
      }
      await respond(saved);
      return;
    }
    if (path === targetPath + '/workspace') {
      await respond({
        patient: { id: 101, full_name: 'SYNTHETIC EMR Patient', birth_date: '1990-02-12',
          legacy_allergies: null, legacy_conditions: null },
        visit: { id: 501, date: fixtureDate, status: 'open' }, allergy_state: 'not_checked',
        clinical_entries: [], history: [source], has_more_history: false,
      }); return;
    }
    if (path === historyPath) {
      historyReads.push(url.searchParams.get('patient_id') || '');
      await respond({ ...source, data: { specialty: 'dermatology', recommendations: priorPlan } }); return;
    }
    if (path === targetPath + '/workspace/labs') { await respond({ orders: [], unlinked_reports: [], executions: [], invoices: [] }); return; }
    if (path === targetPath + '/workspace/prescription') { await respond(null); return; }
    if (path === '/api/v1/derma/examinations' || path === '/api/v1/derma/procedures') {
      await respond({ items: [], total: 0, page: 1, size: 20, pages: 0 }); return;
    }
    if (path === '/api/v1/notifications/history/stats') { await respond({ recent_activity: [] }); return; }
    // Existing synthetic EMR harness's inert GET fallback; no forwarding.
    await respond({ success: true });
  });

  const editor = page.locator('.emr-v2-container');
  const recommendations = editor.locator('#emr-recommendations');
  const recommendationsToggle = editor.locator('[data-visit-section="recommendations"] .emr-section__header');
  const transferred = editor.locator('.emr-workspace-visit-section .emr-workspace-entry').filter({ hasText: priorPlan });
  const save = editor.getByRole('button', { name: 'Сохранить EMR', exact: true });
  async function openRecommendations() {
    await expect(recommendationsToggle).toBeVisible();
    if (await recommendationsToggle.getAttribute('aria-expanded') === 'false') await recommendationsToggle.click();
    await expect(recommendations).toBeVisible();
    await expect(recommendations).toBeEnabled();
  }
  async function assertTransfer() {
    await expect(transferred).toHaveCount(1);
    await expect(transferred).toBeVisible();
    await expect(transferred).toContainText('Визит №499 · 01.08.2026 · Версия 2');
    await expect(transferred).toContainText('Исторические сведения');
    await expect(transferred).not.toContainText('Актуальность подтверждена при переносе');
  }

  try {
    await page.goto(frontendOrigin + targetUrl);
    await openRecommendations();
    await expect(recommendations).toHaveValue('');
    await expect(transferred).toHaveCount(0);
    const documentStartedAt = await page.evaluate(() => performance.timeOrigin);
    const followUp = editor.getByRole('button', { name: 'Повторный', exact: true });
    await followUp.click();
    await expect(followUp).toHaveAttribute('aria-pressed', 'true');
    const history = editor.locator('.emr-workspace-history-details');
    await history.locator(':scope > summary').click();
    await history.getByRole('button', { name: 'Визит №499 · 01.08.2026', exact: true }).click();
    const historyDocument = history.locator('.emr-workspace-history-document');
    await expect(historyDocument.getByText(priorPlan, { exact: true })).toBeVisible();
    const choose = historyDocument.getByRole('checkbox', { name: 'Выбрать поле «Рекомендации»', exact: true });
    const confirm = historyDocument.getByRole('checkbox', { name: 'Актуальность выбранных сведений проверена сегодня', exact: true });
    const transfer = historyDocument.getByRole('button', { name: 'Перенести выбранное', exact: true });
    await expect(transfer).toBeDisabled();
    await choose.check();
    await expect(confirm).not.toBeChecked();
    await transfer.click();
    await assertTransfer();
    await expect(recommendations).toHaveValue('');
    await recommendations.fill(currentPlan);

    // The normal timer may save a draft before manual save; accept only
    // identity/version-correct mock writes and insist on an explicit non-draft
    // save carrying the exact independent current plan and historical field.
    await expect(save).toBeEnabled();
    const manualAck = page.waitForResponse(response =>
      new URL(response.url()).pathname === targetPath && response.request().method() === 'POST'
      && (response.request().postDataJSON() as SaveBody).is_draft === false && response.status() === 200);
    await save.click();
    await manualAck;
    await expect.poll(() => saved.status).toBe('in_progress');
    await expect(save).toBeDisabled();
    const manual = writes.filter(body => !body.is_draft);
    expect(manual).toHaveLength(1);
    expect(manual[0]!.data).toMatchObject({
      recommendations: currentPlan, follow_up: { mode: 'follow_up', transferred_fields: [selected] },
    });
    expect(writes.map(body => body.row_version)).toEqual(writes.map((_, index) => 4 + index));
    expect(writes.every(body => body.expected_patient_id === 101 && Boolean(body.client_session_id))).toBe(true);
    await assertTransfer();
    await expect(transferred).toContainText('Записал пользователь №50');
    await expect(recommendations).toHaveValue(currentPlan);

    const countBeforeLeave = writes.length;
    await page.locator('.mac-sidebar-nav').getByRole('button', { name: 'Очередь', exact: true }).click();
    await expect(editor).toHaveCount(0);
    const reopen = page.getByRole('button', { name: 'Открыть приём №1', exact: true });
    await expect(reopen).toBeVisible();
    reopening = true;
    await reopen.click();
    await expect.poll(() => heldReopen).toBe(true);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
    // No cached prior content should appear before the delayed fresh read.
    await expect(transferred).toHaveCount(0);
    const freshAck = page.waitForResponse(response =>
      new URL(response.url()).pathname === targetPath && response.request().method() === 'GET'
      && response.request().resourceType() === 'fetch' && response.status() === 200);
    releaseReopen();
    await freshAck;
    await openRecommendations();
    await expect(followUp).toHaveAttribute('aria-pressed', 'true');
    await assertTransfer();
    await expect(transferred).toContainText('Записал пользователь №50');
    await expect(recommendations).toHaveValue(currentPlan);
    await expect(save).toBeDisabled();
    expect(historyReads).toEqual(['101']);
    expect(targetReads).toContain('initial:fetch');
    expect(targetReads.filter(read => read === 'reopen:fetch')).toHaveLength(1);
    expect(writes).toHaveLength(countBeforeLeave);
    expect(preferenceReads).toBeGreaterThan(0);
    expect(unexpectedWrites).toEqual([]);
    expect(unauthorized).toEqual([]);
  } finally {
    releaseReopen();
  }
});

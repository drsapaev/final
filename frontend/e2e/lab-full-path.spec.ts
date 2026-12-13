// @ts-check
import { test, expect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

/**
 * Final gate remainder (codex-lab-workflow-hardening-plan, §Final gate
 * execution record): непрерывный сквозной mocked-путь ОДНОЙ спекой —
 * очередь -> создать -> заполнить -> сохранить -> preview -> утвердить ->
 * PDF-печать -> revise -> история.
 *
 * До этой спеки revise-контракт был покрыт только на API-уровне
 * (backend test_lab_reporting_api_flow), а на browser-уровне встречался
 * лишь mock-фикстурой available_actions:['revise','print']
 * (lab-preview-pdf.spec.ts). Здесь полный жизненный цикл одного бланка
 * проходит непрерывно в одном браузерном контексте: один пациент, один
 * созданный бланк #90, одна ревизия #91 — с серверным стейт-моком,
 * воспроизводящим контракты backend (статусы DRAFT -> IN_PROGRESS ->
 * FINALIZED -> PRINTED; revise -> новый DRAFT c supersedes_instance_id
 * и скопированными значениями; Idempotency-Key replay на CREATE).
 *
 * Self-contained: no backend, no credentials — every /api/v1/** call is
 * intercepted with page.route; the session is fabricated via sessionStorage
 * (auth_token + auth_profile, the RoleGuard sources).
 *
 * Контртракт finding 2 из Final gate execution record: спека НЕ читает
 * кастомные response-заголовки в page-JS (кросс-оригин VITE_API_BASE_URL
 * не экспонирует их без Access-Control-Expose-Headers) — все счётчики и
 * порядок вызовов фиксируются на Node-стороне (route-хендлеры +
 * page.on('request')).
 */

const LAB_PROFILE = {
  id: 7,
  username: 'lab_staff',
  full_name: 'Lab Staff',
  role: 'Lab',
  roles: ['Lab'],
};

// Minimal unsigned token shape: the UI only decodes claims client-side and
// every API call is mocked, so the signature is irrelevant here.
const FAKE_TOKEN = [
  'eyJhbGciOiJIUzI1NiJ9',
  'eyJzdWIiOiI3Iiwicm9sZSI6IkxhYiIsImV4cCI6OTk5OTk5OTk5OX0',
  'sig',
].join('.');

const TEMPLATE_SUMMARY = {
  id: 5,
  code: 'rule_demo',
  name: 'Rule Demo',
  family: 'chemistry',
  is_active: true,
  published_version_id: 51,
  draft_version_id: null,
  latest_version_id: 51,
};

const TEMPLATE_VERSION = {
  id: 51,
  template_id: 5,
  version_no: 1,
  status: 'PUBLISHED',
  available_actions: ['create_draft'],
  layout_preset: 'lab_table_classic_v1',
  page_settings: {},
  branding_overrides: {},
  signer_defaults: {},
  footer_notes: '',
  sections: [
    {
      id: 1,
      key: 's1',
      title: 'Раздел 1',
      sort_order: 10,
      section_style: {},
      fields: [
        {
          id: 1,
          field_key: 'wbc',
          label: 'Лейкоциты',
          value_type: 'text',
          unit: '',
          reference_mode: 'static_text',
          reference_text: '',
          required: false,
          sort_order: 10,
          reference_rule: null,
          visibility_rule: null,
          highlight_rule: null,
        },
      ],
    },
  ],
};

const TEMPLATE_DETAIL = {
  ...TEMPLATE_SUMMARY,
  versions: [TEMPLATE_VERSION],
};

// Незавершённое исследование прошлого дня без отчёта.
const QUEUE_ENTRY = {
  id: 'visit:703',
  appointment_id: 3,
  visit_id: 703,
  patient_id: 103,
  patient_fio: 'Пациент Без Бланка',
  work_date: '2026-09-25',
  status: 'pending',
  report_instance_id: null,
  services: [],
  service_codes: [],
  service_details: [],
};

const PATIENT_ID = 103;
const VISIT_ID = 703;
const CREATED_INSTANCE_ID = 90;
const REVISED_INSTANCE_ID = 91;

type InstanceStatus = 'DRAFT' | 'IN_PROGRESS' | 'FINALIZED' | 'PRINTED';

// Server-owned действия по статусу — контракт из backend
// test_lab_reporting_api_flow (available_actions — SSOT для UI).
function actionsForStatus(status: InstanceStatus): string[] {
  if (status === 'FINALIZED' || status === 'PRINTED') {
    return ['revise', 'print'];
  }
  return ['edit', 'save_draft', 'finalize', 'preview'];
}

// Полная запись бланка — форма ответа GET /lab/report-instances/{id}
// (INSTANCE_A из lab-dirty-guard.spec.ts + supersedes_instance_id).
function makeInstanceRecord(
  id: number,
  status: InstanceStatus,
  options: { wbcValue?: string; supersedesInstanceId?: number | null; createdAt: string } = {
    wbcValue: '',
    supersedesInstanceId: null,
    createdAt: '2026-09-26T08:00:00.000000+00:00',
  },
) {
  return {
    id,
    status,
    template_id: 5,
    patient_id: PATIENT_ID,
    visit_id: VISIT_ID,
    updated_at: options.createdAt,
    signer_snapshot: {},
    supersedes_instance_id: options.supersedesInstanceId ?? null,
    available_actions: actionsForStatus(status),
    critical_findings: [],
    patient_snapshot: { patient_id: PATIENT_ID, full_name: QUEUE_ENTRY.patient_fio },
    template: TEMPLATE_DETAIL,
    template_version: TEMPLATE_VERSION,
    sections: TEMPLATE_VERSION.sections.map((section) => ({
      ...section,
      fields: section.fields.map((field) => ({ ...field, value_text: options.wbcValue ?? '' })),
    })),
  };
}

// Summary-форма — ответ GET /lab/report-instances?patient_id=... (карточки
// истории) и ?limit=... (недавние бланки). Поля can_* — по контракту
// API-flow (DRAFT/IN_PROGRESS: edit+finalize; FINALIZED/PRINTED: revise+print).
function makeHistorySummary(record: ReturnType<typeof makeInstanceRecord>) {
  const editable = record.status === 'DRAFT' || record.status === 'IN_PROGRESS';
  return {
    id: record.id,
    patient_id: record.patient_id,
    visit_id: record.visit_id,
    template_id: record.template_id,
    template_version_id: TEMPLATE_VERSION.id,
    status: record.status,
    created_at: record.updated_at,
    finalized_at: record.status === 'FINALIZED' || record.status === 'PRINTED' ? record.updated_at : null,
    printed_at: record.status === 'PRINTED' ? record.updated_at : null,
    // LabReportInstanceSummaryOut: patient_snapshot присутствует в summary —
    // карточка истории показывает ФИО, а не «Пациент #NN».
    patient_snapshot: { patient_id: PATIENT_ID, full_name: QUEUE_ENTRY.patient_fio },
    template: { name: TEMPLATE_SUMMARY.name },
    flagged_findings_count: 0,
    critical_findings_count: 0,
    max_flag_severity: null,
    available_actions: actionsForStatus(record.status),
    can_edit: editable,
    can_save_draft: editable,
    can_mark_ready: false,
    can_finalize: editable,
    can_revise: !editable,
    can_print: !editable,
    can_preview: editable,
  };
}

function json(route: Route, payload: unknown, headers: Record<string, string> = {}) {
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers,
    body: JSON.stringify(payload),
  });
}

function syntheticPdf(route: Route, body: string, filename: string) {
  return route.fulfill({
    status: 200,
    contentType: 'application/pdf',
    headers: {
      'content-disposition': `inline; filename="${filename}"`,
      'cache-control': 'private, no-store',
    },
    body,
  });
}

interface LabApiCall {
  url: string;
  method: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Server state mock: бланк живёт в state.instances; каждая операция
// (bulk-values/finalize/mark-printed/revise) мутирует его по контракту
// backend-сервиса, поэтому UI-ре-гидрат ответами честен.
// ────────────────────────────────────────────────────────────────────────────
const state: {
  instances: Array<ReturnType<typeof makeInstanceRecord>>;
  nextInstanceId: number;
} = {
  instances: [],
  nextInstanceId: CREATED_INSTANCE_ID,
};

let labApiCalls: Array<LabApiCall> = [];

// Node-side счётчики (НЕ page-JS): кросс-оригин-безопасны.
let createPostCount = 0;
let createPayloads: Array<Record<string, unknown>> = [];
let createIdempotencyKeys: string[] = [];
let createReplayBodies = new Map<string, Record<string, unknown>>();
let bulkSavePostCount = 0;
let lastBulkSavePayload: Array<Record<string, unknown>> | null = null;
let lastBulkSaveQuery = '';
let previewGetCount = 0;
let finalizePostCount = 0;
let printLabResultsPostCount = 0;
// LABPRINT-FE-001 (audit 3886, round 14): тела POST /print/lab-results.
const printLabResultsBodies: Array<Record<string, unknown>> = [];
let pdfGetCount = 0;
let markPrintedPostCount = 0;
let revisePostCount = 0;
let revisePayload: Record<string, unknown> | null = null;
let historyPatientRequests: string[] = [];

function instanceById(id: number) {
  return state.instances.find((record) => record.id === id);
}

async function installSession(page: Page) {
  await page.addInitScript(({ token, profile }) => {
    window.sessionStorage.setItem('auth_token', token);
    window.sessionStorage.setItem('refresh_token', token);
    window.sessionStorage.setItem('auth_profile', JSON.stringify(profile));
    window.sessionStorage.setItem('user', JSON.stringify(profile));
    // Захват window.open: RETRO-3970-01 — приложение резервирует контекст
    // синхронным window.open('') в жесте и потом НАВИГИРУЕТ его на blob-URL.
    // Стаб возвращает управляемый контекст с location/opener/close (паттерн
    // lab-preview-pdf.spec.ts).
    const opened: string[] = [];
    (window as unknown as { __openedWindows: string[] }).__openedWindows = opened;
    window.open = ((_url?: string | URL) => {
      opened.push(_url == null || String(_url) === '' ? '' : String(_url));
      const stub = { opener: 'initiator' as unknown, close() {}, location: { href: '' } };
      return stub as unknown as Window;
    }) as typeof window.open;
  }, { token: FAKE_TOKEN, profile: LAB_PROFILE });
}

async function installApiMocks(page: Page) {
  // Полный лог вызовов /api/v1 (lab + print) — для ассертов ПОРЯДКА
  // операций (print -> pdf -> mark-printed). Route-хендлеры перехватывают
  // запрос до сети, поэтому счётчик считывает событие request (фиксирует
  // все вызовы, включая замокированные) — паттерн lab-preview-pdf.
  page.on('request', (request) => {
    const url = request.url();
    if (url.includes('/api/v1/lab/') || url.includes('/api/v1/print/')) {
      labApiCalls.push({ url, method: request.method() });
    }
  });

  // Generic fallback: any other API call succeeds empty instead of erroring.
  await page.route('**/api/v1/**', (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204 });
    return json(route, {});
  });

  await page.route('**/api/v1/setup/status**', (route) => json(route, { initialized: true }));

  // Очередь: после создания бланка точка входа пациента ссылается на него
  // (queue refresh после finalize/print получает консистентный read-model).
  await page.route('**/api/v1/lab/worklist/search', (route) => json(route, {
    entries: [
      {
        ...QUEUE_ENTRY,
        report_instance_id: state.instances.length > 0 ? state.instances[0].id : null,
      },
    ],
    total: 1,
    counts: { actionable: 1, today: 0, overdue: 0, awaiting_specimen: 0, in_review: 0, ready: 0 },
    next_cursor: null,
    date: '2026-09-26',
    timezone: 'Asia/Tashkent',
  }));

  await page.route('**/api/v1/lab/templates**', (route) => json(route, [TEMPLATE_SUMMARY]));
  await page.route('**/api/v1/lab/templates/5', (route) => json(route, TEMPLATE_DETAIL));

  await page.route('**/api/v1/lab/template-resolutions/resolve', (route) => json(route, {
    patient_id: PATIENT_ID,
    visit_id: VISIT_ID,
    resolution_mode: 'mapped',
    service_codes: [],
    service_names: [],
    matched_service_codes: [],
    unmapped_service_codes: [],
    default_template: TEMPLATE_SUMMARY,
    allowed_templates: [TEMPLATE_SUMMARY],
  }));

  // История пациента (patient_id=...) / недавние бланки (limit=...):
  // один endpoint, параметр различает сценарии (loadReportHistory /
  // loadRecentReports оба зовут listInstances).
  await page.route('**/api/v1/lab/report-instances?**', (route) => {
    const patientId = new URL(route.request().url()).searchParams.get('patient_id');
    if (patientId) historyPatientRequests.push(patientId);
    const summaries = state.instances
      .filter((record) => !patientId || record.patient_id === Number(patientId))
      .map(makeHistorySummary);
    return json(route, summaries);
  });

  // CREATE: Idempotency-Key replay-контракт (PR 3351 review round 9) —
  // повторный POST с тем же ключом получает сохранённый ответ.
  await page.route('**/api/v1/lab/report-instances', async (route) => {
    if (route.request().method() !== 'POST') {
      return json(route, []);
    }
    createPostCount += 1;
    const payload = route.request().postDataJSON() as Record<string, unknown>;
    createPayloads.push(payload);
    const idempotencyKey = route.request().headers()['idempotency-key'] || null;
    if (idempotencyKey) {
      createIdempotencyKeys.push(idempotencyKey);
      if (createReplayBodies.has(idempotencyKey)) {
        return json(route, createReplayBodies.get(idempotencyKey));
      }
    }
    const record = makeInstanceRecord(state.nextInstanceId, 'DRAFT', {
      wbcValue: '',
      supersedesInstanceId: null,
      createdAt: '2026-09-26T08:00:00.000000+00:00',
    });
    state.instances.push(record);
    state.nextInstanceId += 1;
    if (idempotencyKey) {
      createReplayBodies.set(idempotencyKey, record as unknown as Record<string, unknown>);
    }
    return json(route, record);
  });

  const instanceRoute = (id: number, handle: (route: Route, record: ReturnType<typeof makeInstanceRecord>) => Promise<unknown> | unknown) =>
    page.route(`**/api/v1/lab/report-instances/${id}`, async (route) => {
      const record = instanceById(id);
      if (!record) {
        return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
      }
      return (await handle(route, record)) as unknown as void;
    });

  await instanceRoute(CREATED_INSTANCE_ID, (route, record) => json(route, record));
  await instanceRoute(REVISED_INSTANCE_ID, (route, record) => json(route, record));

  // SAVE: bulk-values возвращает instance с СОХРАНЁННЫМИ значениями (реальный
  // backend-контракт — иначе честный ре-гидрат затирал бы draft) и меняет
  // статус DRAFT -> IN_PROGRESS.
  await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}/bulk-values**`, (route) => {
    bulkSavePostCount += 1;
    const items = (route.request().postDataJSON() as Array<{ field_key?: string; value_text?: string | null }>) || [];
    lastBulkSavePayload = items as Array<Record<string, unknown>>;
    lastBulkSaveQuery = new URL(route.request().url()).search;
    const record = instanceById(CREATED_INSTANCE_ID);
    if (!record) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
    }
    const updatedKeys: string[] = [];
    record.sections = record.sections.map((section) => ({
      ...section,
      fields: section.fields.map((field) => {
        const item = items.find((entry) => entry.field_key === field.field_key);
        if (!item) return field;
        updatedKeys.push(String(field.field_key));
        return { ...field, value_text: item.value_text ?? '' };
      }),
    }));
    if (record.status === 'DRAFT') record.status = 'IN_PROGRESS';
    record.available_actions = actionsForStatus(record.status);
    record.updated_at = '2026-09-26T08:05:00.000000+00:00';
    return json(route, { instance: record, updated_field_keys: updatedKeys });
  });

  // PR8: серверный preview-маршрут отдаёт синтетический PDF-блоб.
  await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}/preview`, (route) => {
    previewGetCount += 1;
    return syntheticPdf(route, '%PDF-synthetic-preview', `lab-report-${CREATED_INSTANCE_ID}-preview.pdf`);
  });

  await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}/finalize`, (route) => {
    finalizePostCount += 1;
    const record = instanceById(CREATED_INSTANCE_ID);
    if (!record) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
    }
    record.status = 'FINALIZED';
    record.available_actions = actionsForStatus(record.status);
    record.updated_at = '2026-09-26T08:10:00.000000+00:00';
    return json(route, record);
  });

  // Печать: прямой канал печати недоступен (нет принтера) — workbench
  // переходит на PDF-fallback (downloadPdf -> явный «Открыть PDF» -> mark-printed).
  // Этот канал проходит через НАСТОЯЩИЙ PDF-маршрут (тот же движок, что
  // чинил PR8 hotfix) и помечает бланк PRINTED.
  await page.route('**/api/v1/print/lab-results', (route) => {
    printLabResultsPostCount += 1;
    // LABPRINT-FE-001 (audit 3886, round 14): фронт обязан отправлять
    // ТОЛЬКО report_instance_id (+ опция принтера) — тело фиксируется
    // и ассертится ниже (фаза 7).
    printLabResultsBodies.push(route.request().postDataJSON());
    return json(route, { success: false, error: 'no printer attached (mocked)' });
  });

  await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}/pdf`, (route) => {
    pdfGetCount += 1;
    return syntheticPdf(route, '%PDF-synthetic-final', `lab-report-${CREATED_INSTANCE_ID}.pdf`);
  });

  await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}/mark-printed`, (route) => {
    markPrintedPostCount += 1;
    const record = instanceById(CREATED_INSTANCE_ID);
    if (!record) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
    }
    record.status = 'PRINTED';
    record.available_actions = actionsForStatus(record.status);
    record.updated_at = '2026-09-26T08:15:00.000000+00:00';
    return json(route, record);
  });

  // REVISE: создаёт НОВЫЙ бланк (старый остаётся в истории неизменным) со
  // скопированными значениями и supersedes_instance_id (контракт
  // service.revise: status DRAFT, supersedes_instance_id, values copied).
  await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}/revise`, (route) => {
    revisePostCount += 1;
    revisePayload = route.request().postDataJSON();
    const original = instanceById(CREATED_INSTANCE_ID);
    if (!original) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
    }
    const wbcValue = original.sections[0]?.fields[0]?.value_text ?? '';
    const revised = makeInstanceRecord(state.nextInstanceId, 'DRAFT', {
      wbcValue,
      supersedesInstanceId: CREATED_INSTANCE_ID,
      createdAt: '2026-09-26T08:20:00.000000+00:00',
    });
    state.instances.push(revised);
    state.nextInstanceId += 1;
    return json(route, revised);
  });

  await page.route('**/api/v1/lab/catalog/**', (route) => json(route, []));
}

function openedWindowsCount(page: Page) {
  return page.evaluate(() =>
    (window as unknown as { __openedWindows?: string[] }).__openedWindows?.length || 0);
}

test.describe('Lab full-path (final gate, mocked)', () => {
  test.use({ viewport: { width: 1440, height: 1100 } });

  test.beforeEach(async ({ page }) => {
    state.instances = [];
    state.nextInstanceId = CREATED_INSTANCE_ID;
    labApiCalls = [];
    createPostCount = 0;
    createPayloads = [];
    createIdempotencyKeys = [];
    createReplayBodies = new Map<string, Record<string, unknown>>();
    bulkSavePostCount = 0;
    lastBulkSavePayload = null;
    lastBulkSaveQuery = '';
    previewGetCount = 0;
    finalizePostCount = 0;
    printLabResultsPostCount = 0;
  printLabResultsBodies.length = 0;
    pdfGetCount = 0;
    markPrintedPostCount = 0;
    revisePostCount = 0;
    revisePayload = null;
    historyPatientRequests = [];
    await installSession(page);
    await installApiMocks(page);
  });

  test('opens an exact critical task even when it is outside the current open list', async ({ page }) => {
    const task = { state: 'needs_assignment', attempts: 1, available_actions: [],
      created_at: '2026-09-26T08:00:00Z', acknowledged_at: null };
    await page.route('**/api/v1/lab/critical-communications**', route => {
      const params = new URL(route.request().url()).searchParams;
      const beforeId = params.get('before_id');
      if (beforeId !== null) {
        expect(['9', '10']).toContain(beforeId);
        expect(params.get('limit')).toBe('1');
        expect(params.get('open_only')).toBe('false');
        return json(route, [{ ...task, id: 8, report_instance_id: 42 }]);
      }
      return json(route, [{ ...task, id: 100, report_instance_id: 69 }]);
    });

    await page.goto('/lab?tab=operations&communication_id=8');
    const operations = page.locator('#lab-panel-tabpanel-operations');
    const rows = operations.getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(/#42\b/);
    await expect(rows.first()).toHaveAttribute('aria-current', 'true');
    await expect(rows.nth(1)).toContainText(/#69\b/);

    await page.goto('/lab?tab=operations&communication_id=9');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(/#69\b/);
    await expect(operations.locator('[aria-current]')).toHaveCount(0);
  });

  for (const labels of [
    {
      language: 'uz-Cyrl',
      queueError: 'Лаборатория навбатини юклаб бўлмади. Уланишни текшириб, қайта уриниб кўринг.',
      retry: 'Қайта юклаш',
      dismiss: 'Билдиришномани ёпиш',
      saveDraft: 'Қораламани сақлаш',
    },
    {
      language: 'uz-Latn',
      queueError: 'Laboratoriya navbatini yuklab bo‘lmadi. Ulanishni tekshirib, qayta urinib ko‘ring.',
      retry: 'Qayta yuklash',
      dismiss: 'Bildirishnomani yopish',
      saveDraft: 'Qoralamani saqlash',
    },
  ]) {
    test(`recovers from a worklist network failure in ${labels.language}`, async ({ page }) => {
      state.instances.push(makeInstanceRecord(CREATED_INSTANCE_ID, 'IN_PROGRESS'));
      // eslint-disable-next-line no-restricted-properties -- Seed the language preference in the isolated browser.
      await page.addInitScript(language => localStorage.setItem('language', language), labels.language);
      let worklistAvailable = false;
      await page.route('**/api/v1/lab/worklist/search', route => (
        worklistAvailable ? route.fallback() : route.abort('internetdisconnected')
      ));

      await page.goto('/lab');
      await expect(page.getByText(labels.queueError, { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: labels.dismiss, exact: true })).toBeVisible();
      worklistAvailable = true;
      const retry = page.getByRole('button', { name: labels.retry, exact: true });
      await retry.focus();
      await expect(retry).toBeFocused();
      await page.keyboard.press('Enter');

      const order = page.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) });
      await expect(order).toBeVisible();
      await expect(page.getByText(labels.queueError, { exact: true })).toHaveCount(0);
      await order.click();
      await expect(page.getByRole('button', { name: labels.saveDraft, exact: true })).toBeVisible();
      expect(finalizePostCount).toBe(0);
    });
  }

  test('finds an older order through worklist search without paging through the list', async ({ page }) => {
    let requestedCursor = false;
    await page.route('**/api/v1/lab/worklist/search', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const body = route.request().postDataJSON();
      if (body.cursor) requestedCursor = true;
      const matching = body.q === QUEUE_ENTRY.patient_fio;
      return json(route, {
        entries: matching ? [QUEUE_ENTRY] : [{ ...QUEUE_ENTRY, id: 'visit:801', visit_id: 801, patient_id: 301, patient_fio: 'SYNTHETIC-FIRST-PAGE' }],
        total: matching ? 1 : 60,
        counts: { actionable: matching ? 1 : 60, today: 0, overdue: 0, awaiting_specimen: 0, in_review: 0, ready: 0 },
        next_cursor: matching ? null : 'next-worklist-page',
        date: '2026-09-26',
        timezone: 'Asia/Tashkent',
      });
    });
    const initialPage = page.waitForResponse((response) => response.url().endsWith('/lab/worklist/search')
      && response.request().method() === 'POST');
    await page.goto('/lab');
    await initialPage;
    await expect(page.getByRole('button', { name: /SYNTHETIC-FIRST-PAGE/ })).toBeVisible();
    const target = page.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) });
    await expect(target).toHaveCount(0);
    const request = page.waitForRequest((entry) => entry.method() === 'POST' && entry.url().endsWith('/lab/worklist/search')
      && entry.postDataJSON()?.q === QUEUE_ENTRY.patient_fio);
    await page.getByRole('searchbox', { name: 'Пациент, заказ, исследование или штрихкод' }).fill(QUEUE_ENTRY.patient_fio);
    expect((await request).method()).toBe('POST');
    await expect(target).toBeVisible();
    expect(requestedCursor).toBe(false);
  });

  test('records synthetic browser timings for a 602-order queue and 52-report history', async ({ page }) => {
    const firstPage = Array.from({ length: 8 }, (_, index) => ({
      ...QUEUE_ENTRY,
      id: `visit:${1000 + index}`,
      appointment_id: 1000 + index,
      visit_id: 1000 + index,
      patient_id: 2000 + index,
      patient_fio: `SYNTHETIC-LAB-QUEUE-${String(index).padStart(3, '0')}`,
    }));
    const target = {
      ...QUEUE_ENTRY,
      id: 'visit:1602',
      appointment_id: 1602,
      visit_id: 1602,
      patient_fio: 'SYNTHETIC-LAB-TARGET-602',
    };
    state.instances = Array.from({ length: 52 }, (_, index) => makeInstanceRecord(
      500 + index,
      'PRINTED',
      {
        wbcValue: String(index + 1),
        supersedesInstanceId: null,
        createdAt: `2026-10-${String((index % 28) + 1).padStart(2, '0')}T08:00:00.000000+00:00`,
      },
    ));
    let longHistoryResponseStartedAt: number | null = null;
    await page.route('**/api/v1/lab/report-instances?**', (route) => {
      const patientId = new URL(route.request().url()).searchParams.get('patient_id');
      if (patientId) historyPatientRequests.push(patientId);
      if (patientId && state.instances.length === 53) {
        longHistoryResponseStartedAt = performance.now();
      }
      const summaries = state.instances
        .filter((record) => !patientId || record.patient_id === Number(patientId))
        .map(makeHistorySummary);
      return json(route, summaries);
    });
    await page.route('**/api/v1/lab/worklist/search', (route) => {
      const request = route.request();
      if (request.method() !== 'POST') return route.fallback();
      const query = String(request.postDataJSON()?.q ?? '').trim();
      return json(route, {
        entries: query ? (query === target.patient_fio ? [target] : []) : firstPage,
        total: query ? (query === target.patient_fio ? 1 : 0) : 602,
        counts: { actionable: query ? 1 : 602, today: 0, overdue: 0, awaiting_specimen: 0, in_review: 0, ready: 0 },
        next_cursor: query ? null : 'synthetic-next-page',
        date: '2026-11-27',
        timezone: 'Asia/Tashkent',
      });
    });

    const timings: Record<string, number> = {};
    let started = performance.now();
    await page.goto('/lab');
    const firstRow = page.getByRole('button', { name: /SYNTHETIC-LAB-QUEUE-000/ });
    await expect(firstRow).toBeVisible();
    await expect(page.getByRole('button', { name: /SYNTHETIC-LAB-QUEUE-/ })).toHaveCount(8);
    timings.coldFirstVisiblePageMs = performance.now() - started;

    started = performance.now();
    await page.getByRole('searchbox').fill(target.patient_fio);
    const targetOrder = page.getByRole('button', { name: new RegExp(target.patient_fio) });
    await expect(targetOrder).toBeVisible();
    timings.searchToTargetMs = performance.now() - started;

    started = performance.now();
    await targetOrder.click();
    await expect(page.getByRole('button', { name: 'Создать отчёт' })).toBeVisible();
    timings.orderNavigationMs = performance.now() - started;

    started = performance.now();
    await page.getByRole('button', { name: 'Создать отчёт' }).click();
    const resultInput = page.getByLabel('Результат: Лейкоциты');
    await expect(resultInput).toBeVisible();
    timings.createToInputReadyMs = performance.now() - started;

    started = performance.now();
    await resultInput.fill('6.5');
    await expect(resultInput).toHaveValue('6.5');
    timings.inputToVisibleValueMs = performance.now() - started;

    const historyCards = page.getByRole('button', { name: /Отчёт Rule Demo,/ });
    await expect(historyCards).toHaveCount(53);
    expect(longHistoryResponseStartedAt).not.toBeNull();
    timings.history52ResponseToRenderMs = performance.now() - longHistoryResponseStartedAt!;

    // eslint-disable-next-line no-console -- The timing record is evidence emitted into the CI job log.
    console.log(`LAB_SYNTHETIC_PERFORMANCE ${JSON.stringify({
      workload: { renderedInitialRows: 8, totalOrders: 602, priorReports: 52 },
      timings: Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, Math.round(value * 100) / 100])),
      scope: 'mocked browser rendering and interaction only; server/database latency is recorded separately in the plan',
    })}`);
  });

  test('keeps the selected order visible across the wide and narrow workspace layouts', async ({ page }) => {
    await page.goto('/lab');
    await page.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) }).click();
    const report = page.locator('#lab-panel-tabpanel-reports');
    const queue = page.locator('#lab-panel-tabpanel-queue');
    await expect(report.getByRole('heading', { name: QUEUE_ENTRY.patient_fio })).toBeVisible();
    for (const width of [1920, 1280, 768, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(report).toBeVisible();
      if (width >= 1100) {
        await expect(queue).toBeVisible();
        const queueBox = await queue.boundingBox();
        const reportBox = await report.boundingBox();
        expect(queueBox).not.toBeNull();
        expect(reportBox).not.toBeNull();
        expect(queueBox!.x + queueBox!.width).toBeLessThanOrEqual(reportBox!.x + 1);
      } else {
        await expect(queue).toBeHidden();
        await expect(report.getByRole('button', { name: 'К рабочему списку' })).toBeVisible();
      }
    }
    const refreshed = page.waitForResponse((response) => response.url().endsWith('/lab/worklist/search')
      && response.request().method() === 'POST');
    await report.getByRole('button', { name: 'К рабочему списку' }).click();
    await refreshed;
    await expect(queue).toBeVisible();
    await expect(queue.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) })).toHaveAttribute('aria-current', 'true');
  });

  test('refreshes managed report holds after accepting its specimen and preserves draft edits', async ({ page }) => {
    const orderId = 501;
    await page.setViewportSize({ width: 1280, height: 800 });
    const specimenId = 701;
    const record = {
      ...makeInstanceRecord(CREATED_INSTANCE_ID, 'IN_PROGRESS', {
        wbcValue: 'SYNTHETIC initial', createdAt: '2026-09-26T08:00:00+00:00',
      }),
      order_id: orderId,
      managed_release: true,
      available_actions: ['edit', 'save_draft', 'preview', 'submit_review', 'record_qc'],
      workflow_events: [],
    };
    let accepted = false;
    let reportReads = 0;
    await page.route('**/api/v1/lab/worklist/search', (route) => json(route, {
      entries: [{ ...QUEUE_ENTRY, id: `order:${orderId}`, queue_number: 777, order_id: orderId, report_instance_id: record.id }],
      total: 1,
      counts: { actionable: 1, today: 0, overdue: 0, awaiting_specimen: 1, in_review: 0, ready: 0 },
      next_cursor: null,
      date: '2026-09-26',
      timezone: 'Asia/Tashkent',
    }));
    const specimen = () => ({
      id: specimenId,
      order_id: orderId,
      visit_id: VISIT_ID,
      barcode: 'SP-0123456789ABCDEF',
      material_code: 'blood',
      container_code: 'tube',
      status: accepted ? 'accepted' : 'received',
      revision: accepted ? 4 : 3,
      collected_at: null,
      received_at: null,
      accepted_at: null,
      latest_reason: null,
      parent_specimen_id: null,
      replaces_specimen_id: null,
      visit_service_ids: [],
      report_instance_ids: [CREATED_INSTANCE_ID],
      events: [],
      available_actions: accepted ? [] : ['accept'],
    });
    await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}`, (route) => {
      reportReads += 1;
      return json(route, { ...record, release_holds: accepted ? [] : ['specimen_not_accepted'] });
    });
    await page.route(`**/api/v1/lab/orders/${orderId}/specimens`, (route) => json(route, {
      items: [specimen()], data_status: 'known',
    }));
    await page.route(`**/api/v1/lab/specimens/${specimenId}/events`, (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ action: 'accept', expected_revision: 3 });
      accepted = true;
      return json(route, specimen());
    });

    await page.goto('/lab');
    await page.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) }).click();
    const report = page.locator('#lab-panel-tabpanel-reports');
    const releaseHold = report.getByText('Не все связанные пробы приняты');
    await expect(releaseHold).toBeVisible();
    const actionDock = report.locator('.lab-report-actions-dock');
    await expect(actionDock.getByRole('alert')).toContainText('Следующие шаги');
    const finalize = actionDock.getByRole('button', { name: 'Утвердить', exact: true });
    await expect(finalize).toBeDisabled();
    expect(await finalize.evaluate((button) => (button as HTMLButtonElement).style.boxShadow)).toBe('');
    const result = report.getByRole('textbox', { name: /Лейкоциты/ });
    // Disabled buttons ignore pointer events. Verify their bounds separately.
    await expect(finalize).toBeInViewport({ ratio: 1 });
    await expect(releaseHold).toBeInViewport({ ratio: 1 });
    // A wrapping list item can have empty space between its text fragments.
    for (const control of [actionDock.getByRole('alert'), result]) {
      await expect(control).toBeInViewport({ ratio: 1 });
      await expect.poll(() => control.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      })).toBe(true);
    }
    await result.fill('SYNTHETIC unsaved change');
    const acceptSpecimen = report.getByRole('button', { name: 'Принять пробу' });
    expect(await acceptSpecimen.evaluate((button) => (button as HTMLButtonElement).style.boxShadow)).toContain('0px 2px 8px');
    await acceptSpecimen.click();
    await expect(report.getByRole('button', { name: 'Принять пробу' })).toHaveCount(0);

    await expect(releaseHold).toHaveCount(0);
    await expect(result).toHaveValue('SYNTHETIC unsaved change');
    expect(reportReads).toBe(2);
    expect(bulkSavePostCount).toBe(0);
  });

  test('keeps five specimens compact and reveals the scanned specimen on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    const orderId = 502;
    const items = Array.from({ length: 5 }, (_, index) => ({
      id: 701 + index, order_id: orderId, visit_id: VISIT_ID, barcode: `SYNTHETIC-SP-${index}`,
      material_code: 'blood', container_code: 'tube', status: 'received', revision: 3,
      visit_service_ids: [], report_instance_ids: [CREATED_INSTANCE_ID], events: [], available_actions: ['accept'],
    }));
    const record = { ...makeInstanceRecord(CREATED_INSTANCE_ID, 'IN_PROGRESS'), order_id: orderId };
    state.instances.push(record);
    await page.route('**/api/v1/lab/worklist/search', (route) => json(route, {
      entries: [{ ...QUEUE_ENTRY, id: 'order:502', order_id: orderId, report_instance_id: record.id }],
      total: 1, counts: { actionable: 1 }, next_cursor: null, date: '2026-09-26', timezone: 'Asia/Tashkent',
    }));
    await page.route('**/api/v1/lab/orders/502/specimens', (route) => json(route, { items, data_status: 'known' }));
    await page.route('**/api/v1/lab/specimens/scan', (route) => json(route, items[4]));
    await page.goto('/lab');
    await page.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) }).click();
    const list = page.locator('.lab-specimen-list');
    await expect(list.locator('li > details[open]')).toHaveCount(1);
    await expect(list.locator('li > details > summary')).toHaveCount(5);
    expect(await list.evaluate((node) => node.clientHeight)).toBeLessThanOrEqual(210);
    const scan = page.getByRole('textbox', { name: 'Штрихкод пробы этого заказа' });
    await scan.fill(items[4].barcode);
    await scan.press('Enter');
    await expect(list.locator('.lab-specimen-selected button')).toBeInViewport();
    await expect(list.locator('.lab-specimen-selected')).toContainText(items[4].barcode);
    const field = page.locator('[data-lab-result-input]').first();
    await field.click();
    await expect(field).toBeFocused();
  });

  test('keeps identity and one save action available in a tall report with a critical finding', async ({ page }) => {
    const record = makeInstanceRecord(CREATED_INSTANCE_ID, 'IN_PROGRESS');
    const originalField = record.sections[0].fields[0];
    const fields = Array.from({ length: 32 }, (_, index) => ({
      ...originalField,
      id: index + 1,
      field_key: `synthetic_${index + 1}`,
      label: `SYNTHETIC-RESULT-${index + 1}`,
      value_type: 'numeric',
      value_text: index === 0 ? '24.0' : '4.2',
      sort_order: index + 1,
    }));
    record.sections = [{ ...record.sections[0], fields }];
    state.instances.push(record);
    await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}`, (route) => json(route, {
      ...record,
      critical_findings: [{
        section_key: record.sections[0].key,
        section_title: 'SYNTHETIC-SECTION',
        field_key: fields[0].field_key,
        label: fields[0].label,
        value_display: fields[0].value_text,
        unit: 'SYNTHETIC-UNIT',
        threshold_display: '> 12.0',
        resolved_flag: 'critical',
      }],
    }));

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/lab');
    const appFrame = page.locator('#main-content');
    await expect(appFrame).toHaveCSS('overflow', 'auto');
    await page.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) }).click();
    const report = page.getByRole('tabpanel', { name: /Результаты/ });
    const identity = report.getByRole('heading', { name: QUEUE_ENTRY.patient_fio });
    const critical = report.getByRole('alert').filter({ hasText: 'Критические показатели' });
    const save = report.getByRole('button', { name: 'Сохранить черновик', exact: true });
    const value = report.getByRole('textbox', { name: 'Результат: SYNTHETIC-RESULT-16' });
    const nextValue = report.getByRole('textbox', { name: 'Результат: SYNTHETIC-RESULT-17' });
    const isUnobscured = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    };

    await expect(critical).toBeVisible();
    await expect(critical).toContainText(
      /Критические показатели\s*\.\s*SYNTHETIC-RESULT-1\s*\.\s*SYNTHETIC-SECTION\s*\.\s*24\.0 SYNTHETIC-UNIT\s*\.\s*> 12\.0\s*\./,
    );
    await page.setViewportSize({ width: 375, height: 600 });
    await expect(appFrame).toHaveCSS('overflow', 'auto');

    for (const viewport of [
      { width: 375, height: 812 },
      { width: 375, height: 667 },
      { width: 768, height: 1024 },
      { width: 1280, height: 800 },
      { width: 1920, height: 1080 },
    ]) {
      await test.step(`critical report at ${viewport.width}px`, async () => {
        await page.setViewportSize(viewport);
        await expect(appFrame).toHaveCSS('overflow', 'clip');
        if (viewport.width === 375) {
          await expect(report.locator('.lab-order-identity')).toHaveCSS('position', 'static');
          await expect(report.locator('.lab-report-actions-dock')).toHaveCSS('position', 'static');
        }
        await critical.evaluate((element) => element.scrollIntoView({ block: 'center' }));
        await expect(critical).toBeInViewport({ ratio: 0.95 });
        await expect(critical).toContainText('SYNTHETIC-RESULT-1');
        await expect(critical).toContainText('24.0');
        expect(await critical.getByText('SYNTHETIC-RESULT-1', { exact: true }).evaluate(isUnobscured)).toBe(true);

        await value.evaluate((element) => element.scrollIntoView({ block: 'center' }));
        if (viewport.width > 600) await expect(identity).toBeInViewport({ ratio: 1 });
        await expect(save).toHaveCount(1);
        if (viewport.width > 600) {
          await expect(save).toBeInViewport({ ratio: 1 });
          expect(await save.evaluate(isUnobscured)).toBe(true);
        } else {
          await save.scrollIntoViewIfNeeded();
          await expect(save).toBeInViewport({ ratio: 1 });
          expect(await save.evaluate(isUnobscured)).toBe(true);
        }

        await value.focus();
        await page.keyboard.press('Enter');
        await expect(nextValue).toBeFocused();
        expect(await nextValue.evaluate(isUnobscured)).toBe(true);

        await nextValue.evaluate((element) => {
          const dock = element.closest('.lab-workspace-report')?.querySelector('.lab-report-actions-dock');
          const scroller = element.closest('.app-shell-grid');
          if (!dock || !scroller) throw new Error('Missing report dock or scroll container');
          scroller.scrollTop += element.getBoundingClientRect().top - dock.getBoundingClientRect().top - 8;
        });
        await value.focus();
        await page.keyboard.press('Enter');
        await expect(nextValue).toBeFocused();
        expect(await nextValue.evaluate(isUnobscured)).toBe(true);
        expect(finalizePostCount).toBe(0);
      });
    }

    await nextValue.fill('4.3');
    await save.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => bulkSavePostCount).toBeGreaterThan(0);
    expect(finalizePostCount).toBe(0);
  });

  test('keeps the latest draft and caret when a delayed autosave loses its connection', async ({ page }) => {
    await page.clock.install();
    state.instances.push(makeInstanceRecord(CREATED_INSTANCE_ID, 'DRAFT', {
      wbcValue: '4.2',
      supersedesInstanceId: null,
      createdAt: '2026-09-26T08:00:00.000000+00:00',
    }));
    let receivedAutosave = false;
    let disconnect!: () => void;
    const response = new Promise<void>((resolve) => { disconnect = resolve; });
    await page.route(`**/api/v1/lab/report-instances/${CREATED_INSTANCE_ID}/bulk-values**`, async (route) => {
      if (receivedAutosave) {
        await route.fallback();
        return;
      }
      receivedAutosave = true;
      await response;
      await route.abort('internetdisconnected');
    });

    await page.goto('/lab');
    await page.getByRole('button', { name: new RegExp(QUEUE_ENTRY.patient_fio) }).click();
    const report = page.getByRole('tabpanel', { name: /Результаты/ });
    const value = report.getByRole('textbox', { name: 'Результат: Лейкоциты' });
    const saveStatus = report.getByRole('status').filter({ hasText: /изменения|сохранен|сохранить/i });
    await expect(value).toHaveValue('4.2');
    try {
      await value.fill('6.1');
      await expect(saveStatus).toContainText(/несохранённые изменения/i);
      await page.clock.fastForward(31_000);
      await expect.poll(() => receivedAutosave).toBe(true);
      await value.fill('6.12');
      await value.press('ArrowLeft');
    } finally {
      disconnect();
    }

    await expect(saveStatus).toContainText('Не удалось сохранить');
    await expect(value).toHaveValue('6.12');
    await expect(value).toBeFocused();
    expect(await value.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(3);
    expect(bulkSavePostCount).toBe(0);
    await report.getByRole('button', { name: 'Повторить сохранение' }).click();
    await expect.poll(() => bulkSavePostCount).toBe(1);
    expect(lastBulkSavePayload).toEqual([expect.objectContaining({ field_key: 'wbc', value_text: '6.1' })]);
    await expect(saveStatus).toContainText(/несохранённые изменения/i);
    await expect(value).toHaveValue('6.12');
    await page.clock.fastForward(31_000);
    await expect(saveStatus).toContainText('Сохранено в');
    expect(bulkSavePostCount).toBe(2);
    expect(lastBulkSavePayload).toEqual([expect.objectContaining({ field_key: 'wbc', value_text: '6.12' })]);
    expect(finalizePostCount).toBe(0);
  });

  test('queue -> create -> fill -> save -> preview -> finalize -> print(PDF) -> revise -> history, one instance lineage', async ({ page }) => {
    // Все 3 tabpanel смонтированы постоянно (hidden-секции PR5), а панель
    // очереди рендерит свою копию истории (lqw-history-*) — скрытую при
    // активной вкладке отчётов. Статусные/исторические ассерты скоупятся
    // на reports-tabpanel: getByRole исключает скрытые узлы из a11y-дерева,
    // но getByText — нет (урок «stable hidden locator» из PR #3351).
    const reportsPanel = page.locator('#lab-panel-tabpanel-reports');

    // ── Фаза 1: очередь ───────────────────────────────────────────────────

    // Пациент без бланка — вход в путь через создание.
    await page.goto('/lab');
    const queueCard = page.getByRole('button', { name: /Пациент Без Бланка/ }).first();
    await expect(queueCard).toBeVisible();
    // Стабилизируем двойную загрузку (URL-sync перезапускает эффекты).
    await page.waitForTimeout(700);

    await queueCard.click();
    // Разрешение шаблонов визита завершено -> вкладка отчётов, режим создания.
    await expect(page.getByRole('button', { name: 'Создать отчёт' })).toBeVisible();

    // ── Фаза 2: создать ────────────────────────────────────────────────
    await page.getByRole('button', { name: 'Создать отчёт' }).click();
    await expect.poll(() => createPostCount).toBe(1);
    await reportsPanel.locator('.lab-order-identity-details > summary').click();
    await expect(reportsPanel.getByText(`Отчёт #${CREATED_INSTANCE_ID}`).first()).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get('instance')).toBe(String(CREATED_INSTANCE_ID));

    // Payload контракта CREATE: пациент/приём/визит/шаблон + Idempotency-Key
    // (PR 3351 review round 9 — exactly-once для неидемпотентного POST).
    expect(createPayloads[0]).toMatchObject({
      patient_id: PATIENT_ID,
      appointment_id: 3,
      visit_id: VISIT_ID,
      template_id: 5,
    });
    expect(createIdempotencyKeys).toHaveLength(1);
    expect(createIdempotencyKeys[0]).toBeTruthy();

    // Свежий бланк: черновик, редактор пуст и доступен.
    const fieldInput = page.getByLabel('Результат: Лейкоциты');
    await expect(fieldInput).toBeVisible();
    await expect(fieldInput).toHaveValue('');
    await expect(reportsPanel.getByText('Черновик').first()).toBeVisible();

    // ── Фаза 3: заполнить ──────────────────────────────────────────────
    await fieldInput.fill('6.5');
    await expect(fieldInput).toHaveValue('6.5');
    await expect(page.getByText(/несохранённые изменения/).first()).toBeVisible();

    // ── Фаза 4: сохранить ──────────────────────────────────────────────
    await page.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect.poll(() => bulkSavePostCount).toBe(1);
    // Optimistic locking: bulk-save несёт expected_updated_at (WF-06).
    expect(lastBulkSaveQuery).toContain('expected_updated_at=');
    // Сервер получает исходный текст и владеет типизацией результата.
    expect(lastBulkSavePayload).toEqual([{ field_key: 'wbc', value_text: '6.5', comment: null }]);
    // Статус DRAFT -> IN_PROGRESS; ре-гидрат ответом сохраняет значение.
    await expect(reportsPanel.getByText('Заполняется').first()).toBeVisible();
    await expect(fieldInput).toHaveValue('6.5');
    await expect(page.getByText(/несохранённые изменения/)).toHaveCount(0);
    // История пациента запрослена после создания и сохранения.
    expect(historyPatientRequests.length).toBeGreaterThanOrEqual(1);

    // ── Фаза 5: preview (PR8, до утверждения) ──────────────────────────
    await page.getByRole('button', { name: 'Предпросмотр PDF' }).click();
    await expect.poll(() => previewGetCount).toBe(1);
    await expect
      .poll(() => openedWindowsCount(page))
      .toBeGreaterThanOrEqual(1);
    // Preview не имеет серверных побочных эффектов (контракт PR8):
    // finalize / финальный /pdf / mark-printed не вызываются.
    expect(finalizePostCount).toBe(0);
    expect(pdfGetCount).toBe(0);
    expect(markPrintedPostCount).toBe(0);
    // Статус не изменился.
    await expect(reportsPanel.getByText('Заполняется').first()).toBeVisible();

    // ── Фаза 6: утвердить ──────────────────────────────────────────────
    await page.getByRole('button', { name: 'Утвердить' }).click();
    const finalizeDialog = page.getByRole('dialog');
    await expect(finalizeDialog).toBeVisible();
    await expect(finalizeDialog.getByRole('heading', { name: 'Утверждение отчёта' })).toBeVisible();
    // Подтверждение в диалоге (не путать с кнопкой actions bar).
    await finalizeDialog.getByRole('button', { name: 'Утвердить' }).click();
    await expect(finalizeDialog).toHaveCount(0);

    await expect.poll(() => finalizePostCount).toBe(1);
    // Бланк утверждён: статус, смена доступных действий.
    await expect(reportsPanel.getByText('Утверждён').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Сохранить черновик' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Предпросмотр PDF' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Исправленная версия/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Печать результата' })).toBeVisible();
    // Утверждение — тоже save-операция: persistDraft мог отправить
    // финальные значения, но финализация ровно одна.
    expect(revisePostCount).toBe(0);
    // История пациента обновилась после утверждения.
    await expect
      .poll(() => historyPatientRequests.filter((patientId) => patientId === String(PATIENT_ID)).length)
      .toBeGreaterThanOrEqual(2);

    // ── Фаза 7: печать (PDF-fallback) ──────────────────────────────────
    await page.setViewportSize({ width: 375, height: 812 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await expect(page.getByRole('button', { name: 'Печать результата' })).toBeVisible();
    await page.getByRole('button', { name: 'Печать результата' }).click();
    // Прямой канал печати отвергнут (явный success:false) -> PDF-маршрут
    // -> blob-вкладка. LABPRINT-FE-002 (audit 3886, round 14): открытая
    // PDF-вкладка — НЕ физическая печать; mark-printed выполняется только
    // по явному подтверждению оператора (кнопка в inline Alert).
    await expect.poll(() => printLabResultsPostCount).toBe(1);
    // LABPRINT-FE-001: тело запроса — только report_instance_id.
    expect(printLabResultsBodies[0]).toEqual({ report_instance_id: CREATED_INSTANCE_ID });
    await expect.poll(() => pdfGetCount).toBe(1);
    // RETRO-3970-01: подготовленный PDF вкладку сам не открывает — нужен
    // явный второй клик «Открыть PDF для печати» (новая user activation),
    // и только тогда появляется LABPRINT-FE-002-подтверждение.
    await page.getByRole('button', { name: 'Открыть PDF для печати' }).click();
    await expect(page.getByRole('button', { name: 'Отметить как напечатанное' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    // До подтверждения статус не меняется: mark-printed не вызывался.
    expect(markPrintedPostCount).toBe(0);
    await page.getByRole('button', { name: 'Отметить как напечатанное' }).click();
    await expect.poll(() => markPrintedPostCount).toBe(1);
    const printIndex = labApiCalls.findIndex((call) => call.url.includes('/print/lab-results'));
    const pdfIndex = labApiCalls.findIndex((call) => call.url.includes(`/lab/report-instances/${CREATED_INSTANCE_ID}/pdf`));
    const markPrintedIndex = labApiCalls.findIndex((call) => call.url.includes(`/lab/report-instances/${CREATED_INSTANCE_ID}/mark-printed`));
    expect(printIndex).toBeGreaterThanOrEqual(0);
    expect(pdfIndex).toBeGreaterThan(printIndex);
    expect(markPrintedIndex).toBeGreaterThan(pdfIndex);
    // Blob-вкладка финального PDF открыта (вторая window.open).
    await expect
      .poll(() => openedWindowsCount(page))
      .toBeGreaterThanOrEqual(2);
    await expect(reportsPanel.getByText('Напечатан').first()).toBeVisible();

    // ── Фаза 8: revise ─────────────────────────────────────────────────
    await page.getByRole('button', { name: /Исправленная версия/ }).click();
    const reviseDialog = page.getByRole('dialog');
    await expect(reviseDialog).toBeVisible();
    await expect(reviseDialog.getByRole('heading', { name: 'Создание исправленной версии' })).toBeVisible();
    await expect(reviseDialog.getByRole('button', { name: 'Создать версию' })).toBeDisabled();
    await reviseDialog.getByRole('textbox', { name: 'Причина' }).fill('SYNTHETIC: исправление записи');
    await reviseDialog.getByRole('button', { name: 'Создать версию' }).click();
    await expect(reviseDialog).toHaveCount(0);

    await expect.poll(() => revisePostCount).toBe(1);
    expect(revisePayload).toEqual({ reason: 'SYNTHETIC: исправление записи', expected_updated_at: '2026-09-26T08:15:00.000000+00:00' });
    // Ревизия открывается как АКТИВНЫЙ бланк: новый id, статус черновика,
    // значения скопированы, видна связь с оригиналом (supersedes).
    await expect(reportsPanel.getByText(`Отчёт #${REVISED_INSTANCE_ID}`).first()).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get('instance')).toBe(String(REVISED_INSTANCE_ID));
    await expect(page.getByText(`← исправленная версия отчёта #${CREATED_INSTANCE_ID}`)).toBeVisible();
    // Статус-бейдж ревизии — черновик (в reports-панели, не скрытая копия).
    await expect(reportsPanel.getByText('Черновик').first()).toBeVisible();
    await expect(fieldInput).toHaveValue('6.5');
    await expect(fieldInput).toBeEnabled();
    // Полный цикл доступен снова: draft-действия вернулись.
    await expect(page.getByRole('button', { name: 'Сохранить черновик' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Утвердить' })).toBeVisible();

    // ── Фаза 9: история ────────────────────────────────────────────────
    // Панель истории пациента показывает ОБЕ записи: ревизия (черновик) и
    // оригинал (напечатан) — «предыдущая версия остаётся в истории».
    await expect(reportsPanel.getByText('Доступные отчёты пациента')).toBeVisible();
    const originalCard = reportsPanel.getByRole('button', {
      name: `Отчёт Rule Demo, ${QUEUE_ENTRY.patient_fio}, Напечатан`,
    });
    const revisedCard = reportsPanel.getByRole('button', {
      name: `Отчёт Rule Demo, ${QUEUE_ENTRY.patient_fio}, Черновик`,
    });
    await expect(originalCard).toBeVisible();
    await expect(revisedCard).toBeVisible();

    // Открытие оригинала из истории: read-only бланк с revise/print.
    await originalCard.click();
    await expect(reportsPanel.getByText(`Отчёт #${CREATED_INSTANCE_ID}`).first()).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get('instance')).toBe(String(CREATED_INSTANCE_ID));
    await expect(reportsPanel.getByText('Напечатан').first()).toBeVisible();
    await expect(fieldInput).toBeDisabled();
    await expect(page.getByRole('button', { name: /Исправленная версия/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Печать результата' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Сохранить черновик' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

    // Контроль ровно-один-раз по всем мутациям жизненного цикла:
    // бланк создан один раз, финализирован один, напечатан один,
    // отревижен один — дублей от ре-гидратов и refresh-ов нет.
    expect(createPostCount).toBe(1);
    expect(finalizePostCount).toBe(1);
    expect(markPrintedPostCount).toBe(1);
    expect(revisePostCount).toBe(1);
  });
});

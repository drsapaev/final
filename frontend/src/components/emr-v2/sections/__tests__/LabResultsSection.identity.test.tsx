import React from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '@/i18n';
import type { WorkspaceLabReport, WorkspaceLabs } from '@/api/emrWorkspace';
import type { LabCriticalTask } from '@/api/labOperations';

/**
 * EMRLAB-FE-001..004 (audit 3886, round 15) — fail-first.
 *
 * 001: секция слала несуществующий singular `visit_id` (сервер принимает
 *      visit_ids-массив) — Doctor получал ВСЕ свои визиты: чужие пациенты
 *      под заголовком активного пациента.
 * 002: без epoch/abort поздний ответ/ошибка пациента A перезаписывал
 *      список/spinner пациента B; пустой контекст не чистил строки.
 * 003: limit=20 без серверного статус-фильтра: 20 более новых черновиков
 *      вытесняли старые finalized за пределы выборки, клиентский фильтр
 *      показывал «нет результатов».
 * 004: signed/read-only EMR гллушил pointer-events всей секции и прятал
 *      PDF-кнопку, хотя канонический PDF разрешён Doctor'у на чтение.
 * Тесты ниже падают на до-фиксном коде.
 */

const listInstancesMock = vi.hoisted(() => vi.fn());
const getWorkspaceLabsMock = vi.hoisted(() => vi.fn());
const reviewLabVersionMock = vi.hoisted(() => vi.fn());
const downloadPdfMock = vi.hoisted(() => vi.fn());
const listCriticalMock = vi.hoisted(() => vi.fn());
const updateCriticalMock = vi.hoisted(() => vi.fn());

vi.mock('@/api/labOperations', () => ({
  labOperationsApi: { listCritical: listCriticalMock, updateCritical: updateCriticalMock },
}));

vi.mock('@/api/emrWorkspace', () => ({
  getWorkspaceLabs: getWorkspaceLabsMock,
  reviewLabVersion: reviewLabVersionMock,
}));

vi.mock('../../../../hooks/useLabReporting', () => ({
  useLabReporting: () => ({
    listInstances: listInstancesMock,
    createOrder: vi.fn(),
    downloadPdf: downloadPdfMock,
    listTemplates: vi.fn().mockResolvedValue([]),
    getInstance: vi.fn(),
    createInstance: vi.fn(),
    updateInstance: vi.fn(),
    bulkSaveValues: vi.fn(),
    finalize: vi.fn(),
    revise: vi.fn(),
    markPrinted: vi.fn(),
    previewInstancePdf: vi.fn(),
  }),
}));

import LabResultsSectionRaw from '../LabResultsSection';

const LabResultsSection = LabResultsSectionRaw as unknown as React.ComponentType<Record<string, unknown>>;

function finalized(id: number, name: string, daysAgo = 0): Record<string, unknown> {
  return {
    id,
    template_name: name,
    status: 'FINALIZED',
    finalized_at: new Date(Date.now() - daysAgo * 86400000).toISOString(),
    flagged_findings_count: 0,
  };
}

function draft(id: number, name: string): Record<string, unknown> {
  return { id, template_name: name, status: 'IN_PROGRESS', updated_at: new Date().toISOString() };
}

const noWorkspaceLabs: WorkspaceLabs = { orders: [], unlinked_reports: [], executions: [], invoices: [] };

function workspaceLabs(reports: WorkspaceLabReport[]): WorkspaceLabs {
  return {
    ...noWorkspaceLabs,
    orders: [{ id: 77, status: 'completed', created_at: '2026-07-01T09:00:00Z', reports }],
  };
}

function report(id: number, name: string, supersedes: number | null = null): WorkspaceLabReport {
  return {
    id, template_name: name, status: 'FINALIZED', finalized_at: '2026-07-01T11:00:00Z',
    supersedes_instance_id: supersedes, is_current_final: true, reviews: [],
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  // Per-test deferred responses must never leak into the next chart.
  listInstancesMock.mockReset().mockResolvedValue([]);
  reviewLabVersionMock.mockReset();
  getWorkspaceLabsMock.mockReset().mockResolvedValue(noWorkspaceLabs);
  downloadPdfMock.mockReset();
  listCriticalMock.mockReset().mockResolvedValue([]);
  updateCriticalMock.mockReset();
  await act(async () => { await i18n.changeLanguage('ru'); });
});

describe('EMRLAB-FE-001: canonical list parameters', () => {
  it('sends visit_ids as an ARRAY plus patient_id (no singular visit_id)', async () => {
    listInstancesMock.mockResolvedValue([]);
    render(
      <ThemeProvider>
        <LabResultsSection patientId={2} visitId={10} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(listInstancesMock).toHaveBeenCalled());
    for (const call of listInstancesMock.mock.calls) {
      const params = call[0] as Record<string, unknown>;
      expect(params.visit_id).toBeUndefined();
      expect(params.visit_ids).toEqual([10]);
      expect(params.patient_id).toBe(2);
      expect(['FINALIZED', 'PRINTED']).toContain(params.status);
    }
    expect(listInstancesMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('EMRLAB-FE-002: response ownership across context switches', () => {
  it('a late patient-A response cannot overwrite patient B\'s list', async () => {
    let resolveA: ((value: unknown[]) => void) | null = null;
    // Диспетчер по visit: до-фиксный код слал visit_id (singular),
    // фиксированный — visit_ids-массив; оба должны попадать в A-ветку.
    listInstancesMock.mockImplementation((params: Record<string, unknown>) => {
      const isA = params.visit_id === 5 || (Array.isArray(params.visit_ids) && params.visit_ids.includes(5));
      if (isA) {
        return new Promise((resolve) => { resolveA = resolve; });
      }
      return Promise.resolve([finalized(22, 'Отчёт B', 1)]);
    });
    const view = render(
      <ThemeProvider>
        <LabResultsSection patientId={1} visitId={5} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(listInstancesMock).toHaveBeenCalled());
    view.rerender(
      <ThemeProvider>
        <LabResultsSection patientId={2} visitId={6} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('Отчёт B')).toBeInTheDocument());

    // Поздний ответ пациента A прибывает ПОСЛЕ успеха B.
    await act(async () => {
      resolveA?.([finalized(11, 'Отчёт A', 10)]);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    // Список остаётся списком пациента B.
    expect(screen.getByText('Отчёт B')).toBeInTheDocument();
    expect(screen.queryByText('Отчёт A')).toBeNull();
  });

  it('a late patient-A FAILURE cannot hide patient B\'s results or spinner', async () => {
    let rejectA: ((reason?: unknown) => void) | null = null;
    // Диспетчер по visit (см. предыдущий тест): A — отложенный reject.
    listInstancesMock.mockImplementation((params: Record<string, unknown>) => {
      const isA = params.visit_id === 5 || (Array.isArray(params.visit_ids) && params.visit_ids.includes(5));
      if (isA) {
        return new Promise((_resolve, reject) => { rejectA = reject; });
      }
      return Promise.resolve([finalized(23, 'Отчёт B2', 1)]);
    });
    const view = render(
      <ThemeProvider>
        <LabResultsSection patientId={1} visitId={5} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(listInstancesMock).toHaveBeenCalled());
    view.rerender(
      <ThemeProvider>
        <LabResultsSection patientId={2} visitId={6} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('Отчёт B2')).toBeInTheDocument());

    await act(async () => {
      rejectA?.(new Error('late A failure'));
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(screen.getByText('Отчёт B2')).toBeInTheDocument();
    expect(screen.queryByText('Не удалось загрузить результаты анализов.')).toBeNull();
  });

  it('clearing the context (null/null) immediately empties a populated list', async () => {
    listInstancesMock.mockResolvedValue([finalized(30, 'Отчёт C', 1)]);
    const view = render(
      <ThemeProvider>
        <LabResultsSection patientId={3} visitId={7} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('Отчёт C')).toBeInTheDocument());
    view.rerender(
      <ThemeProvider>
        <LabResultsSection patientId={null} visitId={null} />
      </ThemeProvider>,
    );
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(screen.queryByText('Отчёт C')).toBeNull();
  });
});

describe('PDF scope across patient changes', () => {
  it('downloads only the current chart PDF when an earlier patient request resolves last', async () => {
    const stale = new Blob(['SYNTHETIC A'], { type: 'application/pdf' });
    const current = new Blob(['SYNTHETIC B'], { type: 'application/pdf' });
    let resolveEarlier!: (blob: Blob) => void;
    const earlier = new Promise<Blob>((resolve) => { resolveEarlier = resolve; });
    listInstancesMock.mockImplementation(({ patient_id, status }) => Promise.resolve(
      status === 'FINALIZED' ? [finalized(patient_id === 1 ? 11 : 22, `Бланк ${patient_id}`)] : [],
    ));
    downloadPdfMock.mockImplementation((id) => (id === 11 ? earlier : Promise.resolve(current)));
    const createObjectURL = vi.fn().mockReturnValue('blob:synthetic-current');
    let downloadLink: HTMLAnchorElement | undefined;
    const clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadLink = this;
    });
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = vi.fn();
    });

    const chart = (patientId: number, visitId: number) => (
      <ThemeProvider><LabResultsSection patientId={patientId} visitId={visitId} /></ThemeProvider>
    );

    try {
      const view = render(chart(1, 5));
      await screen.findByText('Бланк 1');
      fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Скачать PDF: Бланк 1' }));
      view.rerender(chart(2, 6));
      fireEvent.click(await screen.findByRole('button', { name: 'Скачать PDF: Бланк 2' }));
      await waitFor(() => expect(downloadLink?.download).toBe('lab-22.pdf'));
      expect(downloadLink?.href).toBe('blob:synthetic-current');
      await act(async () => resolveEarlier(stale));

      expect(downloadPdfMock.mock.calls).toEqual([[11], [22]]);
      expect(createObjectURL.mock.calls).toEqual([[current]]);
      expect(clickLink).toHaveBeenCalledTimes(1);
    } finally {
      clickLink.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('EMRLAB-FE-003: server-side status filtering before the limit', () => {
  it('an older finalized report is NOT hidden by 20 newer drafts', async () => {
    // Как реальный сервер: без статус-параметра возвращает последние N
    // записей (20 новых черновиков — finalized туда не попал); с
    // status=FINALIZED возвращает сам финализированный отчёт.
    const draftsPage = Array.from({ length: 20 }, (_v, i) => draft(100 + i, `Черновик ${i}`));
    listInstancesMock.mockImplementation((params: Record<string, unknown>) => {
      if (params.status === 'FINALIZED') {
        return Promise.resolve([finalized(33, 'Старый финализированный', 30)]);
      }
      if (params.status === 'PRINTED') {
        return Promise.resolve([]);
      }
      // Эмулируем до-фиксный запрос (без status): последние 20 — все drafts.
      return Promise.resolve(draftsPage);
    });
    render(
      <ThemeProvider>
        <LabResultsSection patientId={4} visitId={8} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('Старый финализированный')).toBeInTheDocument(), { timeout: 3000 });
    // До фикса: 20 drafts приходили без статус-фильтра, клиентский
    // filter() вырезал их все → «нет результатов».
    expect(screen.queryByText(/Нет результатов/i)).toBeNull();
    for (const call of listInstancesMock.mock.calls) {
      expect((call[0] as Record<string, unknown>).status).toBeDefined();
    }
  });
});

describe('EMRLAB-FE-004: read-only does not revoke read access', () => {
  it('shows a transient failure and retries the exact report PDF in a signed encounter', async () => {
    listInstancesMock.mockResolvedValue([finalized(777, 'SYNTHETIC laboratory report')]);
    downloadPdfMock.mockRejectedValueOnce(new Error('SYNTHETIC transient 503'));
    render(<ThemeProvider><LabResultsSection patientId={5} visitId={9} disabled /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    const pdfButton = await screen.findByRole('button', { name: 'Скачать PDF: SYNTHETIC laboratory report' });
    fireEvent.click(pdfButton);

    await waitFor(() => expect(downloadPdfMock).toHaveBeenCalledExactlyOnceWith(777));
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось скачать PDF. Повторите попытку.');

    const createObjectURL = vi.fn(() => 'blob:synthetic-report');
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
    let downloadLink: HTMLAnchorElement | undefined;
    const clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadLink = this;
    });
    try {
      const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
      downloadPdfMock.mockResolvedValueOnce(blob);
      fireEvent.click(pdfButton);
      await waitFor(() => expect(clickLink).toHaveBeenCalledTimes(1));
      expect(downloadPdfMock.mock.calls).toEqual([[777], [777]]);
      expect(createObjectURL).toHaveBeenCalledWith(blob);
      expect(downloadLink?.download).toBe('lab-777.pdf');
      expect(downloadLink?.href).toBe('blob:synthetic-report');
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      clickLink.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each(['success', 'error'] as const)(
    'guards duplicate report PDF clicks and drops late %s after a patient switch',
    async (outcome) => {
      listInstancesMock.mockResolvedValue([finalized(777, 'SYNTHETIC previous report')]);
      let resolvePrevious!: (blob: Blob) => void;
      let rejectPrevious!: (reason?: unknown) => void;
      downloadPdfMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
        resolvePrevious = resolve;
        rejectPrevious = reject;
      }));
      const view = render(<ThemeProvider><LabResultsSection patientId={5} visitId={9} disabled /></ThemeProvider>);
      fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
      const oldPdf = await screen.findByRole('button', { name: 'Скачать PDF: SYNTHETIC previous report' });
      act(() => {
        fireEvent.click(oldPdf);
        fireEvent.click(oldPdf);
      });
      expect(downloadPdfMock).toHaveBeenCalledExactlyOnceWith(777);
      expect(oldPdf).toBeDisabled();

      listInstancesMock.mockResolvedValue([finalized(778, 'SYNTHETIC next report')]);
      view.rerender(<ThemeProvider><LabResultsSection patientId={6} visitId={10} disabled /></ThemeProvider>);
      const newPdf = await screen.findByRole('button', { name: 'Скачать PDF: SYNTHETIC next report' });
      const createObjectURL = vi.fn(() => 'blob:synthetic-previous-report');
      vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
      const clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      try {
        await act(async () => {
          if (outcome === 'success') resolvePrevious(new Blob(['%PDF-1.4'], { type: 'application/pdf' }));
          else rejectPrevious(new Error('SYNTHETIC late 503'));
        });
        expect(createObjectURL).not.toHaveBeenCalled();
        expect(clickLink).not.toHaveBeenCalled();
        expect(screen.queryByRole('alert')).toBeNull();
        expect(newPdf).toBeEnabled();
      } finally {
        clickLink.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it('uses canonical nested template names to identify each signed report and its PDF', async () => {
    const rows = [
      {
        id: 44, patient_id: 5, visit_id: 9, status: 'FINALIZED',
        finalized_at: '2026-07-02T11:00:00Z', template: { name: 'SYNTHETIC blood count', code: 'CBC' },
      },
      {
        id: 45, patient_id: 5, visit_id: 9, status: 'PRINTED',
        finalized_at: '2026-07-01T11:00:00Z', template: { name: 'SYNTHETIC glucose', code: 'GLU' },
      },
      {
        id: 46, patient_id: 5, visit_id: 9, status: 'FINALIZED',
        finalized_at: '2026-07-01T10:00:00Z', template: { name: '', code: 'SYNTHETIC_CODE' },
      },
      { id: 47, patient_id: 5, visit_id: 9, status: 'FINALIZED' },
    ];
    listInstancesMock.mockImplementation(async ({ status }) => rows.filter(row => row.status === status));
    render(<ThemeProvider><LabResultsSection patientId={5} visitId={9} disabled /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));

    expect(await screen.findByText('SYNTHETIC blood count')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Скачать PDF: SYNTHETIC blood count' })).toBeVisible();
    expect(screen.getByText('SYNTHETIC glucose')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Скачать PDF: SYNTHETIC glucose' })).toBeVisible();
    expect(screen.getByText('SYNTHETIC_CODE')).toBeVisible();
    expect(screen.getByText('Бланк №47')).toBeVisible();
    await act(async () => { await i18n.changeLanguage('uz-Latn'); });
    expect(screen.getByText('47-blank')).toBeVisible();
    expect(screen.getByRole('button', { name: 'PDF faylini yuklab olish: SYNTHETIC blood count' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'PDF faylini yuklab olish: 47-blank' })).toBeVisible();
    await act(async () => { await i18n.changeLanguage('uz-Cyrl'); });
    expect(screen.getByRole('button', { name: 'PDF файлини юклаб олиш: 47-бланк' })).toBeVisible();
  });

  it('a signed/read-only section still shows the PDF action and expands', async () => {
    listInstancesMock.mockResolvedValue([finalized(44, 'Гемоглобин', 2)]);
    render(
      <ThemeProvider>
        <LabResultsSection patientId={5} visitId={9} disabled />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('Гемоглобин')).toBeInTheDocument(), { timeout: 3000 });
    // EMRCOLLAPSE-FE-001 (audit 3886, round 21): a collapsed section body is
    // now inert/aria-hidden, so content actions are only in the a11y tree once
    // the section is expanded. The pre-round-21 assertions passed through the
    // a11y leak (querying actions inside a visually collapsed body); expanding
    // first matches what this test has always claimed ("…and expands").
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    expect(screen.getByRole('button', { name: /Результаты анализов/ })).toHaveAttribute('aria-expanded', 'true');
    // PDF-кнопка доступна в read-only (мутации — нет):
    expect(screen.getByRole('button', { name: /Скачать PDF: Гемоглобин/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Заказать анализы/ })).toBeNull();
  });

  it('an interactive section keeps the order action (mutation gate unchanged)', async () => {
    listInstancesMock.mockResolvedValue([finalized(45, 'Лейкоциты', 2)]);
    render(
      <ThemeProvider>
        <LabResultsSection patientId={5} visitId={9} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /Заказать анализы/ })).toBeVisible(), { timeout: 3000 });
    // EMRCOLLAPSE-FE-001 (round 21): expand before querying body content.
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    expect(screen.getByRole('button', { name: /Скачать PDF: Лейкоциты/ })).toBeVisible();
  });
});

describe('Lab results refresh within the same encounter', () => {
  it('retries the failed list and opens the newly finalized correction by exact version', async () => {
    listInstancesMock.mockRejectedValue(new Error('Synthetic results outage'));
    render(<ThemeProvider><LabResultsSection patientId={1} visitId={5} reviewerId={19} /></ThemeProvider>);

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('emr_workspace.load_error'));
    listInstancesMock.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('emr_workspace.retry') }));
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    expect(await screen.findByText(i18n.t('empty.no_visit_lab_reports'))).toBeVisible();
    expect(screen.queryByText(i18n.t('empty.no_lab_results'))).toBeNull();

    const original = report(11, 'SYNTHETIC original');
    getWorkspaceLabsMock.mockResolvedValue(workspaceLabs([original]));
    listInstancesMock.mockResolvedValue([finalized(11, original.template_name)]);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('emr_workspace.lab_refresh') }));
    expect(await screen.findByText(original.template_name)).toBeVisible();
    expect(screen.getByRole('button', { name: i18n.t('emr_workspace.lab_review') })).toBeEnabled();

    const correction = report(12, 'SYNTHETIC correction', original.id);
    getWorkspaceLabsMock.mockResolvedValue(workspaceLabs([{ ...original, is_current_final: false }, correction]));
    listInstancesMock.mockResolvedValue([
      finalized(11, original.template_name), { ...finalized(12, correction.template_name), flagged_findings_count: 2 },
    ]);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('emr_workspace.lab_refresh') }));
    expect(screen.queryByRole('button', { name: i18n.t('emr_workspace.lab_review') })).toBeNull();

    expect(await screen.findByText(correction.template_name)).toBeVisible();
    expect(screen.getByText(i18n.t('emr_workspace.lab_previous_version'))).toBeVisible();
    expect(screen.getByRole('button', { name: `Скачать PDF: ${correction.template_name}` })).toBeVisible();
    expect(screen.getByText(/2 отклонений/)).toBeVisible();
    const latestReview = screen.getByRole('button', { name: i18n.t('emr_workspace.lab_review') });
    fireEvent.click(latestReview);
    await waitFor(() => expect(reviewLabVersionMock).toHaveBeenCalledExactlyOnceWith(5, 1, correction.id, ''));
    expect(getWorkspaceLabsMock).toHaveBeenLastCalledWith(5, 1, expect.any(AbortSignal));
  });

  it('discards both late refresh responses after changing patients', async () => {
    listInstancesMock.mockResolvedValue([]);
    const view = render(<ThemeProvider><LabResultsSection patientId={1} visitId={5} /></ThemeProvider>);
    const refresh = await screen.findByRole('button', { name: i18n.t('emr_workspace.lab_refresh') });
    await waitFor(() => expect(refresh).toBeEnabled());

    let resolveOldResults!: (value: Record<string, unknown>[]) => void;
    let resolveOldWorkspace!: (value: WorkspaceLabs) => void;
    listInstancesMock.mockImplementationOnce(() => new Promise(resolve => { resolveOldResults = resolve; }));
    getWorkspaceLabsMock.mockImplementationOnce(() => new Promise(resolve => { resolveOldWorkspace = resolve; }));
    fireEvent.click(refresh);
    await waitFor(() => expect(resolveOldResults).toBeTypeOf('function'));

    const current = report(22, 'SYNTHETIC current patient');
    getWorkspaceLabsMock.mockResolvedValue(workspaceLabs([current]));
    listInstancesMock.mockResolvedValue([
      { ...finalized(22, current.template_name), visit_id: 6, patient_id: 2 },
      { ...finalized(23, 'SYNTHETIC unexpected scope'), visit_id: 5, patient_id: 1 },
    ]);
    view.rerender(<ThemeProvider><LabResultsSection patientId={2} visitId={6} /></ThemeProvider>);
    expect(await screen.findByText(current.template_name)).toBeInTheDocument();

    const previous = report(11, 'SYNTHETIC previous patient');
    await act(async () => {
      resolveOldResults([finalized(11, previous.template_name)]);
      resolveOldWorkspace(workspaceLabs([previous]));
    });
    expect(screen.getByText(current.template_name)).toBeInTheDocument();
    expect(screen.queryByText(previous.template_name)).toBeNull();
    expect(screen.queryByText('SYNTHETIC unexpected scope')).toBeNull();
  });
});

describe('critical communications in the physician workspace', () => {
  it('shows matched reports and critical warnings without mutations in view-only mode', async () => {
    getWorkspaceLabsMock.mockResolvedValue(workspaceLabs([report(12, 'SYNTHETIC result')]));
    listInstancesMock.mockResolvedValue([
      { ...finalized(12, 'SYNTHETIC result'), patient_id: 1, visit_id: 5 },
      finalized(13, 'SYNTHETIC missing identity'),
    ]);
    listCriticalMock.mockResolvedValue([task(51, 12)]);
    render(<ThemeProvider><LabResultsSection patientId={1} visitId={5} viewOnly /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    expect(await screen.findByRole('region', { name: 'Критические сообщения' })).toBeVisible();
    expect(screen.getByText('SYNTHETIC result')).toBeVisible();
    expect(screen.queryByText('SYNTHETIC missing identity')).toBeNull();
    expect(screen.queryByRole('button', { name: /Подтвердить получение|Заказать анализы/ })).toBeNull();
  });

  function task(id: number, reportInstanceId: number): LabCriticalTask {
    return {
      id, report_instance_id: reportInstanceId, state: 'pending', available_actions: ['acknowledge'],
      attempts: 0, created_at: '2026-07-01T11:00:00Z', acknowledged_at: null,
    };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
    return { promise, resolve, reject };
  }

  it.each([
    { release: 'standard', managed: false },
    { release: 'managed', managed: true },
  ])('keeps correction lineage, exact-version review and $release critical acknowledgement independent', async ({ managed }) => {
    const original = { ...report(11, 'SYNTHETIC original'), is_current_final: false };
    const correction = report(12, 'SYNTHETIC correction', original.id);
    getWorkspaceLabsMock.mockResolvedValue(workspaceLabs([original, correction]));
    listInstancesMock.mockResolvedValue([
      { ...finalized(11, original.template_name), patient_id: 1, visit_id: 5, managed_release: managed },
      { ...finalized(12, correction.template_name), patient_id: 1, visit_id: 5, managed_release: managed, supersedes_instance_id: 11 },
      { ...finalized(13, 'SYNTHETIC unbound identity'), managed_release: managed },
      { ...finalized(14, 'SYNTHETIC other patient'), patient_id: 2, visit_id: 5, managed_release: managed },
    ]);
    const currentTask = task(51, 12);
    listCriticalMock.mockResolvedValue([currentTask, task(52, 13), task(53, 14), task(54, 99)]);
    updateCriticalMock.mockResolvedValue({ ...currentTask, state: 'acknowledged', available_actions: [] });

    render(<ThemeProvider><LabResultsSection patientId={1} visitId={5} reviewerId={19} /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    expect(await screen.findByText('Заменён исправлением')).toBeVisible();
    expect(screen.getByText('Исправление к отчёту #11')).toBeVisible();
    expect(screen.getByRole('heading', { name: new RegExp(i18n.t('emr_workspace.lab_order', { id: 77 })) })).toBeVisible();
    expect(screen.queryByText('SYNTHETIC other patient')).not.toBeInTheDocument();

    const critical = within(await screen.findByRole('region', { name: 'Критические сообщения' }));
    expect(listCriticalMock).toHaveBeenCalledExactlyOnceWith(5, expect.any(AbortSignal));
    expect(critical.getByText(/Отчёт #12/)).toBeVisible();
    expect(critical.queryByText(/Отчёт #(13|14|99)/)).not.toBeInTheDocument();
    fireEvent.click(critical.getByRole('button', { name: 'Подтвердить получение' }));
    await waitFor(() => expect(critical.queryByRole('button', { name: 'Подтвердить получение' })).not.toBeInTheDocument());
    expect(updateCriticalMock).toHaveBeenCalledExactlyOnceWith(51, 'acknowledge');
    expect(reviewLabVersionMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: i18n.t('emr_workspace.lab_review') }));
    await waitFor(() => expect(reviewLabVersionMock).toHaveBeenCalledExactlyOnceWith(5, 1, 12, ''));
    expect(updateCriticalMock).toHaveBeenCalledTimes(1);
  });

  it('finds an older critical receipt beyond a full first page of other reports', async () => {
    const selected = report(15, 'SYNTHETIC result');
    getWorkspaceLabsMock.mockResolvedValue(workspaceLabs([selected]));
    listInstancesMock.mockResolvedValue([
      { ...finalized(15, selected.template_name), patient_id: 1, visit_id: 5, managed_release: true },
    ]);
    listCriticalMock.mockResolvedValueOnce(Array.from({ length: 50 }, (_, index) => task(51 - index, 99 + index)))
      .mockResolvedValueOnce([task(1, 15)]);
    render(<ThemeProvider><LabResultsSection patientId={1} visitId={5} reviewerId={19} /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    expect(await screen.findByText(/Отчёт #15/)).toBeVisible();
    expect(listCriticalMock).toHaveBeenNthCalledWith(2, 5, expect.any(AbortSignal), 2);
    expect(screen.queryByText(/Отчёт #99/)).toBeNull();
  });


  async function openResults() {
    // Flush the initial resolved requests without settling the deferred responses under test.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Результаты анализов/ }));
    });
  }

  function acknowledgeReport() {
    const critical = within(screen.getByRole('region', { name: 'Критические сообщения' }));
    fireEvent.click(critical.getByRole('button', { name: 'Подтвердить получение' }));
  }

  it.each(['inbox first', 'acknowledgement first', 'acknowledgement retry'])('preserves same-chart ACK through review (%s)', async (order) => {
    const selected = report(7702, 'SYNTHETIC managed report');
    const summary = {
      ...finalized(selected.id, selected.template_name), patient_id: 1, visit_id: 5, managed_release: true,
    };
    const pending = task(8811, selected.id);
    const acknowledged: LabCriticalTask = { ...pending, state: 'acknowledged', available_actions: [] };
    const reports = deferred<typeof summary[]>();
    const inbox = deferred<LabCriticalTask[]>();
    const acknowledgement = deferred<LabCriticalTask>();
    listInstancesMock.mockResolvedValueOnce([summary]).mockResolvedValueOnce([])
      .mockReturnValueOnce(reports.promise).mockResolvedValueOnce([]);
    getWorkspaceLabsMock.mockResolvedValue(workspaceLabs([selected]));
    listCriticalMock.mockResolvedValueOnce([pending]).mockReturnValueOnce(inbox.promise);
    updateCriticalMock.mockReturnValueOnce(acknowledgement.promise);
    reviewLabVersionMock.mockResolvedValueOnce(undefined);

    render(<ThemeProvider><LabResultsSection patientId={1} visitId={5} reviewerId={19} /></ThemeProvider>);
    await openResults();
    acknowledgeReport();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('emr_workspace.lab_review') }));
    });
    expect(listInstancesMock).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('region', { name: 'Критические сообщения' })).not.toBeInTheDocument();
    expect(reviewLabVersionMock).toHaveBeenCalledExactlyOnceWith(5, 1, 7702, '');
    expect(updateCriticalMock).toHaveBeenCalledExactlyOnceWith(8811, 'acknowledge');

    await act(async () => reports.resolve([summary]));
    await waitFor(() => expect(listCriticalMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('region', { name: 'Критические сообщения' })).not.toBeInTheDocument();
    if (order === 'inbox first') {
      await act(async () => inbox.resolve([pending]));
      expect(screen.getByRole('button', { name: 'Подтвердить получение' })).toBeDisabled();
      await act(async () => acknowledgement.resolve(acknowledged));
    } else if (order === 'acknowledgement first') {
      await act(async () => acknowledgement.resolve(acknowledged));
      await act(async () => inbox.resolve([pending]));
    } else {
      await act(async () => acknowledgement.reject(new Error('SYNTHETIC acknowledgement response lost')));
      await act(async () => inbox.resolve([pending]));
      const critical = within(screen.getByRole('region', { name: 'Критические сообщения' }));
      expect(critical.getByRole('alert')).toHaveTextContent('Не удалось выполнить запрос. Повторите попытку.');
      updateCriticalMock.mockResolvedValueOnce(acknowledged);
      await act(async () => fireEvent.click(critical.getByRole('button', { name: 'Подтвердить получение' })));
      expect(updateCriticalMock).toHaveBeenNthCalledWith(2, 8811, 'acknowledge');
      expect(critical.queryByRole('alert')).not.toBeInTheDocument();
    }

    const critical = within(screen.getByRole('region', { name: 'Критические сообщения' }));
    expect(critical.getByRole('status')).toHaveTextContent('Получение подтверждено');
    expect(critical.queryByRole('button', { name: 'Подтвердить получение' })).not.toBeInTheDocument();
  });

  it('discards a late critical response when the active patient and visit change', async () => {
    let resolvePrevious!: (rows: ReturnType<typeof task>[]) => void;
    listCriticalMock.mockImplementation((visitId: number) => visitId === 5
      ? new Promise(resolve => { resolvePrevious = resolve; })
      : Promise.resolve([task(62, 22)]));
    listInstancesMock.mockImplementation(({ patient_id, visit_ids, status }) => Promise.resolve(
      status === 'FINALIZED' ? [{
        ...finalized(patient_id === 1 ? 11 : 22, `SYNTHETIC report ${patient_id}`),
        patient_id, visit_id: visit_ids[0], managed_release: true,
      }] : [],
    ));
    const chart = (patientId: number, visitId: number) => (
      <ThemeProvider><LabResultsSection patientId={patientId} visitId={visitId} /></ThemeProvider>
    );

    const view = render(chart(1, 5));
    await openResults();
    await waitFor(() => expect(listCriticalMock).toHaveBeenCalledExactlyOnceWith(5, expect.any(AbortSignal)));
    const earlierSignal: AbortSignal = listCriticalMock.mock.calls[0][1];

    await act(async () => view.rerender(chart(2, 6)));
    expect(screen.getByText(/Отчёт #22/)).toBeVisible();
    expect(earlierSignal.aborted).toBe(true);
    await act(async () => resolvePrevious([task(61, 11)]));
    expect(screen.queryByText(/Отчёт #11/)).not.toBeInTheDocument();
    expect(screen.getByText(/Отчёт #22/)).toBeVisible();
  });

  it('does not show a previous chart acknowledgement after changing patient and visit', async () => {
    const previous = task(61, 11);
    const acknowledgement = deferred<LabCriticalTask>();
    listCriticalMock.mockImplementation((visitId: number) => Promise.resolve(visitId === 5 ? [previous] : [task(62, 22)]));
    updateCriticalMock.mockReturnValueOnce(acknowledgement.promise);
    listInstancesMock.mockImplementation(({ patient_id, visit_ids, status }) => Promise.resolve(
      status === 'FINALIZED' ? [{
        ...finalized(patient_id === 1 ? 11 : 22, `SYNTHETIC report ${patient_id}`),
        patient_id, visit_id: visit_ids[0], managed_release: true,
      }] : [],
    ));
    const chart = (patientId: number, visitId: number) => (
      <ThemeProvider><LabResultsSection patientId={patientId} visitId={visitId} /></ThemeProvider>
    );

    const view = render(chart(1, 5));
    await openResults();
    acknowledgeReport();
    expect(updateCriticalMock).toHaveBeenCalledExactlyOnceWith(61, 'acknowledge');
    await act(async () => view.rerender(chart(2, 6)));
    expect(screen.getByText(/Отчёт #22/)).toBeVisible();

    await act(async () => acknowledgement.resolve({ ...previous, state: 'acknowledged', available_actions: [] }));
    const critical = within(screen.getByRole('region', { name: 'Критические сообщения' }));
    expect(critical.queryByText(/Отчёт #11|Получение подтверждено/)).not.toBeInTheDocument();
    expect(critical.getByRole('button', { name: 'Подтвердить получение' })).toBeEnabled();
  });
});

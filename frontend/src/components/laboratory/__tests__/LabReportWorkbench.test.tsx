import React from 'react';
import '@testing-library/jest-dom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LabReportWorkbenchRaw from '../LabReportWorkbench';
import { peekCreateInstanceIdempotencyKey } from '../createInstanceIdempotency';
import { labReportingApi } from '@/api/labReporting';
import { printService } from '@/services/print';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '@/i18n';

// The component under test still relies on TS prop types,
// so the inferred prop types collapse to `never`/`undefined` defaults under
// strictNullChecks. Cast to a permissive ComponentType to keep the test
// type-checking without changing runtime behavior.
const LabReportWorkbench = LabReportWorkbenchRaw as unknown as React.ComponentType<Record<string, unknown>>;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workbenchPath = path.resolve(__dirname, '../LabReportWorkbench.tsx');

// RETRO-3970-01: честная резервация контекста — window.open('', '_blank')
// БЕЗ feature-строки: успех возвращает Window (truthy), реальный блок —
// null. Моделирует браузерный контракт patientFilePreview.ts (CARDHIST-FE-001).
function makeReservedWindow(): Window {
  return {
    close: vi.fn(),
    opener: 'initiator' as unknown,
    location: { href: '' },
  } as unknown as Window;
}


vi.mock('../../../api/labReporting', () => ({
  labReportingApi: {
    getInstance: vi.fn(),
    createInstance: vi.fn(),
    updateInstance: vi.fn(),
    bulkSaveValues: vi.fn(),
    // L-1 fix: markReady removed — endpoint was dead code (WF-round5).
    finalize: vi.fn(),
    bindClinicalConfiguration: vi.fn(),
    recordQC: vi.fn(),
    revise: vi.fn(),
    downloadPdf: vi.fn(),
    markPrinted: vi.fn(),
  },
}));

vi.mock('../../../services/print', () => ({
  printService: {
    printLabResults: vi.fn(),
  },
}));

describe('LabReportWorkbench', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });
  });

  it('shows recent reports in a fresh lab session and opens the selected form', () => {
    const onOpenInstance = vi.fn();

    render(
              <ThemeProvider>
          <LabReportWorkbench
            selectedAppointment={null}
            templates={[]}
            templateResolution={null}
            templateResolutionLoading={false}
            reportHistory={[]}
            recentReports={[
              {
                id: 22,
                patient_id: 444,
                visit_id: 728,
                created_at: '2026-03-21T07:28:20.000Z',
                status: 'PRINTED',
                patient_snapshot: { full_name: 'Тестовый Пациент Регистратура' },
                template: { name: 'ОАК' },
                flagged_findings_count: 0,
                critical_findings_count: 0,
                max_flag_severity: 0,
              },
            ]}
            activeInstance={null}
            onInstanceChange={vi.fn()}
            onOpenInstance={onOpenInstance}
            onRefreshHistory={vi.fn()}
            onRefreshRecentReports={vi.fn()}
            onQueueChanged={vi.fn()}
            notify={vi.fn()}
          />
        </ThemeProvider>
    );

    expect(
      screen.getByText((content) =>
        content.includes('Выберите пациента из очереди или откройте уже существующий лабораторный отчёт')
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Недавние лабораторные отчёты')).toBeInTheDocument();
    expect(screen.getByText(/Тестовый Пациент Регистратура/i)).toBeInTheDocument();

    const reportButton = screen.getByText('ОАК').closest('button') as HTMLButtonElement;
    expect(reportButton).not.toBeNull();
    fireEvent.click(reportButton);

    expect(onOpenInstance).toHaveBeenCalledWith(22);
  });

  it('uses backend-provided action availability instead of local finalized status rules', () => {
    const source = fs.readFileSync(workbenchPath, 'utf8');

    // P-04 fix: hasLabReportAction вынесена в utils/labReportActions.js.
    // Проверяем, что основной файл импортирует её оттуда и использует.
    // STRAT#1: проверка canEdit/canFinalize/canRevise теперь делегирована
    // в useLabReportState hook, поэтому ищем либо в основном файле, либо
    // в хуке.
    expect(source).toContain('hasLabReportAction');
    expect(source).toContain('from \'./utils/labReportActions\'');

    const hookPath = path.resolve(__dirname, '../hooks/useLabReportState.ts');
    const hookSource = fs.readFileSync(hookPath, 'utf8');

    // Action availability flags должны быть EITHER в workbench OR в hook
    const actionFlags = [
      'const canEditActiveInstance = hasLabReportAction(activeInstance, \'edit\')',
      'const canFinalize = hasLabReportAction(activeInstance, \'finalize\')',
      'const canRevise = hasLabReportAction(activeInstance, \'revise\')',
    ];
    for (const flag of actionFlags) {
      const inWorkbench = source.includes(flag);
      const inHook = hookSource.includes(flag);
      expect(inWorkbench || inHook).toBe(true);
    }

    // SSOT-контракт: никаких status-стрингов в условиях видимости действий
    expect(source).not.toContain('activeInstance.status !== \'FINALIZED\' && activeInstance.status !== \'PRINTED\'');
    expect(source).not.toContain('activeInstance.status === \'FINALIZED\' || activeInstance.status === \'PRINTED\'');
  });

  it('does not invent draft status in the print payload when backend status is missing', () => {
    // LABPRINT-FE-001 (audit 3886, round 14): клиентский печатный payload
    // удалён — печать отправляет только report_instance_id (сервер
    // материализует бланк из БД).
    // Проверяем там, что status берётся как есть, без fallback на 'DRAFT'.
        const normalizePath = path.resolve(__dirname, '../utils/labReportNormalize.ts');
    const source = fs.readFileSync(normalizePath, 'utf8');

    // Клиентский печатный билдер удалён; статус печатного бланка
    // материализует сервер из персистентной записи.
    expect(source).not.toContain('buildLabPrintPayload');
    const workbenchSource = fs.readFileSync(workbenchPath, 'utf8');
    expect(workbenchSource).toContain('report_instance_id: Number(expectedInstanceId)');
  });

  it('does not auto-create or auto-open a report when exactly one template is allowed', async () => {
    const onOpenInstance = vi.fn();
    const notify = vi.fn();

    render(
              <ThemeProvider>
          <LabReportWorkbench
            selectedAppointment={{
              id: 17,
              patient_id: 444,
              visit_id: 728,
              patient_fio: 'Test Patient',
              service_codes: ['CBC'],
              service_details: [{ id: 5, code: 'CBC', name: 'CBC' }],
            }}
            templates={[
              {
                id: 3,
                name: 'CBC template',
                family: 'hematology',
                published_version_id: 33,
              },
            ]}
            templateResolution={{
              visit_id: 728,
              service_codes: ['CBC'],
              default_template: {
                id: 3,
                name: 'CBC template',
                family: 'hematology',
                published_version_id: 33,
              },
              allowed_templates: [
                {
                  id: 3,
                  name: 'CBC template',
                  family: 'hematology',
                  published_version_id: 33,
                },
              ],
              unmapped_service_codes: [],
            }}
            templateResolutionLoading={false}
            reportHistory={[]}
            recentReports={[]}
            activeInstance={null}
            onInstanceChange={vi.fn()}
            onOpenInstance={onOpenInstance}
            onRefreshHistory={vi.fn()}
            onRefreshRecentReports={vi.fn()}
            onQueueChanged={vi.fn()}
            notify={notify}
          />
        </ThemeProvider>
    );

    await screen.findByText((content) =>
      content.includes('Единственный допустимый отчёт найден')
    );
    expect(screen.getAllByText('CBC template')).toHaveLength(1);
    expect(screen.queryByText(/Рекомендуемый отчёт/)).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Создать отчёт' })).toBeEnabled();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(labReportingApi.createInstance).not.toHaveBeenCalled();
    expect(onOpenInstance).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalledWith(
      'success',
      expect.stringContaining('автоматически')
    );
  });

  it('does not auto-select a service-scoped template unless backend provides default_template', async () => {
    render(
              <ThemeProvider>
          <LabReportWorkbench
            selectedAppointment={{
              id: 17,
              patient_id: 444,
              visit_id: 728,
              patient_fio: 'Test Patient',
              service_codes: ['CBC'],
              service_details: [{ id: 5, code: 'CBC', name: 'CBC' }],
            }}
            templates={[
              {
                id: 3,
                name: 'CBC template',
                family: 'hematology',
                published_version_id: 33,
              },
            ]}
            templateResolution={{
              visit_id: 728,
              service_codes: ['CBC'],
              default_template: null,
              allowed_templates: [
                {
                  id: 3,
                  name: 'CBC template',
                  family: 'hematology',
                  published_version_id: 33,
                },
              ],
              unmapped_service_codes: [],
            }}
            templateResolutionLoading={false}
            reportHistory={[]}
            recentReports={[]}
            activeInstance={null}
            onInstanceChange={vi.fn()}
            onOpenInstance={vi.fn()}
            onRefreshHistory={vi.fn()}
            onRefreshRecentReports={vi.fn()}
            onQueueChanged={vi.fn()}
            notify={vi.fn()}
          />
        </ThemeProvider>
    );

    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(screen.getByRole('combobox').closest('div')?.querySelector('button')).toBeDisabled();
    expect(labReportingApi.createInstance).not.toHaveBeenCalled();
  });

  it('UX-AUDIT-QW1: requires confirm dialog before sending results to patient via Telegram', () => {
    // QW1 fix: handleNotifyPatient — необратимая отправка в Telegram.
    // Должен вызывать useConfirm() перед POST /telegram/send-lab-report-instance
    // (LABN-FE-001, audit 3886 round 10: instance-scoped PDF contract).
    const source = fs.readFileSync(workbenchPath, 'utf8');

    // Ищем функцию handleNotifyPatient и проверяем, что она вызывает confirm()
    const fnStart = source.indexOf('async function handleNotifyPatient()');
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = source.indexOf('\n  }', fnStart);
    const fnBody = source.slice(fnStart, fnEnd);

    expect(fnBody).toContain('await confirm(');
    // STRAT#9: строка мигрирована на t('confirm.notify_title')
    expect(fnBody).toContain("t('confirm.notify_title')");
    expect(fnBody).toContain("intent: 'warning'");
    // Действие не должно выполняться без подтверждения
    expect(fnBody).toContain('if (!ok) return;');
    // Не должен быть POST до confirm
    const postIndex = fnBody.indexOf("api.post('/telegram/send-lab-report-instance'");
    const confirmIndex = fnBody.indexOf('await confirm(');
    expect(postIndex).toBeGreaterThan(confirmIndex);
  });

  it('UX-AUDIT-FIX8: signer fields are collapsed in <details> by default', () => {
    // FIX8: 4 signer input fields (lab_technician_label/name,
    // approver_label/name) ранее всегда занимали vertical space.
    // Теперь свёрнуты в <details> с auto-expand когда отчёт нередактируем.
    const source = fs.readFileSync(workbenchPath, 'utf8');

    // Должен быть <details> с подсказкой "Подписи"
    expect(source).toContain('<details open={!canEditActiveInstance}>');
    expect(source).toContain('t(\'workbench.signatures\')');
    // Подсказка "только для чтения" когда не editable
    expect(source).toContain('t(\'workbench.signatures_readonly_hint\')');
    // Все 4 signer поля внутри details
    expect(source).toContain("'lab_technician_label', 'lab_technician_name', 'approver_label', 'approver_name'");
  });

  it('STRAT#9: all 3 confirm dialogs use t() from unified i18n', () => {
    // STRAT#9: finalize, revise, notify dialogs мигрированы на t()
    // i18n-unification: now uses unified useTranslation hook
    const source = fs.readFileSync(workbenchPath, 'utf8');

    // Import
    expect(source).toContain("from '../../i18n/useTranslation'");
    expect(source).toContain('useTranslation');

    // Finalize dialog
    expect(source).toContain("t('confirm.finalize_title')");
    expect(source).toContain("t('confirm.finalize_message')");
    expect(source).toContain("t('confirm.finalize_description')");
    expect(source).toContain("t('confirm.finalize_confirm')");

    const revisionDialog = fs.readFileSync(path.resolve(__dirname, '../ReportWorkflowPanel.tsx'), 'utf8');
    expect(revisionDialog).toContain("t('confirm.revise_title')");
    expect(revisionDialog).toContain("t('confirm.revise_message')");
    expect(revisionDialog).toContain("t('confirm.revise_description')");
    expect(revisionDialog).toContain("t('confirm.revise_confirm')");

    // Notify dialog
    expect(source).toContain("t('confirm.notify_title')");
    expect(source).toContain("t('confirm.notify_message')");
    expect(source).toContain("t('confirm.notify_description')");
    expect(source).toContain("t('confirm.notify_confirm')");

    // Все dialogs используют общий cancel label
    expect(source).toContain("t('confirm.cancel')");

    // Больше нет хардкоженных русских строк в confirm() calls
    expect(source).not.toContain("title: 'Утверждение отчёта'");
    expect(source).not.toContain("title: 'Создание исправленной версии'");
    expect(source).not.toContain("title: 'Отправка результатов пациенту'");
    expect(source).not.toContain("confirmLabel: 'Утвердить'");
    expect(source).not.toContain("confirmLabel: 'Создать версию'");
    expect(source).not.toContain("confirmLabel: 'Отправить'");
    expect(source).not.toContain("cancelLabel: 'Отмена'");
  });

  it('STRAT#13: notify() calls use t() for all hardcoded Russian messages', () => {
    // STRAT#13: все notify() с hardcoded русскими строками мигрированы на t()
    const source = fs.readFileSync(workbenchPath, 'utf8');

    // Success messages
    expect(source).toContain("t('success.report_created')");
    expect(source).toContain("t('success.draft_saved')");
    expect(source).toContain("t('success.draft_saved_in_progress')");
    expect(source).toContain("t('success.finalized')");
    expect(source).toContain("t('success.revised')");
    expect(source).toContain("t('success.notified')");

    // Error messages
    expect(source).toContain("t('errors.select_patient_template')");
    expect(source).toContain("t('errors.no_template_for_services')");
    expect(source).toContain("t('workbench.save_error')");
    expect(source).toContain("t('errors.print_failed')");
    expect(source).toContain("t('errors.notify_failed')");

    // Больше нет хардкоженных русских строк в notify() calls
    expect(source).not.toContain("notify('error', 'Выберите запись и шаблон.')");
    expect(source).not.toContain("notify('success', 'Черновик сохранён.')");
    expect(source).not.toContain("notify('success', 'Отчёт утверждён.')");
    expect(source).not.toContain("notify('success', 'Результаты отправлены пациенту через Telegram.')");
  });

  it('STRAT#19: JSX labels (print feedback, editor header, template resolution) use t()', () => {
    // STRAT#19: JSX strings мигрированы на t()
    const source = fs.readFileSync(workbenchPath, 'utf8');

    // Print feedback
    expect(source).toContain("t('workbench.print_sending')");
    expect(source).toContain("t('workbench.print_sent')");
    expect(source).toContain("t('workbench.print_pdf_failed')");
    expect(source).toContain("t('workbench.print_pdf_invalid')");
    expect(source).toContain("t('workbench.print_pdf_opened_confirm')");
    expect(source).toContain("t('workbench.print_unconfirmed')");
    expect(source).toContain("t('workbench.print_confirm_mark_printed')");
    expect(source).toContain("t('workbench.print_pdf_blocked')");

    // Editor header
    expect(source).toContain("t('workbench.title')");
    expect(source).toContain("t('workbench.select_patient_prompt')");
    expect(source).toContain("t('workbench.select_patient_short')");
    expect(source).toContain("t('workbench.patient_label')");
    expect(source).toContain("t('workbench.visit_services')");

    // Template resolution
    expect(source).toContain("t('workbench.resolving_templates')");
    expect(source).toContain("t('workbench.recommended_report')");
    expect(source).toContain("t('workbench.unmapped_services')");
    expect(source).toContain("t('workbench.no_template_found')");
    expect(source).toContain("t('workbench.no_template_hint')");
    expect(source).toContain("t('workbench.show_all_templates')");
    expect(source).toContain("t('workbench.create_report')");
    expect(source).toContain("t('workbench.creating_report')");

    // Больше нет хардкоженных русских строк в print feedback
    expect(source).not.toContain("'Отправляю лабораторный отчёт на печать...'");
    expect(source).not.toContain("'Не удалось сформировать PDF. Проверьте соединение и попробуйте снова.'");
    expect(source).not.toContain("'PDF сформирован некорректно. Обратитесь к администратору.'");
  });
});

describe('LabReportWorkbench draft save integrity (PR3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // custom/no-fake-timers-without-cleanup: fake timers из autosave-теста
  // обязаны возвращаться к real timers в hook, а не только в finally.
  afterEach(() => {
    vi.useRealTimers();
  });

  // vi.mock подменяет методы на vi.fn(), но статический тип остаётся от
  // реального labReportingApi — приводим к vi.fn для setup и инспекции.
  const mockedApi = labReportingApi as unknown as {
    getInstance: ReturnType<typeof vi.fn>;
    updateInstance: ReturnType<typeof vi.fn>;
    bulkSaveValues: ReturnType<typeof vi.fn>;
    finalize: ReturnType<typeof vi.fn>;
    bindClinicalConfiguration: ReturnType<typeof vi.fn>;
    recordQC: ReturnType<typeof vi.fn>;
    downloadPdf: ReturnType<typeof vi.fn>;
    markPrinted: ReturnType<typeof vi.fn>;
  };
  const mockedPrintService = printService as unknown as {
    printLabResults: ReturnType<typeof vi.fn>;
  };

  const reopenedDraftInstance = {
    id: 77,
    status: 'DRAFT',
    template_id: 3,
    patient_id: 444,
    updated_at: '2026-09-13T08:00:00.123456+00:00',
    signer_snapshot: {},
    available_actions: ['edit', 'save_draft', 'finalize'],
    critical_findings: [],
    sections: [
      {
        key: 'cbc',
        title: 'CBC',
        fields: [
          {
            field_key: 'wbc',
            label: 'Лейкоциты',
            value_type: 'text',
            value_text: '5.2',
            comment: 'утренний забор',
          },
          {
            field_key: 'hgb',
            label: 'Гемоглобин',
            value_type: 'numeric',
            value_text: '140',
            comment: null,
          },
        ],
      },
    ],
  };

  function renderWithActiveInstance(props: Record<string, unknown> = {}) {
    return render(
      <ThemeProvider>
        <LabReportWorkbench
          selectedAppointment={null}
          templates={[]}
          templateResolution={null}
          templateResolutionLoading={false}
          reportHistory={[]}
          recentReports={[]}
          activeInstance={reopenedDraftInstance}
          onInstanceChange={vi.fn()}
          onOpenInstance={vi.fn()}
          onRefreshHistory={vi.fn()}
          onRefreshRecentReports={vi.fn()}
          onQueueChanged={vi.fn()}
          notify={vi.fn()}
          {...props}
        />
      </ThemeProvider>
    );
  }

  it.each([
    {
      language: 'ru', save: 'Сохранить черновик', preview: 'Предпросмотр PDF', release: 'Утвердить',
      releaseTitle: 'Утверждение отчёта', releaseMessage: 'После утверждения отчёт становится неизменяемым.',
      released: 'Отчёт утверждён.', cancel: 'Отмена', print: 'Печать результата', notifyPatient: 'Отправить пациенту',
      revise: 'Исправленная версия', reviseTitle: 'Создание исправленной версии', reviseConfirm: 'Создать версию',
    },
    {
      language: 'uz-Cyrl', save: 'Қораламани сақлаш', preview: 'PDFни олдиндан кўриш', release: 'Тасдиқлаш',
      releaseTitle: 'Ҳисоботни тасдиқлаш', releaseMessage: 'Тасдиқлангандан кейин ҳисоботни ўзгартириб бўлмайди.',
      released: 'Ҳисобот тасдиқланди.', cancel: 'Бекор қилиш', print: 'Натижани чоп этиш', notifyPatient: 'Беморга юбориш',
      revise: 'Тузатилган версия', reviseTitle: 'Тузатилган версияни яратиш', reviseConfirm: 'Версия яратиш',
    },
    {
      language: 'uz-Latn', save: 'Qoralamani saqlash', preview: 'PDF ko‘rib chiqish', release: 'Tasdiqlash',
      releaseTitle: 'Hisobotni tasdiqlash', releaseMessage: 'Tasdiqlangandan so\'ng, hisobot o\'zgartirib bo\'lmaydigan bo\'ladi.',
      released: 'Hisobot tasdiqlandi.', cancel: 'Bekor qilish', print: 'Natijani chop etish', notifyPatient: 'Bemorga yuborish',
      revise: 'Tuzatilgan versiya', reviseTitle: 'Tuzatilgan versiya yaratish', reviseConfirm: 'Versiya yaratish',
    },
  ])('localizes the report actions, dialogs, and outcome in $language', async (labels) => {
    await i18n.changeLanguage(labels.language);
    try {
      const notify = vi.fn();
      const finalized = { ...reopenedDraftInstance, status: 'FINALIZED', available_actions: ['print', 'revise'] };
      mockedApi.finalize.mockResolvedValue(finalized);
      const draft = renderWithActiveInstance({
        activeInstance: { ...reopenedDraftInstance, available_actions: ['edit', 'save_draft', 'preview', 'finalize'] },
        notify,
      });

      expect(screen.getByRole('button', { name: labels.save })).toBeEnabled();
      expect(screen.getByRole('button', { name: labels.preview })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: labels.release }));
      const releaseDialog = within(await screen.findByRole('dialog', { name: labels.releaseTitle }));
      expect(releaseDialog.getByText(labels.releaseMessage)).toBeVisible();
      expect(releaseDialog.getByRole('button', { name: labels.cancel })).toBeEnabled();
      fireEvent.click(releaseDialog.getByRole('button', { name: labels.release }));
      await waitFor(() => expect(notify).toHaveBeenCalledWith('success', labels.released));
      expect(mockedApi.finalize).toHaveBeenCalledWith(reopenedDraftInstance.id, reopenedDraftInstance.updated_at);
      draft.unmount();

      renderWithActiveInstance({ activeInstance: finalized });
      expect(screen.getByRole('button', { name: labels.print })).toBeEnabled();
      expect(screen.getByRole('button', { name: labels.notifyPatient })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: labels.revise }));
      const reviseDialog = within(await screen.findByRole('dialog', { name: labels.reviseTitle }));
      expect(reviseDialog.getByRole('button', { name: labels.reviseConfirm })).toBeDisabled();
      fireEvent.click(reviseDialog.getByRole('button', { name: labels.cancel }));
      expect(screen.queryByRole('dialog', { name: labels.reviseTitle })).not.toBeInTheDocument();
    } finally {
      cleanup();
      await i18n.changeLanguage('ru');
    }
  });

  it.each([
    ['ru', 'Подписи', 'только для чтения', 'Подпись лаборанта', 'ФИО лаборанта', 'Подпись утверждающего', 'ФИО утверждающего'],
    ['uz-Cyrl', 'Имзолар', 'фақат ўқиш учун', 'Лаборант имзоси', 'Лаборантнинг Ф.И.Ш.', 'Тасдиқловчи ходимнинг имзоси', 'Тасдиқловчи ходимнинг Ф.И.Ш.'],
    ['uz-Latn', 'Imzolar', 'faqat o\'qish uchun', 'Laborant imzosi', 'Laborantning F.I.Sh.', 'Tasdiqlovchi xodimning imzosi', 'Tasdiqlovchi xodimning F.I.Sh.'],
  ])('localizes locked signer fields on a report in review in %s', async (language, title, readOnly, technician, technicianName, approver, approverName) => {
    await i18n.changeLanguage(language);
    try {
      renderWithActiveInstance({
        activeInstance: {
          ...reopenedDraftInstance,
          managed_release: true,
          status: 'IN_REVIEW',
          available_actions: ['preview'],
          signer_snapshot: {
            lab_technician_label: 'SYNTHETIC-TECHNICIAN-LABEL',
            lab_technician_name: 'SYNTHETIC-TECHNICIAN',
            approver_label: 'SYNTHETIC-APPROVER-LABEL',
            approver_name: 'SYNTHETIC-APPROVER',
          },
        },
      });

      expect(screen.getByText(title)).toBeVisible();
      expect(screen.getByText(`(${readOnly})`)).toBeVisible();
      for (const label of [technician, technicianName, approver, approverName]) {
        expect(screen.getByRole('textbox', { name: label })).toBeDisabled();
      }
      expect(screen.getByRole('textbox', { name: technicianName })).toHaveValue('SYNTHETIC-TECHNICIAN');
      expect(screen.getByRole('textbox', { name: approverName })).toHaveValue('SYNTHETIC-APPROVER');
    } finally {
      cleanup();
      await i18n.changeLanguage('ru');
    }
  });

  // ── LABPRINT (audit 3886, round 14) ─────────────────────────────────
  it('LABPRINT-FE-003: an ambiguous 2xx ACK does not mark printed, does not fall back and does not blind-retry', async () => {
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({
      success: false,
      ambiguous: true,
      error: 'print_ack_unconfirmed',
    } as never);
    mockedApi.downloadPdf.mockReset();
    mockedApi.markPrinted.mockReset();
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedPrintService.printLabResults).toHaveBeenCalledTimes(1));
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    // Известно только «подтверждения нет»: задание могло встать в очередь —
    // никакого слепого повтора и никакого PDF-фолбэка/статуса.
    expect(mockedApi.downloadPdf).not.toHaveBeenCalled();
    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
    expect(screen.getByText(/не подтверждён/)).toBeInTheDocument();
  });

  it('LABPRINT-FE-001: the direct print call carries ONLY the report_instance_id', async () => {
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({ success: true } as never);
    mockedApi.markPrinted.mockReset().mockResolvedValue({
      ...reopenedDraftInstance,
      status: 'PRINTED',
    });
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedPrintService.printLabResults).toHaveBeenCalledTimes(1));

    // До фикса: workbench собирал в браузере целый бланк
    // (buildLabPrintPayload) с результатами и снапшотами пациента.
    expect(mockedPrintService.printLabResults).toHaveBeenCalledWith({
      report_instance_id: 77,
    });
    expect(mockedApi.markPrinted).toHaveBeenCalledWith(77);
  });

  it('LABPRINT-FE-002: the prepared PDF fallback opens ONLY on the explicit follow-up click and never marks printed by itself', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => makeReservedWindow());
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({
      success: false,
      error: 'printer offline',
    } as never);
    Object.defineProperty(URL, 'createObjectURL', {
      writable: true,
      configurable: true,
      value: vi.fn(() => 'blob:lab-pdf'),
    });
    mockedApi.downloadPdf.mockReset().mockResolvedValue(new Blob(['%PDF-synthetic'], { type: 'application/pdf' }));
    mockedApi.markPrinted.mockReset().mockResolvedValue({
      ...reopenedDraftInstance,
      status: 'PRINTED',
    });
    const onRefreshHistory = vi.fn();
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
      onRefreshHistory,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedApi.downloadPdf).toHaveBeenCalled());
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    // RETRO-3970-01: подготовка фолбэка НЕ открывает вкладку сама — старый
    // noopener window.open возвращал null даже при успехе, так что открытая
    // вкладка не могла попасть в подтверждение LABPRINT-FE-002.
    expect(openSpy).not.toHaveBeenCalled();
    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Открыть PDF для печати' })).toBeInTheDocument();

    // Явный второй клик — новая user activation: резервация в жесте,
    // навигация зарезервированной вкладки на blob-URL.
    fireEvent.click(screen.getByRole('button', { name: 'Открыть PDF для печати' }));
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0]).toEqual(['', '_blank']);
    const reserved = openSpy.mock.results[0].value as {
      close: ReturnType<typeof vi.fn>;
      opener: unknown;
      location: { href: string };
    };
    expect(reserved.location.href).toBe('blob:lab-pdf');
    expect(reserved.opener).toBeNull();
    // Открытая PDF-вкладка — НЕ физическая печать: до подтверждения
    // оператора статус не меняется.
    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Отметить как напечатанное' })).toBeInTheDocument();

    // Явное подтверждение оператора — единственный путь к PRINTED.
    fireEvent.click(screen.getByRole('button', { name: 'Отметить как напечатанное' }));
    await waitFor(() => expect(mockedApi.markPrinted).toHaveBeenCalledWith(77));
    await waitFor(() => expect(onRefreshHistory).toHaveBeenCalled());
    expect(screen.getByText(/Отчёт отмечен как напечатанный/)).toBeInTheDocument();
  });

  it('RETRO-3970-01 review: the prepared PDF expires with its 60s budget — no dead link, no confirm path', async () => {
    vi.useFakeTimers();
    try {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => makeReservedWindow());
      mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({
        success: false,
        error: 'printer offline',
      } as never);
      Object.defineProperty(URL, 'createObjectURL', {
        writable: true,
        configurable: true,
        value: vi.fn(() => 'blob:lab-pdf'),
      });
      const revokeSpy = vi.fn();
      Object.defineProperty(URL, 'revokeObjectURL', {
        writable: true,
        configurable: true,
        value: revokeSpy,
      });
      mockedApi.downloadPdf.mockReset().mockResolvedValue(new Blob(['%PDF-synthetic'], { type: 'application/pdf' }));
      mockedApi.markPrinted.mockReset();
      renderWithActiveInstance({
        activeInstance: {
          ...reopenedDraftInstance,
          status: 'FINALIZED',
          available_actions: ['print'],
        },
      });

      fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(screen.getByRole('button', { name: 'Открыть PDF для печати' })).toBeInTheDocument();

      // The 60s object-URL budget expires the PREPARATION itself: the open
      // action dies with the dead link and the printed-confirmation never
      // arms for a document that can no longer be shown.
      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(revokeSpy).toHaveBeenCalledWith('blob:lab-pdf');
      expect(screen.queryByRole('button', { name: 'Открыть PDF для печати' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Отметить как напечатанное' })).toBeNull();
      expect(mockedApi.markPrinted).not.toHaveBeenCalled();
      expect(screen.getByText(/устарела/)).toBeInTheDocument();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('RETRO-3970-01 review: a zero-byte PDF is rejected before the prepare step', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => makeReservedWindow());
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({
      success: false,
      error: 'printer offline',
    } as never);
    mockedApi.downloadPdf.mockReset().mockResolvedValue(new Blob([], { type: 'application/pdf' }));
    mockedApi.markPrinted.mockReset();
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedApi.downloadPdf).toHaveBeenCalled());
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(openSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Открыть PDF для печати' })).toBeNull();
    expect(screen.getByText(/сформирован некорректно/)).toBeInTheDocument();
    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
  });

  it('RETRO-3970-01 (d): successful direct print opens NO popup and prepares no PDF tab', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => makeReservedWindow());
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({ success: true } as never);
    mockedApi.downloadPdf.mockReset();
    mockedApi.markPrinted.mockReset().mockResolvedValue({
      ...reopenedDraftInstance,
      status: 'PRINTED',
    });
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedPrintService.printLabResults).toHaveBeenCalledTimes(1));
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(mockedApi.markPrinted).toHaveBeenCalledWith(77));

    // Прямая печать успешна: ни вкладки, ни подготовленного PDF.
    expect(openSpy).not.toHaveBeenCalled();
    expect(mockedApi.downloadPdf).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Открыть PDF для печати' })).toBeNull();
    expect(screen.getByText(/отправлен на печать/)).toBeInTheDocument();
  });

  it('RETRO-3970-01: a blocked explicit PDF open reports honestly, keeps the fallback actionable and never marks printed', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => makeReservedWindow());
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({
      success: false,
      error: 'printer offline',
    } as never);
    Object.defineProperty(URL, 'createObjectURL', {
      writable: true,
      configurable: true,
      value: vi.fn(() => 'blob:lab-pdf'),
    });
    mockedApi.downloadPdf.mockReset().mockResolvedValue(new Blob(['%PDF-synthetic'], { type: 'application/pdf' }));
    mockedApi.markPrinted.mockReset();
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedApi.downloadPdf).toHaveBeenCalled());
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    // True blocked reservation on the explicit click (null — no noopener lie).
    (openSpy as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
    fireEvent.click(screen.getByRole('button', { name: 'Открыть PDF для печати' }));
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Отметить как напечатанное' })).toBeNull();
    expect(screen.getByText(/заблокирована/)).toBeInTheDocument();
    // The fallback stays actionable: the operator can retry the open.
    fireEvent.click(screen.getByRole('button', { name: 'Открыть PDF для печати' }));
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Отметить как напечатанное' })).toBeInTheDocument();
    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
  });

  it('RETRO-3970-01 (e): the prepared fallback belongs to its report only — switching reports drops it', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => makeReservedWindow());
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({
      success: false,
      error: 'printer offline',
    } as never);
    Object.defineProperty(URL, 'createObjectURL', {
      writable: true,
      configurable: true,
      value: vi.fn(() => 'blob:lab-pdf'),
    });
    mockedApi.downloadPdf.mockReset().mockResolvedValue(new Blob(['%PDF-synthetic'], { type: 'application/pdf' }));
    mockedApi.markPrinted.mockReset();
    const { rerender } = renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        id: 77,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedApi.downloadPdf).toHaveBeenCalled());
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Открыть PDF для печати' })).toBeInTheDocument();

    // The operator switches to another report before the explicit open.
    rerender(
      <ThemeProvider>
        <LabReportWorkbench
          selectedAppointment={null}
          templates={[]}
          templateResolution={null}
          templateResolutionLoading={false}
          reportHistory={[]}
          recentReports={[]}
          activeInstance={{ ...reopenedDraftInstance, id: 78, status: 'FINALIZED', available_actions: ['print'] }}
          onInstanceChange={vi.fn()}
          onOpenInstance={vi.fn()}
          onRefreshHistory={vi.fn()}
          onRefreshRecentReports={vi.fn()}
          onQueueChanged={vi.fn()}
          notify={vi.fn()}
        />
      </ThemeProvider>
    );

    // The stale prepared PDF is dropped: no open button, no popup, no
    // status write for the old report.
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Открыть PDF для печати' })).toBeNull();
    });
    expect(openSpy).not.toHaveBeenCalled();
    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
  });

  it('locks report values and signer inputs while another report is loading', () => {
    renderWithActiveInstance({ instanceTransitionPending: true });

    expect(screen.getByLabelText('Результат: Лейкоциты')).toBeDisabled();
    expect(screen.getByLabelText('ФИО лаборанта')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Сохранить черновик' })).toBeDisabled();
  });

  it.each([
    { enteredValue: '25', expectedValue: '25', expectedMethod: 'SYNTHETIC_METHOD' },
    { enteredValue: '', expectedValue: null, expectedMethod: undefined },
  ])('keeps the recorded lab method only for a measured result ($enteredValue)', async ({
    enteredValue, expectedValue, expectedMethod,
  }) => {
    const section = reopenedDraftInstance.sections[0];
    const instance = {
      ...reopenedDraftInstance,
      sections: [{
        ...section,
        fields: section.fields.map((field) => field.field_key === 'hgb' ? {
          ...field,
          value_text: '10',
          method_code: 'SYNTHETIC_METHOD',
          import_origin: { source_row: 2 },
        } : field),
      }],
    };
    const onInstanceChange = vi.fn();
    mockedApi.bulkSaveValues.mockResolvedValue({
      instance: { ...instance, updated_at: '2026-09-13T08:00:05.000000+00:00' },
    });

    renderWithActiveInstance({ activeInstance: instance, onInstanceChange });
    fireEvent.change(screen.getByLabelText('Результат: Гемоглобин'), {
      target: { value: enteredValue },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));

    await waitFor(() => expect(onInstanceChange).toHaveBeenCalled());
    const values = mockedApi.bulkSaveValues.mock.calls[0][1] as Array<Record<string, unknown>>;
    const corrected = values.find((value) => value.field_key === 'hgb');
    expect(corrected?.value_text).toBe(expectedValue);
    expect(corrected?.method_code).toBe(expectedMethod);
    expect(corrected).not.toHaveProperty('import_origin');
  });

  it('asks for the configured method for a new manual measurement and saves the selected method', async () => {
    const section = reopenedDraftInstance.sections[0];
    const instance = {
      ...reopenedDraftInstance,
      sections: [{
        ...section,
        fields: section.fields.map((field) => field.field_key === 'hgb' ? {
          ...field,
          value_text: '',
          measurement_methods: ['SYNTHETIC-METHOD', 'SECOND-METHOD'],
        } : field),
      }],
    };
    const onInstanceChange = vi.fn();
    mockedApi.bulkSaveValues.mockResolvedValue({
      instance: { ...instance, updated_at: '2026-09-13T08:00:05.000000+00:00' },
    });

    renderWithActiveInstance({ activeInstance: instance, onInstanceChange });
    const method = screen.getByRole('combobox', { name: 'Метод измерения: Гемоглобин' });
    expect(method).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Результат: Гемоглобин'), { target: { value: '25' } });
    expect(method).toHaveAttribute('aria-required', 'true');
    fireEvent.change(method, { target: { value: 'SYNTHETIC-METHOD' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));

    await waitFor(() => expect(onInstanceChange).toHaveBeenCalled());
    const values = mockedApi.bulkSaveValues.mock.calls[0][1] as Array<Record<string, unknown>>;
    expect(values.find((value) => value.field_key === 'hgb')).toMatchObject({
      value_text: '25',
      method_code: 'SYNTHETIC-METHOD',
    });
  });

  it('binds only the visible saved draft to approved settings without finalizing it', async () => {
    const instance = {
      ...reopenedDraftInstance,
      managed_release: false,
      release_holds: ['clinical_configuration_required'],
      available_actions: ['edit', 'save_draft', 'bind_clinical_configuration'],
    };
    const bound = { ...instance, managed_release: true, status: 'IN_PROGRESS' };
    const onInstanceChange = vi.fn();
    mockedApi.bindClinicalConfiguration.mockResolvedValueOnce(bound);

    renderWithActiveInstance({ activeInstance: instance, onInstanceChange });
    const bind = screen.getByRole('button', { name: 'Применить утверждённые настройки' });
    expect(bind).toBeEnabled();
    fireEvent.click(bind);

    await waitFor(() => expect(onInstanceChange).toHaveBeenCalledWith(bound, expect.objectContaining({
      kind: 'update', expectedInstanceId: instance.id,
    })));
    expect(mockedApi.bindClinicalConfiguration).toHaveBeenCalledWith(instance.id, instance.updated_at);
    expect(mockedApi.finalize).not.toHaveBeenCalled();
  });

  it('sends the hydrated per-field comment when saving a reopened draft', async () => {
    const onInstanceChange = vi.fn();
    mockedApi.bulkSaveValues.mockResolvedValue({
      instance: { ...reopenedDraftInstance, updated_at: '2026-09-13T08:00:05.000000+00:00' },
    });

    renderWithActiveInstance({ onInstanceChange });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));

    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalled());
    // Дочищаем всю цепочку сохранения, чтобы её «хвост» не выполнялся
    // посреди следующего теста (моки общие на файл).
    await act(async () => {
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
    });

    const payload = mockedApi.bulkSaveValues.mock.calls[0][1] as Array<
      Record<string, unknown>
    >;
    const wbcItem = payload.find((item) => item.field_key === 'wbc');
    expect(wbcItem?.comment).toBe('утренний забор');
    expect(onInstanceChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: 77 }),
      {
        kind: 'update',
        expectedInstanceId: 77,
        operation: { epoch: 0, selectionKey: null, patientId: null },
      },
    );
  });

  it('keeps microsecond version tokens opaque across signer and values saves', async () => {
    const signerResponseUpdated = '2026-09-13T08:00:05.654321+00:00';
    mockedApi.updateInstance.mockResolvedValue({
      ...reopenedDraftInstance,
      updated_at: signerResponseUpdated,
      signer_snapshot: { lab_technician_name: 'Иванов И.И.' },
    });
    mockedApi.bulkSaveValues.mockResolvedValue({
      instance: { ...reopenedDraftInstance, updated_at: '2026-09-13T08:00:06.000000+00:00' },
    });

    renderWithActiveInstance();
    fireEvent.click(screen.getByText('Подписи'));
    fireEvent.change(screen.getByLabelText('ФИО лаборанта'), {
      target: { value: 'Иванов И.И.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));

    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalled());

    // Последовательное сохранение signer -> values: bulk обязан использовать
    // updated_at из ответа первого запроса, иначе получит 409 от себя самого.
    // Ассертим последний вызов: тестовые моки общие на файл, и «хвосты»
    // цепочек предыдущих тестов могут добавлять более ранние вызовы.
    const bulkCalls = mockedApi.bulkSaveValues.mock.calls;
    const ownBulkCall = bulkCalls[bulkCalls.length - 1];
    expect(mockedApi.updateInstance).toHaveBeenCalledWith(
      77,
      { signer_snapshot: expect.objectContaining({ lab_technician_name: 'Иванов И.И.' }) },
      '2026-09-13T08:00:00.123456+00:00',
      expect.any(String),
    );
    expect(ownBulkCall[2]).toBe(signerResponseUpdated);
  });

  it('reuses the committed signer token when bulk save fails and is retried', async () => {
    const signerUpdatedAt = '2026-09-13T08:00:05.654321+00:00';
    const acceptedUpdatedAt = '2026-09-13T08:00:06.654321+00:00';
    const onInstanceChange = vi.fn();
    const registerDirtySource = vi.fn(
      (_source: { id: string; isDirty: () => boolean; save: () => Promise<void> }) => vi.fn(),
    );
    mockedApi.updateInstance.mockReset().mockResolvedValue({
      ...reopenedDraftInstance,
      updated_at: signerUpdatedAt,
      signer_snapshot: { lab_technician_name: 'Иванов И.И.' },
    });
    mockedApi.bulkSaveValues
      .mockReset()
      .mockRejectedValueOnce(new Error('bulk failed'))
      .mockResolvedValueOnce({
        instance: {
          ...reopenedDraftInstance,
          updated_at: acceptedUpdatedAt,
          signer_snapshot: { lab_technician_name: 'Иванов И.И.' },
        },
      });

    renderWithActiveInstance({ onInstanceChange, registerDirtySource });
    fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
      target: { value: '6.8' },
    });
    fireEvent.click(screen.getByText('Подписи'));
    fireEvent.change(screen.getByLabelText('ФИО лаборанта'), {
      target: { value: 'Иванов И.И.' },
    });
    await waitFor(() => expect(registerDirtySource).toHaveBeenCalledTimes(1));
    const source = registerDirtySource.mock.calls[0][0] as { save: () => Promise<void> };

    let firstError: unknown;
    await act(async () => {
      try {
        await source.save();
      } catch (error) {
        firstError = error;
      }
    });
    expect(firstError).toEqual(new Error('bulk failed'));

    await act(async () => {
      await source.save();
    });

    expect(mockedApi.updateInstance).toHaveBeenCalledTimes(1);
    expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(2);
    expect(mockedApi.bulkSaveValues.mock.calls[0][2]).toBe(signerUpdatedAt);
    expect(mockedApi.bulkSaveValues.mock.calls[1]).toEqual(mockedApi.bulkSaveValues.mock.calls[0]);
    expect(
      (mockedApi.bulkSaveValues.mock.calls[1][1] as Array<Record<string, unknown>>)
        .find((item) => item.field_key === 'wbc')?.value_text,
    ).toBe('6.8');
    expect(onInstanceChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ updated_at: acceptedUpdatedAt }),
      expect.objectContaining({ kind: 'update', expectedInstanceId: 77 }),
    );
  });

  it('replays a metadata write after losing its response and uses the confirmed token for values', async () => {
    const signerUpdatedAt = '2026-09-13T08:00:05.654321+00:00';
    const committed = {
      ...reopenedDraftInstance,
      updated_at: signerUpdatedAt,
      signer_snapshot: { lab_technician_name: 'SYNTHETIC-SIGNER' },
    };
    mockedApi.updateInstance.mockReset()
      .mockRejectedValueOnce(new TypeError('Response lost after commit'))
      .mockResolvedValueOnce(committed);
    mockedApi.bulkSaveValues.mockReset().mockResolvedValueOnce({
      instance: { ...committed, updated_at: '2026-09-13T08:00:06.654321+00:00' },
    });

    renderWithActiveInstance();
    fireEvent.change(screen.getByLabelText('ФИО лаборанта'), { target: { value: 'SYNTHETIC-SIGNER' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    });
    const retry = screen.getByRole('button', { name: /повторить/i });
    expect(retry).toBeEnabled();
    expect(mockedApi.bulkSaveValues).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(retry); });

    expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(1);
    const [metadataWrite, metadataRetry] = mockedApi.updateInstance.mock.calls;
    const valuesWrite = mockedApi.bulkSaveValues.mock.calls[0];
    expect(metadataRetry).toEqual(metadataWrite);
    expect(metadataWrite[3]).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(valuesWrite[2]).toBe(signerUpdatedAt);
    expect(valuesWrite[3]).not.toBe(metadataWrite[3]);
  });

  it('reconciles a lost values response without overwriting newer edits or allowing navigation', async () => {
    const firstUpdatedAt = '2026-09-13T08:00:12.123456+00:00';
    const secondUpdatedAt = '2026-09-13T08:00:13.123456+00:00';
    const notify = vi.fn();
    const registerDirtySource = vi.fn(
      (_source: { id: string; isDirty: () => boolean; save: () => Promise<void> }) => vi.fn(),
    );
    const reportVersion = (value: string, updatedAt: string) => ({
      ...reopenedDraftInstance,
      updated_at: updatedAt,
      sections: reopenedDraftInstance.sections.map((section) => ({
        ...section,
        fields: section.fields.map((field) => field.field_key === 'wbc' ? { ...field, value_text: value } : field),
      })),
    });
    mockedApi.bulkSaveValues.mockReset()
      .mockRejectedValueOnce(new TypeError('Response lost after commit'))
      .mockResolvedValueOnce({ instance: reportVersion('6.1', firstUpdatedAt) })
      .mockResolvedValueOnce({ instance: reportVersion('6.2', secondUpdatedAt) });

    renderWithActiveInstance({ registerDirtySource, notify });
    const input = screen.getByLabelText('Результат: Лейкоциты');
    fireEvent.change(input, { target: { value: '6.1' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    });
    const retry = screen.getByRole('button', { name: /повторить/i });
    expect(retry).toBeEnabled();
    fireEvent.change(input, { target: { value: '6.2' } });

    const source = registerDirtySource.mock.calls[0][0];
    await act(async () => {
      await expect(source.save()).rejects.toBeInstanceOf(Error);
    });
    const [valuesWrite, valuesRetry] = mockedApi.bulkSaveValues.mock.calls;
    expect(valuesRetry).toEqual(valuesWrite);
    expect(input).toHaveValue('6.2');
    expect(source.isDirty()).toBe(true);
    expect(screen.getByRole('status')).toHaveTextContent(/несохранённые изменения/i);
    expect(notify).not.toHaveBeenCalledWith('success', expect.any(String));

    await act(async () => { await source.save(); });
    const nextWrite = mockedApi.bulkSaveValues.mock.calls[2];
    expect(nextWrite[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ field_key: 'wbc', value_text: '6.2' }),
    ]));
    expect(nextWrite[2]).toBe(firstUpdatedAt);
    expect(nextWrite[3]).not.toBe(valuesWrite[3]);
    expect(source.isDirty()).toBe(false);
  });

  it('clears a partial signer commit after the active instance changes', async () => {
    const registerDirtySource = vi.fn(
      (_source: { id: string; isDirty: () => boolean; save: () => Promise<void> }) => vi.fn(),
    );
    mockedApi.updateInstance.mockReset().mockImplementation(async (id: number) => ({
      ...reopenedDraftInstance,
      id,
      updated_at: `2026-09-13T08:00:0${id === 77 ? '5' : '6'}.000000+00:00`,
      signer_snapshot: { lab_technician_name: 'Иванов И.И.' },
    }));
    mockedApi.bulkSaveValues
      .mockReset()
      .mockRejectedValueOnce(new Error('bulk failed'))
      .mockResolvedValueOnce({
        instance: { ...reopenedDraftInstance, updated_at: '2026-09-13T08:00:07.000000+00:00' },
      });
    const baseProps = {
      selectedAppointment: null,
      templates: [],
      templateResolution: null,
      templateResolutionLoading: false,
      reportHistory: [],
      recentReports: [],
      onInstanceChange: vi.fn(),
      onOpenInstance: vi.fn(),
      onRefreshHistory: vi.fn(),
      onRefreshRecentReports: vi.fn(),
      onQueueChanged: vi.fn(),
      notify: vi.fn(),
      registerDirtySource,
    };
    const utils = render(
      <ThemeProvider>
        <LabReportWorkbench {...baseProps} activeInstance={reopenedDraftInstance} />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByText('Подписи'));
    fireEvent.change(screen.getByLabelText('ФИО лаборанта'), {
      target: { value: 'Иванов И.И.' },
    });
    await waitFor(() => expect(registerDirtySource).toHaveBeenCalledTimes(1));
    const source = registerDirtySource.mock.calls[0][0] as { save: () => Promise<void> };
    await act(async () => {
      try { await source.save(); } catch { /* expected */ }
    });

    utils.rerender(
      <ThemeProvider>
        <LabReportWorkbench {...baseProps} activeInstance={{ ...reopenedDraftInstance, id: 78 }} />
      </ThemeProvider>,
    );
    utils.rerender(
      <ThemeProvider>
        <LabReportWorkbench {...baseProps} activeInstance={reopenedDraftInstance} />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByText('Подписи'));
    fireEvent.change(screen.getByLabelText('ФИО лаборанта'), {
      target: { value: 'Иванов И.И.' },
    });
    await act(async () => {
      await source.save();
    });

    expect(mockedApi.updateInstance).toHaveBeenCalledTimes(2);
  });

  it('retries from the bulk token committed before a stale context result', async () => {
    let resolveFirstBulk: ((value: unknown) => void) | null = null;
    const firstBulk = new Promise((resolve) => { resolveFirstBulk = resolve; });
    let operation = { epoch: 1, selectionKey: 'instance:77', patientId: 444 };
    const registerDirtySource = vi.fn(
      (_source: { id: string; isDirty: () => boolean; save: () => Promise<void> }) => vi.fn(),
    );
    mockedApi.updateInstance.mockReset();
    mockedApi.bulkSaveValues
      .mockReset()
      .mockImplementationOnce(() => firstBulk)
      .mockResolvedValueOnce({
        instance: { ...reopenedDraftInstance, updated_at: '2026-09-13T08:00:09.000000+00:00' },
      });
    renderWithActiveInstance({ registerDirtySource, getOperationContext: () => operation });
    fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
      target: { value: '7.2' },
    });
    await waitFor(() => expect(registerDirtySource).toHaveBeenCalledTimes(1));
    const source = registerDirtySource.mock.calls[0][0] as { save: () => Promise<void> };
    let firstError: unknown;
    const firstSave = act(async () => {
      try { await source.save(); } catch (error) { firstError = error; }
    });
    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(1));
    operation = { ...operation, epoch: 2 };
    await act(async () => {
      resolveFirstBulk?.({
        instance: { ...reopenedDraftInstance, updated_at: '2026-09-13T08:00:08.000000+00:00' },
      });
      await Promise.resolve();
    });
    await firstSave;
    expect(firstError).toBeInstanceOf(Error);

    await act(async () => {
      await source.save();
    });
    expect(mockedApi.bulkSaveValues.mock.calls[1][2]).toBe('2026-09-13T08:00:08.000000+00:00');
  });

  it('keeps typing during a manual save and uses the accepted version for the newer edit', async () => {
    let resolveBulk: ((value: unknown) => void) | undefined;
    const phaseOne = new Promise((resolve) => { resolveBulk = resolve; });
    const updatedAt = '2026-09-13T08:00:10.000000+00:00';
    const reportVersion = (value: string, token: string) => ({
      ...reopenedDraftInstance,
      updated_at: token,
      sections: reopenedDraftInstance.sections.map((section) => ({
        ...section,
        fields: section.fields.map((field) => ({ ...field, value_text: value })),
      })),
    });
    mockedApi.bulkSaveValues.mockReset()
      .mockImplementationOnce(() => phaseOne)
      .mockResolvedValueOnce({ instance: reportVersion('6.2', '2026-09-13T08:00:11.000000+00:00') });
    renderWithActiveInstance();
    const input = screen.getByLabelText('Результат: Лейкоциты') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '6.1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(1));
    expect(input).toBeEnabled();
    expect(screen.getByLabelText('ФИО лаборанта')).toBeEnabled();
    act(() => { input.focus(); });
    fireEvent.change(input, { target: { value: '6.2' } });
    input.setSelectionRange(2, 2);
    await act(async () => { resolveBulk?.({ instance: reportVersion('6.1', updatedAt) }); });
    expect(input).toHaveValue('6.2');
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(2);
    expect(screen.getByRole('status')).toHaveTextContent(/несохранённые изменения/i);

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(2));
    expect(mockedApi.bulkSaveValues.mock.calls[1][2]).toBe(updatedAt);
    expect(mockedApi.bulkSaveValues.mock.calls[1][1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ field_key: 'wbc', value_text: '6.2' }),
    ]));
  });

  it('compares a stale draft and keeps local edits without overwriting untouched server fields', async () => {
    const updatedAt = '2026-09-13T08:01:00.123456+00:00';
    const serverReport = {
      ...reopenedDraftInstance,
      updated_at: updatedAt,
      sections: reopenedDraftInstance.sections.map((section) => ({
        ...section,
        fields: section.fields.map((field) => ({
          ...field,
          value_text: field.field_key === 'wbc' ? '7.1' : '145',
        })),
      })),
    };
    mockedApi.bulkSaveValues.mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('Version conflict'), { status: 409 }))
      .mockResolvedValueOnce({ instance: serverReport });
    mockedApi.getInstance.mockReset().mockResolvedValueOnce(serverReport);
    renderWithActiveInstance();

    fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), { target: { value: '6.3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Сравнить версии' }));
    expect(await screen.findByRole('table', { name: 'Изменения в бланке' })).toBeInTheDocument();
    expect(screen.getByText('Изменено в обеих версиях')).toBeInTheDocument();
    expect(screen.getByLabelText('Результат: Лейкоциты')).toHaveValue('6.3');
    fireEvent.click(screen.getByRole('button', { name: 'Перенести мои правки' }));
    expect(screen.getByLabelText('Результат: Лейкоциты')).toHaveValue('6.3');
    expect(screen.getByLabelText('Результат: Гемоглобин')).toHaveValue('145');

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(2));
    expect(mockedApi.bulkSaveValues.mock.calls[1][2]).toBe(updatedAt);
    expect(mockedApi.bulkSaveValues.mock.calls[1][1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ field_key: 'wbc', value_text: '6.3' }),
      expect.objectContaining({ field_key: 'hgb', value_text: '145' }),
    ]));
  });

  it('does not open a stale PDF fallback after the report context changes', async () => {
    let resolvePrint: ((value: unknown) => void) | null = null;
    let operation = { epoch: 1, selectionKey: 'instance:77', patientId: 444 };
    mockedPrintService.printLabResults.mockReset().mockImplementationOnce(() => new Promise((resolve) => {
      resolvePrint = resolve;
    }));
    mockedApi.downloadPdf.mockReset();
    mockedApi.markPrinted.mockReset();
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
      getOperationContext: () => operation,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedPrintService.printLabResults).toHaveBeenCalledTimes(1));
    operation = { ...operation, epoch: 2 };
    await act(async () => {
      resolvePrint?.({ success: false, error: 'printer offline' });
      await Promise.resolve();
    });

    expect(mockedApi.downloadPdf).not.toHaveBeenCalled();
    expect(mockedApi.markPrinted).not.toHaveBeenCalled();
    expect(screen.queryByText('Отправляю лабораторный отчёт на печать...')).toBeNull();
  });

  it('reports a failed print-status audit even after navigation changed context', async () => {
    let rejectMarkPrinted: ((reason?: unknown) => void) | null = null;
    let operation = { epoch: 1, selectionKey: 'instance:77', patientId: 444 };
    const notify = vi.fn();
    mockedPrintService.printLabResults.mockReset().mockResolvedValueOnce({ success: true });
    mockedApi.markPrinted.mockReset().mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectMarkPrinted = reject;
    }));
    renderWithActiveInstance({
      activeInstance: {
        ...reopenedDraftInstance,
        status: 'FINALIZED',
        available_actions: ['print'],
      },
      getOperationContext: () => operation,
      notify,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
    await waitFor(() => expect(mockedApi.markPrinted).toHaveBeenCalledWith(77));
    operation = { ...operation, epoch: 2 };
    await act(async () => {
      rejectMarkPrinted?.(new Error('audit unavailable'));
      await Promise.resolve();
    });

    expect(notify).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('статус печати не сохранился'),
    );
  });

  it('does not let the first print timer clear feedback from a second print', async () => {
    vi.useFakeTimers();
    try {
      let resolveSecondPrint: ((value: unknown) => void) | null = null;
      mockedPrintService.printLabResults
        .mockReset()
        .mockResolvedValueOnce({ success: true })
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveSecondPrint = resolve;
        }));
      mockedApi.markPrinted.mockReset().mockResolvedValue({
        ...reopenedDraftInstance,
        status: 'PRINTED',
        available_actions: ['print'],
      });
      renderWithActiveInstance({
        activeInstance: {
          ...reopenedDraftInstance,
          status: 'FINALIZED',
          available_actions: ['print'],
        },
      });

      fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(screen.getByText(/Лабораторный отчёт отправлен на печать/)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

      fireEvent.click(screen.getByRole('button', { name: 'Печать результата' }));
      expect(screen.getByText('Отправляю лабораторный отчёт на печать...')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(screen.getByText('Отправляю лабораторный отчёт на печать...')).toBeInTheDocument();

      await act(async () => {
        resolveSecondPrint?.({ success: true });
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not surface an autosave confirmation for a failed autosave', async () => {
    vi.useFakeTimers();
    try {
      // Все autosave-попытки в этом тесте неудачны: base после неудачи всё
      // равно ставит lastAutoSave, исправленный код — нет.
      mockedApi.bulkSaveValues.mockRejectedValue(
        Object.assign(new Error('SYNTHETIC report version conflict'), { status: 409 })
      );

      const utils = renderWithActiveInstance();
      fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
        target: { value: '6.5' },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(mockedApi.bulkSaveValues.mock.calls.length).toBeGreaterThanOrEqual(1);
      // Dirty/retry состояние сохранено: введённое значение не откатилось.
      expect(screen.getByLabelText('Результат: Лейкоциты')).toHaveValue('6.5');

      // Смена активного бланка сбрасывает dirty, но lastAutoSave от
      // НЕУДАЧНОГО autosave не должен «переживать» смену бланка — иначе UI
      // показывает «✓ сохранено» для отчёта, который ни разу не сохранялся.
      const nextInstance = { ...reopenedDraftInstance, id: 78 };
      utils.rerender(
        <ThemeProvider>
          <LabReportWorkbench
            selectedAppointment={null}
            templates={[]}
            templateResolution={null}
            templateResolutionLoading={false}
            reportHistory={[]}
            recentReports={[]}
            activeInstance={nextInstance}
            onInstanceChange={vi.fn()}
            onOpenInstance={vi.fn()}
            onRefreshHistory={vi.fn()}
            onRefreshRecentReports={vi.fn()}
            onQueueChanged={vi.fn()}
            notify={vi.fn()}
          />
        </ThemeProvider>
      );
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByRole('status')).toHaveTextContent('Изменений нет');
    } finally {
      vi.useRealTimers();
      vi.clearAllMocks();
    }
  });

  it('does not run a scheduled autosave after the report context changes', async () => {
    vi.useFakeTimers();
    try {
      let operation = { epoch: 1, selectionKey: 'appointment:a-1', patientId: 101 };
      renderWithActiveInstance({ getOperationContext: () => operation });
      fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
        target: { value: '6.6' },
      });
      await act(async () => {
        await Promise.resolve();
      });

      operation = { epoch: 2, selectionKey: 'appointment:a-1', patientId: 101 };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });

      expect(mockedApi.bulkSaveValues).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.clearAllMocks();
    }
  });

  it('cancels the autosave timer while the unsaved-transition dialog is open', async () => {
    vi.useFakeTimers();
    try {
      const baseProps = {
        selectedAppointment: null,
        templates: [],
        templateResolution: null,
        templateResolutionLoading: false,
        reportHistory: [],
        recentReports: [],
        activeInstance: reopenedDraftInstance,
        onInstanceChange: vi.fn(),
        onOpenInstance: vi.fn(),
        onRefreshHistory: vi.fn(),
        onRefreshRecentReports: vi.fn(),
        onQueueChanged: vi.fn(),
        notify: vi.fn(),
      };
      const utils = render(
        <ThemeProvider>
          <LabReportWorkbench {...baseProps} pauseAutoSave={false} />
        </ThemeProvider>
      );
      fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
        target: { value: '6.4' },
      });
      await act(async () => {
        await Promise.resolve();
      });

      utils.rerender(
        <ThemeProvider>
          <LabReportWorkbench {...baseProps} pauseAutoSave />
        </ThemeProvider>
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });

      expect(mockedApi.bulkSaveValues).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.clearAllMocks();
    }
  });

  it('does not finalize the old report when context changes while confirmation is open', async () => {
    let operation = { epoch: 1, selectionKey: 'appointment:a-1', patientId: 101 };
    renderWithActiveInstance({ getOperationContext: () => operation });

    fireEvent.click(screen.getByRole('button', { name: 'Утвердить' }));
    const dialog = await screen.findByRole('dialog');
    operation = { epoch: 2, selectionKey: 'appointment:a-2', patientId: 102 };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Утвердить' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockedApi.bulkSaveValues).not.toHaveBeenCalled();
    expect(mockedApi.finalize).not.toHaveBeenCalled();
  });

  it('routes superseded-report navigation through the guarded open callback', () => {
    const onOpenInstance = vi.fn();
    const onInstanceChange = vi.fn();

    renderWithActiveInstance({
      activeInstance: { ...reopenedDraftInstance, supersedes_instance_id: 76 },
      onOpenInstance,
      onInstanceChange,
    });

    fireEvent.click(
      screen.getByRole('button', { name: /исправленная версия отчёта #76/i })
    );

    expect(onOpenInstance).toHaveBeenCalledWith(76);
    expect(mockedApi.getInstance).not.toHaveBeenCalled();
    expect(onInstanceChange).not.toHaveBeenCalled();
  });

  it('returns focus to the workflow trigger once the successful command refresh settles', async () => {
    const activeInstance = { ...reopenedDraftInstance, managed_release: true, available_actions: ['record_qc'] };
    let completeRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => { completeRefresh = resolve; });
    const onRefreshHistory = vi.fn(() => refresh);
    mockedApi.recordQC.mockResolvedValueOnce(activeInstance);
    renderWithActiveInstance({ activeInstance, onRefreshHistory });
    const trigger = screen.getByRole('button', { name: 'Записать контроль качества' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole('dialog', { name: 'Записать контроль качества' }));
    fireEvent.change(dialog.getByRole('combobox'), { target: { value: 'not_applicable' } });
    const reason = dialog.getByRole('textbox', { name: 'Причина' });
    reason.focus();
    fireEvent.change(reason, { target: { value: 'SYNTHETIC reason' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Записать контроль качества' }));
    await waitFor(() => expect(onRefreshHistory).toHaveBeenCalledWith(444));
    expect(trigger).toBeDisabled();

    await act(async () => completeRefresh());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toBeEnabled();
  });

  it('keeps the draft shortcut in the result input and leaves choice controls and dialogs in control', async () => {
    const section = reopenedDraftInstance.sections[0];
    const activeInstance = {
      ...reopenedDraftInstance,
      managed_release: true,
      available_actions: ['edit', 'save_draft', 'record_qc'],
      sections: [{ ...section, fields: [section.fields[0], {
        ...section.fields[1],
        value_type: 'choice',
        choice_options: ['140', '141'],
      }] }],
    };
    renderWithActiveInstance({ activeInstance });
    const choice = screen.getByRole('combobox', { name: 'Результат: Гемоглобин' });
    expect(fireEvent.keyDown(choice, { key: 's', ctrlKey: true, cancelable: true })).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Записать контроль качества' }));
    const dialog = within(screen.getByRole('dialog'));
    const reason = dialog.getByRole('textbox', { name: 'Причина' });
    expect(fireEvent.keyDown(reason, { key: 's', metaKey: true, cancelable: true })).toBe(true);
    expect(mockedApi.bulkSaveValues).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Отмена' }));

    mockedApi.bulkSaveValues.mockResolvedValueOnce(activeInstance);
    const value = screen.getByRole('textbox', { name: 'Результат: Лейкоциты' });
    fireEvent.change(value, { target: { value: '6.6' } });
    expect(fireEvent.keyDown(value, { key: 's', ctrlKey: true, cancelable: true })).toBe(false);
    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['ru', 'Пациент #444', 'Визит: без визита | Отчёт #77', 'исправленная версия отчёта #76'],
    ['uz-Cyrl', 'Бемор #444', 'Ташриф: ташрифсиз | Ҳисобот #77', 'ҳисоботнинг тузатилган версияси #76'],
    ['uz-Latn', 'Bemor #444', 'Tashrif: tashrifsiz | Hisobot #77', 'hisobotning tuzatilgan versiyasi #76'],
  ])('uses %s for the open report identity and source version', async (language, patient, identity, correction) => {
    await i18n.changeLanguage(language);
    try {
      const onOpenInstance = vi.fn();
      renderWithActiveInstance({
        activeInstance: { ...reopenedDraftInstance, supersedes_instance_id: 76 },
        onOpenInstance,
      });

      expect(screen.getByText(patient)).toBeVisible();
      expect(screen.getByText(identity)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: correction }));
      expect(onOpenInstance).toHaveBeenCalledWith(76);
    } finally {
      await act(async () => { await i18n.changeLanguage('ru'); });
    }
  });

  it('notifies and rethrows when the registered report save fails', async () => {
    const notify = vi.fn();
    const unregister = vi.fn();
    const registerDirtySource = vi.fn(
      (_source: { id: string; isDirty: () => boolean; save: () => Promise<void> }) => unregister
    );
    mockedApi.bulkSaveValues.mockRejectedValueOnce(new Error('Сохранение отклонено сервером'));

    renderWithActiveInstance({ notify, registerDirtySource });
    fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
      target: { value: '6.7' },
    });

    await waitFor(() => expect(registerDirtySource).toHaveBeenCalledTimes(1));
    const source = registerDirtySource.mock.calls[0][0] as {
      id: string;
      isDirty: () => boolean;
      save: () => Promise<void>;
    };

    expect(source.id).toBe('report');
    expect(source.isDirty()).toBe(true);
    let saveError: unknown;
    await act(async () => {
      try {
        await source.save();
      } catch (error) {
        saveError = error;
      }
    });
    expect(saveError).toEqual(new Error('Сохранение отклонено сервером'));
    expect(notify).toHaveBeenCalledWith('error', 'Сохранение отклонено сервером');
  });

  // PR #3351 (P1 — гидратация и идентичность черновика): смена instance
  // без сохранения не протекает в редактор нового отчёта — черновик
  // ре-гидратируется из baseline новой цели, isDirty false, и повторное
  // сохранение пишет значения НОВОГО instance, а не правки старого.
  it('re-hydrates the draft for a new instance without leaking the previous edits', async () => {
    const onInstanceChange = vi.fn();
    mockedApi.bulkSaveValues.mockReset().mockResolvedValue({
      instance: { ...reopenedDraftInstance, updated_at: '2026-09-13T08:00:07.000000+00:00' },
    });

    const utils = renderWithActiveInstance({ onInstanceChange });
    // Правим поле отчёта #77 без сохранения.
    fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
      target: { value: '9.9' },
    });
    await waitFor(() => expect(screen.getByText(/несохранённые изменения/i)).toBeInTheDocument());

    const otherInstance = {
      ...reopenedDraftInstance,
      id: 78,
      updated_at: '2026-09-13T09:00:00.000000+00:00',
      sections: [
        {
          key: 'cbc',
          title: 'CBC',
          fields: [
            { field_key: 'wbc', label: 'Лейкоциты', value_type: 'text', value_text: '4.1', comment: null },
          ],
        },
      ],
    };
    utils.rerender(
      <ThemeProvider>
        <LabReportWorkbench
          selectedAppointment={null}
          templates={[]}
          templateResolution={null}
          templateResolutionLoading={false}
          reportHistory={[]}
          recentReports={[]}
          activeInstance={otherInstance}
          onInstanceChange={onInstanceChange}
          onOpenInstance={vi.fn()}
          onRefreshHistory={vi.fn()}
          onRefreshRecentReports={vi.fn()}
          onQueueChanged={vi.fn()}
          notify={vi.fn()}
        />
      </ThemeProvider>,
    );

    // Гидратация из нового instance: значение из #78, не правка из #77.
    await waitFor(() => expect(screen.getByLabelText('Результат: Лейкоциты')).toHaveValue('4.1'));
    expect(screen.queryByText(/несохранённые изменения/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    await waitFor(() => expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(1));
    await act(async () => {
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
    });

    const [instanceId, payload] = mockedApi.bulkSaveValues.mock.calls[0] as [
      string | number,
      Array<Record<string, unknown>>,
    ];
    expect(instanceId).toBe(78);
    const wbcItem = payload.find((item) => item.field_key === 'wbc');
    expect(wbcItem?.value_text).toBe('4.1');
    expect(mockedApi.bulkSaveValues).toHaveBeenCalledTimes(1);
  });

  // PR #3351 (P1 — Discard): после сброса черновика через registered
  // discard черновик не dirty, и запланированный autosave не выполняется —
  // «Выйти без сохранения» не может быть отменён поздним автосохранением.
  it('does not autosave a draft that was reset by the registered discard callback', async () => {
    vi.useFakeTimers();
    try {
      const registerDirtySource = vi.fn(
        (_source: { id: string; isDirty: () => boolean; save: () => Promise<void>; discard?: () => void }) => vi.fn(),
      );
      renderWithActiveInstance({ registerDirtySource });
      fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
        target: { value: '7.3' },
      });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(registerDirtySource).toHaveBeenCalledTimes(1);
      const source = registerDirtySource.mock.calls[0][0] as {
        isDirty: () => boolean;
        discard?: () => void;
      };
      expect(source.isDirty()).toBe(true);

      act(() => {
        source.discard?.();
      });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      // Draft сброшен к baseline: не dirty, поле вернуло серверное значение.
      expect(screen.getByLabelText('Результат: Лейкоциты')).toHaveValue('5.2');
      expect(source.isDirty()).toBe(false);

      // 30-секундный autosave debounce истекает — сохранения нет.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(35000);
      });
      expect(mockedApi.bulkSaveValues).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LabReportWorkbench add-blank action (PR6)', () => {
  const mockedApi = labReportingApi as unknown as {
    createInstance: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // PR 3351 (review round 9, P1): слоты Idempotency-Key живут в
    // sessionStorage — изоляция тестов этого describe (общие fixture-приёмы).
    sessionStorage.clear();
  });


  const openInstance = {
    id: 91,
    status: 'DRAFT',
    template_id: 3,
    patient_id: 444,
    visit_id: 728,
    updated_at: '2026-09-13T08:00:00.000000+00:00',
    signer_snapshot: {},
    available_actions: ['edit', 'save_draft', 'finalize'],
    critical_findings: [],
    sections: [
      {
        key: 'cbc',
        title: 'CBC',
        fields: [
          { field_key: 'wbc', label: 'Лейкоциты', value_type: 'text', value_text: '', comment: null },
        ],
      },
    ],
  };
  const resolution = {
    visit_id: 728,
    service_codes: ['CBC'],
    allowed_templates: [
      { id: 3, name: 'CBC template', family: 'hematology' },
      { id: 8, name: 'Urine panel', family: 'urinalysis' },
    ],
    unmapped_service_codes: [],
  };

  function renderAddBlank(props: Record<string, unknown> = {}) {
    return render(
      <ThemeProvider>
        <LabReportWorkbench
          selectedAppointment={{
            id: 17,
            patient_id: 444,
            visit_id: 728,
            patient_fio: 'Test Patient',
            service_codes: ['CBC'],
          }}
          templates={[]}
          templateResolution={resolution}
          templateResolutionLoading={false}
          reportHistory={[]}
          recentReports={[]}
          activeInstance={openInstance}
          onInstanceChange={vi.fn()}
          onOpenInstance={vi.fn()}
          onRefreshHistory={vi.fn(async () => {})}
          onRefreshRecentReports={vi.fn(async () => {})}
          onQueueChanged={vi.fn(async () => {})}
          notify={vi.fn()}
          {...props}
        />
      </ThemeProvider>
    );
  }

  it.each([
    ['uz-Latn', 'Ruxsat etilgan hisobot', 'Hisobot yaratish', 'Qo‘shimcha blank shabloni', 'Blank qo‘shish', 'Qoralama'],
    ['uz-Cyrl', 'Рухсат этилган ҳисобот', 'Ҳисобот яратиш', 'Қўшимча бланк шаблони', 'Бланк қўшиш', 'Қоралама'],
  ])('localizes primary and additional report selection in %s', async (language, allowed, create, additional, add, draft) => {
    await i18n.changeLanguage(language);
    try {
      const creating = renderAddBlank({ activeInstance: null });
      expect(screen.getByRole('combobox', { name: allowed })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: create })).toBeInTheDocument();
      creating.unmount();

      renderAddBlank();
      expect(screen.getByRole('combobox', { name: additional })).toHaveValue('3');
      expect(screen.getByRole('button', { name: add })).toBeEnabled();
      expect(screen.getAllByText(draft)).not.toHaveLength(0);
    } finally {
      await act(async () => { await i18n.changeLanguage('ru'); });
    }
  });

  it('renders the add-blank action from server-resolved templates and creates the chosen blank', async () => {
    const onInstanceChange = vi.fn();
    mockedApi.createInstance.mockResolvedValue({
      ...openInstance,
      id: 92,
      template_id: 8,
    });

    renderAddBlank({ onInstanceChange });

    // Только серверно разрешённые шаблоны, оба в списке.
    const select = screen.getByLabelText('Шаблон дополнительного бланка');
    expect(select).toBeInTheDocument();
    expect(select).toHaveValue('3');
    fireEvent.change(select, { target: { value: '8' } });

    fireEvent.click(screen.getByRole('button', { name: /Добавить бланк/ }));

    await waitFor(() => expect(mockedApi.createInstance).toHaveBeenCalled());
    const payload = mockedApi.createInstance.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.template_id).toBe(8);
    expect(payload.patient_id).toBe(444);
    expect(payload.visit_id).toBe(728);
    await waitFor(() => expect(onInstanceChange).toHaveBeenCalled());
    expect((onInstanceChange.mock.calls[0][0] as Record<string, unknown>).id).toBe(92);
    expect(onInstanceChange.mock.calls[0][1]).toEqual({
      kind: 'transition',
      expectedInstanceId: 91,
      operation: { epoch: 0, selectionKey: null, patientId: null },
    });
  });

  it.each(['historical_allocation_unknown', 'specimen_order_ambiguous'])(
    'blocks report creation and template prefill for %s when no exact assignment is available',
    (holdReason) => {
      const first = renderAddBlank({
        activeInstance: null,
        selectedAppointment: {
          patient_id: 444,
          visit_id: 728,
          hold_reason: holdReason,
          service_codes: ['CBC'],
          service_details: [{ id: 28, visit_service_id: null, name: 'SYNTHETIC held service' }],
        },
        templateResolution: { ...resolution, default_template: resolution.allowed_templates[0] },
      });
      const create = screen.getByRole('button', { name: 'Создать отчёт' });
      expect(create).toBeDisabled();
      expect(screen.getByRole('combobox', { name: 'Допустимый отчёт' })).toHaveValue('');
      fireEvent.click(create);
      expect(mockedApi.createInstance).not.toHaveBeenCalled();
      first.unmount();

      renderAddBlank({
        selectedAppointment: {
          patient_id: 444,
          visit_id: 728,
          hold_reason: holdReason,
          service_details: [{ id: 28, visit_service_id: null, name: 'SYNTHETIC held service' }],
        },
      });
      expect(screen.getByRole('button', { name: /Добавить бланк/ })).toBeDisabled();
    },
  );

  it('lets a mixed held row create a report for the selected exact assignment', async () => {
    mockedApi.createInstance.mockResolvedValue({ ...openInstance, id: 92 });
    renderAddBlank({
      selectedAppointment: {
        patient_id: 444,
        visit_id: 728,
        order_id: 39,
        hold_reason: 'historical_allocation_unknown',
        service_details: [
          { id: 28, visit_service_id: null, name: 'SYNTHETIC held service' },
          { id: 29, visit_service_id: 544, name: 'SYNTHETIC new service' },
        ],
      },
    });
    const addBlank = screen.getByRole('button', { name: /Добавить бланк/ });
    expect(addBlank).toBeDisabled();
    expect(screen.queryByRole('checkbox', { name: 'SYNTHETIC held service' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'SYNTHETIC new service' }));
    fireEvent.click(addBlank);
    await waitFor(() => expect(mockedApi.createInstance).toHaveBeenCalledWith(
      expect.objectContaining({ order_id: 39, visit_service_ids: [544] }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    ));
  });

  it('reconciles the committed blank in the background when the parent rejects a late create result (review round 8)', async () => {
    // PR 3351 (review round 8, P1): серверный бланк уже создан — потеря
    // ответа при смене контекста заставляла оператора повторять CREATE и
    // плодить дубли. Даже если onInstanceChange отклонил ответ (контекст
    // сменился — защита round 8 блокирует такие переходы, ветка остаётся
    // defense-in-depth), canonical read-model обновляется, а оператор
    // получает уведомление, КАКОМУ пациенту создан бланк.
    const onInstanceChange = vi.fn(() => false);
    const onRefreshHistory = vi.fn(async () => {});
    const onRefreshRecentReports = vi.fn(async () => {});
    const onQueueChanged = vi.fn(async () => {});
    const notify = vi.fn();
    mockedApi.createInstance.mockResolvedValue({
      ...openInstance,
      id: 93,
      template_id: 8,
    });

    renderAddBlank({
      onInstanceChange,
      onRefreshHistory,
      onRefreshRecentReports,
      onQueueChanged,
      notify,
    });
    fireEvent.change(screen.getByLabelText('Шаблон дополнительного бланка'), {
      target: { value: '8' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Добавить бланк/ }));

    await waitFor(() => expect(onInstanceChange).toHaveBeenCalledTimes(1));
    // Фоновая reconcile: серверный side effect не теряется.
    await waitFor(() => expect(onRefreshHistory).toHaveBeenCalledTimes(1));
    expect(onRefreshRecentReports).toHaveBeenCalledTimes(1);
    expect(onQueueChanged).toHaveBeenCalledTimes(1);
    // Уведомление называет пациента созданного бланка (fixture: Test Patient).
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('Test Patient'));
  });

  it('sends a persistent operation Idempotency-Key: a lost-response retry reuses it, a confirmed outcome rotates it (review round 9)', async () => {
    // PR 3351 (review round 9, P1): POST /lab/report-instances без ключа
    // неидемпотентен — транспортный разрыв после серверного commit терял
    // ID бланка, повторный клик коммитил второй бланк. Ключ операции:
    // попытка 1 (сетевая ошибка — «ответ потерян») → ключ K сохранён;
    // попытка 2 (retry) → ТОТ ЖЕ ключ K (backend возвращает закоммиченный
    // бланк — exactly-once); успех → слот освобождён; попытка 3 (новая
    // операция) → новый ключ K2 (новый легитимный бланк).
    const onInstanceChange = vi.fn();
    mockedApi.createInstance
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({ ...openInstance, id: 94, template_id: 3 })
      .mockResolvedValueOnce({ ...openInstance, id: 95, template_id: 3 });

    renderAddBlank({ onInstanceChange });
    const addButton = screen.getByRole('button', { name: /Добавить бланк/ });

    // Попытка 1: ответ «потерян» (сетевая ошибка) — исход неизвестен.
    fireEvent.click(addButton);
    await waitFor(() => expect(mockedApi.createInstance).toHaveBeenCalledTimes(1));
    const firstPayload = mockedApi.createInstance.mock.calls[0][0] as Record<string, unknown>;
    const firstOptions = mockedApi.createInstance.mock.calls[0][1] as { idempotencyKey?: string };
    expect(typeof firstOptions?.idempotencyKey).toBe('string');
    expect(firstOptions.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    // Слот переживает неопределённый исход (sessionStorage — reload-safe).
    expect(peekCreateInstanceIdempotencyKey(firstPayload)?.key).toBe(firstOptions.idempotencyKey);

    // Попытка 2: повтор того же логического клика — ТОТ ЖЕ ключ и тот же
    // payload (снимок ключа побайтово совпадает с телом запроса).
    await waitFor(() => expect(addButton).toBeEnabled());
    fireEvent.click(addButton);
    await waitFor(() => expect(mockedApi.createInstance).toHaveBeenCalledTimes(2));
    const secondPayload = mockedApi.createInstance.mock.calls[1][0] as Record<string, unknown>;
    const secondOptions = mockedApi.createInstance.mock.calls[1][1] as { idempotencyKey?: string };
    expect(secondOptions?.idempotencyKey).toBe(firstOptions.idempotencyKey);
    expect(JSON.stringify(secondPayload)).toBe(JSON.stringify(firstPayload));
    await waitFor(() => expect(onInstanceChange).toHaveBeenCalledTimes(1));

    // Исход известен (2xx обработан) — слот освобождён: следующее создание
    // это НОВАЯ операция с новым ключом (новый легитимный бланк).
    expect(peekCreateInstanceIdempotencyKey(firstPayload)).toBeNull();
    await waitFor(() => expect(addButton).toBeEnabled());
    fireEvent.click(addButton);
    await waitFor(() => expect(mockedApi.createInstance).toHaveBeenCalledTimes(3));
    const thirdOptions = mockedApi.createInstance.mock.calls[2][1] as { idempotencyKey?: string };
    expect(thirdOptions?.idempotencyKey).not.toBe(firstOptions.idempotencyKey);
    await waitFor(() => expect(onInstanceChange).toHaveBeenCalledTimes(2));
  });

  it('disables the add-blank action while the open draft is dirty', async () => {
    renderAddBlank();
    fireEvent.change(screen.getByLabelText('Результат: Лейкоциты'), {
      target: { value: '7' },
    });
    const button = screen.getByRole('button', { name: /Добавить бланк/ });
    expect(button).toBeDisabled();
    // Создание не выполняется.
    expect(mockedApi.createInstance).not.toHaveBeenCalled();
  });

  it('renders no add-blank action without server-resolved templates', () => {
    renderAddBlank({ templateResolution: null });
    expect(screen.queryByLabelText('Шаблон дополнительного бланка')).toBeNull();
    expect(screen.queryByRole('button', { name: /Добавить бланк/ })).toBeNull();
  });
});

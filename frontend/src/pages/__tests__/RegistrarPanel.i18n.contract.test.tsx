import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

import { fileURLToPath } from 'node:url';
import en from '../../i18n/locales/en';
import kk from '../../i18n/locales/kk';
import ru from '../../i18n/locales/ru';
import uzCyrl from '../../i18n/locales/uz-Cyrl';
import uzLatn from '../../i18n/locales/uz-Latn';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const source = fs.readFileSync(
  path.join(ROOT, 'pages/RegistrarPanel.tsx'),
  'utf8'
);

// PR-UI-13-1: the worklist data lifecycle (loadAppointments) moved to
// pages/registrar/useRegistrarWorklistData.ts. Its tI18n notify calls are
// part of the panel's i18n contract, so the tree is read alongside the panel.
const worklistDataSource = fs.readFileSync(
  path.join(ROOT, 'pages/registrar/useRegistrarWorklistData.ts'),
  'utf8'
);

// PR-UI-13-3: the wizard completion flow moved to useRegistrarWizard.ts and
// the reschedule slots dialog (postpone_* confirm/notify keys) to
// registrar/views/RescheduleSlots.tsx. Both are part of the panel's
// i18n contract surface.
const wizardSource = fs.readFileSync(
  path.join(ROOT, 'pages/registrar/useRegistrarWizard.ts'),
  'utf8'
);
const rescheduleDialogSource = fs.readFileSync(
  path.join(ROOT, 'pages/registrar/views/RescheduleSlots.tsx'),
  'utf8'
);

const rowActionsSource = fs.readFileSync(
  path.join(ROOT, 'pages/registrar/useRegistrarRowActions.ts'),
  'utf8'
);

const sourceTree = [
  source,
  worklistDataSource,
  wizardSource,
  rescheduleDialogSource,
  rowActionsSource,
].join('\n');

const translationsSource = fs.readFileSync(
  path.join(ROOT, 'i18n/locales/ru.ts'),
  'utf8'
);

describe('Registrar worklist actions', () => {
  it.each([
    ['ru', ru, 'Новая запись', 'Еще'],
    ['en', en, 'New appointment', 'More'],
    ['kk', kk, 'Жаңа жазба', 'Қосымша'],
    ['uz-Cyrl', uzCyrl, 'Янги ёзув', 'Яна'],
    ['uz-Latn', uzLatn, 'Yangi yozuv', 'Yana'],
  ] as const)('uses localized action names in %s', (lang, catalog, create, more) => {
    expect(catalog.legacy.hn_new_appointment_title).toBe(create);
    expect(catalog.registrarPanel.new_appointment).toBe(create);
    expect(catalog.misc.eat_more).toBe(more);
    expect(catalog.misc.acm_fors_mazhor).toBe(catalog.misc.fm_title);
    expect(catalog.misc.fm_preview_refresh).toBeTruthy();
    expect(catalog.misc.fm_preview_refresh).not.toBe(catalog.misc.fm_aria_refresh);
    if (lang !== 'ru') {
      expect(catalog.registrarPanel.rp_aria_new_appointment).not.toBe(ru.registrarPanel.rp_aria_new_appointment);
      expect(catalog.misc.eat_view).not.toBe(ru.misc.eat_view);
    }
  });
});

describe('RegistrarPanel STRAT#30 — i18n migration', () => {
  it('imports useTranslation from unified i18n', () => {
    // i18n-unification: now imports from unified useTranslation, not adapter shim
    expect(source).toContain('from \'../i18n/useTranslation\'');
    expect(source).toContain('useTranslation');
  });

  it('instantiates tI18n via useTranslation()', () => {
    // i18n-unification: also destructures `language` for locale-aware formatting
    expect(source).toContain('const { t: tI18n');
    expect(source).toContain('useTranslation()');
  });

  it('uses tI18n() for all confirm dialog titles', () => {
    // PR-UI-13-3: postpone_tomorrow_* / postpone_date_* titles moved to
    // RescheduleSlotsDialog — checked against the tree.
    expect(sourceTree).toContain('tI18n(\'registrar.send_to_cabinet_title\')');
    expect(sourceTree).toContain('tI18n(\'registrar.complete_visit_title\')');
    expect(sourceTree).toContain('tI18n(\'registrar.postpone_tomorrow_title\')');
    expect(sourceTree).toContain('tI18n(\'registrar.postpone_date_title\')');
  });

  it('uses tI18n() for confirm dialog confirmLabel and cancelLabel', () => {
    expect(sourceTree).toContain('tI18n(\'registrar.send_to_cabinet_confirm\')');
    expect(sourceTree).toContain('tI18n(\'registrar.complete_visit_confirm\')');
    expect(sourceTree).toContain('tI18n(\'registrar.postpone_tomorrow_confirm\')');
    expect(sourceTree).toContain('tI18n(\'registrar.postpone_date_confirm\')');
    expect(sourceTree).toContain('tI18n(\'registrar.cancel\')');
  });

  it('uses tI18n() with params for confirm dialog messages', () => {
    expect(sourceTree).toContain('tI18n(\'registrar.send_to_cabinet_message\', { name: inCabinetName })');
    expect(sourceTree).toContain('tI18n(\'registrar.complete_visit_message\', { name: completeName })');
    expect(sourceTree).toContain('tI18n(\'registrar.postpone_tomorrow_message\')');
  });

  it('uses tI18n() for all notify messages', () => {
    // PR-UI-13-1: registrar.backend_unavailable lives in useRegistrarWorklistData.
    // PR-UI-13-3: registrar.appointment_created lives in useRegistrarWizard;
    // the postpone/notify keys live in RescheduleSlots.
    // REG-FE-014 (registrar audit ledger 3803): the context-menu success
    // toasts for sent_to_cabinet/visit_completed moved OUT of
    // useRegistrarRowActions — useRegistrarActions is the single ack owner,
    // so the source tree no longer references these two keys (they stay in
    // the locale files for backward compatibility).
    expect(sourceTree).toContain('tI18n(\'registrar.appointment_created\')');
    expect(sourceTree).toContain('tI18n(\'registrar.visit_postponed\')');
    expect(sourceTree).toContain('tI18n(\'registrar.no_visit_for_postpone\')');
    expect(sourceTree).toContain('tI18n(\'registrar.select_postpone_date\')');
    expect(sourceTree).toContain('tI18n(\'registrar.invalid_date_format\')');
    expect(sourceTree).toContain('tI18n(\'registrar.invalid_time_format\')');
    expect(sourceTree).toContain('tI18n(\'registrar.cannot_postpone_past\')');
    expect(sourceTree).toContain('tI18n(\'registrar.backend_unavailable\')');
  });

  it('does not contain hardcoded Russian strings in confirm() calls anymore', () => {
    expect(source).not.toContain('title: \'Отправить в кабинет\'');
    expect(source).not.toContain('title: \'Завершение приёма\'');
    expect(source).not.toContain('title: \'Перенос на завтра\'');
    expect(source).not.toContain('title: \'Перенос на другую дату\'');
    expect(source).not.toContain('confirmLabel: \'Отправить\'');
    expect(source).not.toContain('confirmLabel: \'Завершить\'');
    expect(source).not.toContain('confirmLabel: \'Перенести\'');
    expect(source).not.toContain('cancelLabel: \'Отмена\'');
  });

  it('labTranslations has registrar.* namespace with all keys', () => {
    expect(translationsSource).toContain('registrar: {');
    const keys = [
      'send_to_cabinet_title', 'send_to_cabinet_message', 'send_to_cabinet_confirm',
      'complete_visit_title', 'complete_visit_message', 'complete_visit_confirm',
      'postpone_tomorrow_title', 'postpone_tomorrow_message', 'postpone_tomorrow_description',
      'postpone_tomorrow_confirm', 'postpone_date_title', 'postpone_date_confirm',
      'cancel', 'sent_to_cabinet', 'visit_completed', 'appointment_created',
      'visit_postponed', 'visit_postponed_date', 'no_visit_for_postpone',
      'select_postpone_date', 'invalid_date_format', 'invalid_time_format',
      'cannot_postpone_past', 'backend_unavailable',
    ];
    for (const key of keys) {
      expect(translationsSource).toContain(`${key}:`);
    }
  });
});

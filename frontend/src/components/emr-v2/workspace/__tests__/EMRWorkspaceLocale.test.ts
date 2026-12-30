import { describe, expect, it } from 'vitest';
import en from '@/i18n/locales/en';
import kk from '@/i18n/locales/kk';
import ru from '@/i18n/locales/ru';
import uzCyrl from '@/i18n/locales/uz-Cyrl';
import uzLatn from '@/i18n/locales/uz-Latn';

const locales = { ru, en, kk, uzLatn, uzCyrl };
const workspaceKeys = [
  'treatment_sources', 'saved_templates', 'treatment_phrases', 'built_in_examples',
  'treatment_insert', 'treatment_undo', 'treatment_inserted', 'treatment_example_help',
  'treatment_reference', 'treatment_need_code', 'treatment_no_phrases', 'treatment_stale',
  'replace_template', 'save_template_copy', 'treatment_orders', 'treatment_categories',
  'section_navigation', 'field_missing', 'history_short', 'document_short', 'summary_history',
  'entry_absent', 'active_conditions', 'current_medications',
  'patient_age', 'show_contact', 'hide_contact', 'visit_open', 'visit_closed', 'visit_still_open',
  'document_number', 'signed_by_id', 'saved_at', 'record_unsigned', 'save_failed',
  'history_details', 'session_ended', 'session_ended_dirty',
  'amend_hint', 'amend_conflict', 'amended_after_signing',
  'complaints',
  'specialty',
  'specialty_general',
  'specialty_cardiology',
  'specialty_dermatology',
  'specialty_dentistry',
  'specialty_lab',
  'initial_visit',
  'repeat_visit',
  'new_complaint_toggle',
  'more_actions',
] as const;

describe('EMR workspace locale labels', () => {
  it.each(Object.entries(locales))('has complete labels for %s', (_locale, messages) => {
    for (const key of workspaceKeys) {
      expect(messages.emr_workspace[key], `${_locale}.${key}`).toBeTruthy();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';
import { t as rawT, tInterpolate as rawTInterpolate, i18n } from '../useTranslation';
import { SUPPORTED_LANGUAGES } from '../index';

// react-i18next's t() has a typed-keys signature that requires options
// or a defaultValue. The adapter re-exports it directly, so we cast to
// a permissive signature for the test's call sites (which pass only a
// key). The runtime behavior is unchanged.
const t = rawT;
const tInterpolate = rawTInterpolate as unknown as (key: string, params: Record<string, unknown>) => string;
const i18nT = i18n.t as unknown as (key: string) => string;

async function importIsolatedI18n() {
  vi.resetModules();
  vi.doMock('i18next', async (importOriginal) => {
    const actual = await importOriginal<typeof import('i18next')>();
    return { ...actual, default: actual.createInstance() };
  });
  return import('../index');
}

/**
 * STRAT#49: Updated tests for react-i18next-backed adapter.
 *
 * Previously (STRAT#29) these tests tested the lightweight local adapter.
 * Now that react-i18next is installed, useTranslation() delegates to
 * react-i18next's own implementation (tested by their suite).
 * These tests focus on the raw t/tInterpolate exports and i18n instance.
 */

describe('i18n adapter (STRAT#29 + STRAT#49)', () => {
  describe('raw exports', () => {
    it('t() returns Russian string for valid key', () => {
      expect(t('common.save')).toBe('Сохранить');
      expect(t('common.cancel')).toBe('Отмена');
    });

    it('t() returns key itself for missing translations', () => {
      expect(t('nonexistent.key')).toBe('nonexistent.key');
    });

    it('tInterpolate() replaces {param} placeholders', () => {
      const result = tInterpolate('confirm.delete_section_message', { name: 'Гемограмма' });
      expect(result).toContain('Гемограмма');
      expect(result).toContain('будет удалена');
    });
  });

  describe('i18n instance (react-i18next)', () => {
    it('has language set to ru', () => {
      expect(i18n.language).toBe('ru');
    });

    it('bundles Russian without loading unused locale resources', () => {
      expect(i18n.hasResourceBundle('ru', 'translation')).toBe(true);
      for (const language of SUPPORTED_LANGUAGES.filter((code) => code !== 'ru')) {
        expect(i18n.hasResourceBundle(language, 'translation')).toBe(false);
      }
    });

    it('exists() returns true for valid keys', () => {
      expect(i18n.exists('common.save')).toBe(true);
    });

    it('exists() returns false for invalid keys', () => {
      expect(i18n.exists('nonexistent.key')).toBe(false);
    });

    it('t() works as standalone function', () => {
      expect(i18nT('common.save')).toBe('Сохранить');
    });

    it('changeLanguage is available (react-i18next)', () => {
      expect(typeof i18n.changeLanguage).toBe('function');
    });

    it.each(SUPPORTED_LANGUAGES)(
      'contains registrar wizard recovery copy for %s',
      async (language) => {
        await i18n.changeLanguage(language);
        expect(i18n.hasResourceBundle(language, 'translation')).toBe(true);
        for (const key of [
          'misc.aw_doctor_cabinet',
          'misc.aw_search_failed',
          'misc.aw_search_retry',
          'misc.aw_discard_changes_title',
          'misc.aw_discard_changes_message',
          'misc.aw_discard_changes_confirm',
          'admin2.sdx_retry',
        ]) {
          const value = i18n.getResource(language, 'translation', key);
          expect(value, `${language}:${key}`).toEqual(expect.any(String));
          expect(String(value).trim(), `${language}:${key}`).not.toBe('');
          expect(value, `${language}:${key}`).not.toBe(key);
        }
        await i18n.changeLanguage('ru');
      },
    );
  });

  describe('react-i18next integration', () => {
    it('useTranslation is exported (delegated to react-i18next)', async () => {
      const mod = await import('../useTranslation');
      expect(mod.useTranslation).toBeDefined();
      expect(typeof mod.useTranslation).toBe('function');
    });

    it('i18n is initialized with ru language', () => {
      expect(i18n.isInitialized).toBe(true);
    });

    it('i18n has resources loaded', () => {
      const resource = i18n.getResource('ru', 'translation', 'common.save');
      expect(resource).toBe('Сохранить');
    });
  });

  describe('startup locale loading', () => {
    it('updates the document language after startup and each supported change', async () => {
      const previousLanguage = document.documentElement.lang;
      localStorage.clear();
      localStorage.setItem('app_language', 'uz');
      try {
        const { default: freshI18n, loadPersistedLanguage } = await importIsolatedI18n();
        await loadPersistedLanguage();
        expect(document.documentElement.lang).toBe('uz-Latn');

        for (const language of SUPPORTED_LANGUAGES) {
          await freshI18n.changeLanguage(language);
          expect(document.documentElement.lang).toBe(language);
        }
      } finally {
        document.documentElement.lang = previousLanguage;
        localStorage.clear();
        vi.doUnmock('i18next');
        vi.resetModules();
      }
    });

    it('loads a saved legacy Uzbek selection before rendering and keeps both storage keys', async () => {
      localStorage.clear();
      localStorage.setItem('app_language', 'uz');
      try {
        const { default: freshI18n, loadPersistedLanguage } = await importIsolatedI18n();
        expect(freshI18n.language).toBe('ru');
        expect(freshI18n.hasResourceBundle('uz-Latn', 'translation')).toBe(false);
        expect(localStorage.getItem('app_language')).toBe('uz');

        await loadPersistedLanguage();
        expect(freshI18n.language).toBe('uz-Latn');
        expect(freshI18n.hasResourceBundle('uz-Latn', 'translation')).toBe(true);
        expect(localStorage.getItem('language')).toBe('uz-Latn');
        expect(localStorage.getItem('app_language')).toBe('uz-Latn');
      } finally {
        vi.doUnmock('i18next');
        vi.resetModules();
      }
    });

    it('uses Russian before first render when the saved locale chunk fails', async () => {
      const previousLanguage = document.documentElement.lang;
      document.documentElement.lang = 'en';
      localStorage.clear();
      localStorage.setItem('language', 'kk');
      vi.doMock('../locales/kk', () => { throw new Error('Locale chunk unavailable'); });

      try {
        const { default: freshI18n, loadPersistedLanguage } = await importIsolatedI18n();
        expect(freshI18n.language).toBe('ru');
        expect(localStorage.getItem('language')).toBe('kk');
        await loadPersistedLanguage();

        expect(freshI18n.language).toBe('ru');
        expect(document.documentElement.lang).toBe('ru');
        expect(freshI18n.t('common.save')).toBe('Сохранить');
        expect(localStorage.getItem('language')).toBe('ru');
        expect(localStorage.getItem('app_language')).toBe('ru');

        await freshI18n.changeLanguage('kk');
        expect(freshI18n.language).toBe('ru');
        expect(localStorage.getItem('language')).toBe('ru');
      } finally {
        document.documentElement.lang = previousLanguage;
        localStorage.clear();
        vi.doUnmock('../locales/kk');
        vi.doUnmock('i18next');
        vi.resetModules();
      }
    });
  });
});

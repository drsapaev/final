import { afterAll, describe, expect, it } from 'vitest';
import i18n from '../index';

describe('doctor queue accessible names', () => {
  afterAll(async () => { await i18n.changeLanguage('ru'); });

  it.each([
    ['ru', 'Выбрать пациента DEMO-7 из очереди'],
    ['en', 'Select patient DEMO-7 from the queue'],
    ['kk', 'Кезектегі DEMO-7 пациентті таңдау'],
    ['uz-Latn', 'Navbatdan DEMO-7 bemorni tanlash'],
    ['uz-Cyrl', 'Навбатдан DEMO-7 беморни танлаш'],
  ])('interpolates the selected patient in %s', async (language, expected) => {
    await i18n.changeLanguage(language);
    expect(i18n.t('misc.dqp_vybrat_patsienta_entry_patie', { number: 'DEMO-7' })).toBe(expected);
  });
});

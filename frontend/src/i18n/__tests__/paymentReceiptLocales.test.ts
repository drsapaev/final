import { describe, expect, it } from 'vitest';
import i18n from '../index';
import ru from '../locales/ru';

const keys = [
  'ps_dannye_platezha_ne_naydeny', 'ps_ne_udalos_zagruzit_informats',
  'ps_ne_ukazan_id_platezha', 'ps_oplata_meditsinskih_uslug',
  'ps_ozhidaet', 'ps_obrabotka', 'ps_oplachen', 'ps_neudachno',
  'ps_otmenen', 'ps_vozvraschen', 'ps_annulirovan',
  'ps_kvitantsiya_ob_oplate', 'ps_platezh', 'ps_status',
  'ps_nomer_platezha', 'ps_summa', 'ps_sposob_oplaty',
  'ps_status_2', 'ps_data_i_vremya', 'ps_opisanie',
  'ps_loading_title', 'ps_loading_info', 'ps_not_found_title', 'ps_go_home',
  'ps_paid_title', 'ps_thank_you', 'ps_payment_status_title', 'ps_payment_info',
  'ps_payment_details', 'ps_actions', 'ps_download_receipt', 'ps_receipt_print', 'ps_share', 'ps_support',
] as const;

describe('Payment receipt locale resources', () => {
  it.each([
    ['uz-Latn', 'Toʻlov kvitansiyasi', 'Toʻlangan', 'Kutilmoqda'],
    ['uz-Cyrl', 'Тўлов квитанцияси', 'Тўланган', 'Кутилмоқда'],
    ['en', 'Payment receipt', 'Paid', 'Pending'],
    ['kk', 'Төлем түбіртегі', 'Төленді', 'Күтілуде'],
  ])('loads translated receipt and status labels for %s', async (language, heading, paid, pending) => {
    await i18n.changeLanguage(language);
    for (const key of keys) {
      const translated = i18n.getResource(language, 'translation', `misc.${key}`);
      expect(typeof translated, key).toBe('string');
      expect(translated, key).not.toBe(ru.misc[key]);
    }
    expect(i18n.getResource(language, 'translation', 'misc.ps_kvitantsiya_ob_oplate')).toBe(heading);
    expect(i18n.getResource(language, 'translation', 'misc.ps_oplachen')).toBe(paid);
    expect(i18n.getResource(language, 'translation', 'misc.ps_ozhidaet')).toBe(pending);
  });
});

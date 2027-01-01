import type { CSSProperties } from 'react';

import { useState, useEffect, useMemo, useId } from 'react';
// ADR-0015: use useClinicSettings hook instead of importing api/adminSettings
// and api/ticketPrintSettings directly.
import {
  useClinicSettings,
  TICKET_PRINT_SETTINGS_DEFINITIONS,
  TICKET_PRINT_SETTINGS_DEFAULTS,
} from '../../hooks/useClinicSettings';
import logger from '../../utils/logger';
import {
  Building2,
  MapPin,
  Phone,
  Mail,
  Clock,
  Globe,
  Printer,
  Upload,
  Save,
  RefreshCw,
  AlertCircle,
  CheckCircle,
  Image
} from 'lucide-react';
import {
  Card,
  Button,
  Input,
  Textarea,
  Checkbox,
} from '../ui/macos';
import { useTranslation } from '../../i18n/useTranslation';
import React from 'react';

// An IANA region/location identifier (or UTC), not an arbitrary UTC offset.
const isIanaIdentifier = (value: string) =>
  value === 'UTC' || /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/.test(value);

function browserIanaZones(): string[] {
  try {
    return typeof Intl.supportedValuesOf === 'function'
      ? Intl.supportedValuesOf('timeZone').filter(isIanaIdentifier)
      : [];
  } catch {
    return [];
  }
}

function browserValidatedIanaZone(value: string): string | null {
  if (!isIanaIdentifier(value)) return null;
  try {
    // Use the browser's canonical casing for a newly typed zone. Never
    // rewrite a previously saved alias merely because the page loaded.
    const canonical = new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
    return isIanaIdentifier(canonical) ? canonical : null;
  } catch {
    return null;
  }
}

function localizedPresetLabel(timeZone: string, localized: string): string {
  // Keep the translated city name, but don't advertise a baked-in offset
  // that may have changed in the time-zone database (e.g. Almaty).
  const city = localized.replace(/\s*\(UTC[+-]\d+(?::\d{2})?\)$/, '');
  try {
    const offset = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'shortOffset' })
      .formatToParts(new Date()).find(({ type }) => type === 'timeZoneName')?.value;
    return offset && /^GMT(?:[+-]\d+(?::\d{2})?)?$/.test(offset)
      ? `${city} (${offset === 'GMT' ? 'UTC+0' : offset.replace('GMT', 'UTC')})`
      : city;
  } catch {
    return city;
  }
}

const normalizeTimezoneSearch = (value: string) => value.toLowerCase().replace(/[_/]/g, ' ');

const ClinicSettings = () => {
  const { t: rawT } = useTranslation(); const t = rawT;
  // ADR-0015: API access via hook.
  const {
    fetchClinicSettings,
    saveClinicSettings: saveClinicSettingsApi,
    fetchTicketPrintSettings,
    saveTicketPrintSettings: saveTicketPrintSettingsApi,
    uploadLogo: uploadLogoApi,
  } = useClinicSettings();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [settings, setSettings] = useState({
    clinic_name: 'Programma Clinic',
    clinic_address: '',
    clinic_phone: '',
    clinic_email: '',
    clinic_timezone: 'Asia/Tashkent',
    clinic_logo_url: '/static/logo.png',
    clinic_working_hours_start: '09:00',
    clinic_working_hours_end: '17:00',
  });
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreview, setLogoPreview] = useState<string | null>(null);
  const [message, setMessage] = useState({ type: '', text: '' });
  const [ticketPrintSettings, setTicketPrintSettings] = useState({ ...TICKET_PRINT_SETTINGS_DEFAULTS });
  const [ticketPrintLoading, setTicketPrintLoading] = useState(true);
  const [ticketPrintSaving, setTicketPrintSaving] = useState(false);
  const [ticketPrintMessage, setTicketPrintMessage] = useState({ type: '', text: '' });

  const [timezoneSearch, setTimezoneSearch] = useState('');
  const timezoneControlId = useId();
  const timezoneHintId = useId();
  const knownIanaZones = useMemo(browserIanaZones, []);
  const localizedPresets = new Map([
    ['Asia/Tashkent', localizedPresetLabel('Asia/Tashkent', t('admin2.cset_tz_tashkent'))],
    ['Asia/Almaty', localizedPresetLabel('Asia/Almaty', t('admin2.cset_tz_almaty'))],
    ['Europe/Moscow', localizedPresetLabel('Europe/Moscow', t('admin2.cset_tz_moscow'))],
    ['Asia/Dubai', localizedPresetLabel('Asia/Dubai', t('admin2.cset_tz_dubai'))],
    ['UTC', 'UTC (UTC+0)'],
  ]);
  const clinicTimezone = settings.clinic_timezone || 'Asia/Tashkent';
  const clinicTimezoneLabel = localizedPresets.get(clinicTimezone) ?? clinicTimezone;
  const typedZone = browserValidatedIanaZone(timezoneSearch.trim());
  const search = normalizeTimezoneSearch(timezoneSearch.trim());
  const selectableZones = new Set([
    ...knownIanaZones,
    ...[...localizedPresets.keys()].filter((zone) => browserValidatedIanaZone(zone) !== null),
    ...(typedZone ? [typedZone] : []),
  ]);
  // Retain the loaded value even when the browser omits an alias, or when
  // filtering. Search alone never changes the selected or saved setting.
  const timezones = [...new Set([...selectableZones, clinicTimezone])]
    .sort()
    .map((value) => ({ value, label: localizedPresets.get(value) ?? value }))
    .filter(({ value, label }) => value === clinicTimezone || value === typedZone ||
      normalizeTimezoneSearch(value).includes(search) || normalizeTimezoneSearch(label).includes(search));

  useEffect(() => {
    loadSettings();
    loadTicketPrintSettings();
    // Load-on-mount only: the loaders read stable API bindings, not reactive values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadSettings = async () => {
    try {
      setLoading(true);
      const data = await fetchClinicSettings('clinic');
      const settingsObj: Record<string, string> = {};

      data.forEach((setting: { key: string; value: string }) => {
          settingsObj[setting.key] = setting.value;
        });

      setSettings(prev => ({ ...prev, ...settingsObj }));
    } catch (error) {
      logger.error('Ошибка загрузки настроек:', error);
      setMessage({ type: 'danger', text: t('admin2.cset_err_load') });
    } finally {
      setLoading(false);
    }
  };

  const handleInputChange = (key: string, value: string) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  const loadTicketPrintSettings = async () => {
    try {
      setTicketPrintLoading(true);
      const data = await fetchTicketPrintSettings();
      setTicketPrintSettings({ ...TICKET_PRINT_SETTINGS_DEFAULTS, ...data });
    } catch (error) {
      logger.error('Ошибка загрузки настроек печати талонов:', error);
      setTicketPrintMessage({ type: 'danger', text: t('admin2.cset_err_load_print') });
      setTicketPrintSettings({ ...TICKET_PRINT_SETTINGS_DEFAULTS });
    } finally {
      setTicketPrintLoading(false);
    }
  };

  const handleTicketPrintChange = (key: string, value: unknown) => {
    setTicketPrintSettings(prev => ({ ...prev, [key]: value }));
  };

  const handleLogoSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      // Проверяем тип файла
      if (!file.type.startsWith('image/')) {
        setMessage({ type: 'danger', text: t('admin2.cset_err_logo_type') });
        return;
      }

      // Проверяем размер (макс 5MB)
      if (file.size > 5 * 1024 * 1024) {
        setMessage({ type: 'danger', text: t('admin2.cset_err_logo_size') });
        return;
      }

      setLogoFile(file);

      // Создаем превью
      const reader = new FileReader();
      reader.onload = (e) => {
        if (e.target?.result) {
          setLogoPreview(e.target.result as string);
        }
      };
      reader.readAsDataURL(file);
    }
  };

  const uploadLogo = async (): Promise<string> => {
    if (!logoFile) return settings.clinic_logo_url;
    try {
      return await uploadLogoApi(logoFile);
    } catch (error) {
      logger.error('Ошибка загрузки логотипа:', error);
      throw error;
    }
  };

  const saveSettings = async () => {
    const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (
      !timePattern.test(settings.clinic_working_hours_start) ||
      !timePattern.test(settings.clinic_working_hours_end) ||
      settings.clinic_working_hours_start >= settings.clinic_working_hours_end
    ) {
      setMessage({ type: 'danger', text: t('admin2.cset_err_working_hours') });
      return;
    }

    try {
      setSaving(true);
      setMessage({ type: '', text: '' });

      // Сначала загружаем логотип если выбран новый
      let logoUrl = settings.clinic_logo_url;
      if (logoFile) {
        logoUrl = await uploadLogo();
      }

      // Подготавливаем настройки для отправки
      const settingsToSave = {
        ...settings,
        clinic_logo_url: logoUrl
      };

      await saveClinicSettingsApi({
        settings: settingsToSave
      });

      setMessage({ type: 'success', text: t('admin2.cset_success_save') });
      setLogoFile(null);
      setLogoPreview(null);

      // Обновляем логотип в настройках
      if (logoUrl !== settings.clinic_logo_url) {
        setSettings(prev => ({ ...prev, clinic_logo_url: logoUrl }));
      }
    } catch (error) {
      logger.error('Ошибка сохранения:', error);
      setMessage({ type: 'danger', text: t('admin2.cset_err_save') });
    } finally {
      setSaving(false);
    }
  };

  const saveTicketPrintSettingsHandler = async () => {
    try {
      setTicketPrintSaving(true);
      setTicketPrintMessage({ type: '', text: '' });
      const savedSettings = await saveTicketPrintSettingsApi(ticketPrintSettings);
      setTicketPrintSettings({ ...TICKET_PRINT_SETTINGS_DEFAULTS, ...(savedSettings as Record<string, unknown>) });
      setTicketPrintMessage({ type: 'success', text: t('admin2.cset_success_save_print') });
    } catch (error) {
      logger.error('Ошибка сохранения настроек печати талонов:', error);
      setTicketPrintMessage({ type: 'danger', text: t('admin2.cset_err_save_print') });
    } finally {
      setTicketPrintSaving(false);
    }
  };

  const resetLogo = () => {
    setLogoFile(null);
    setLogoPreview(null);
  };

  if (loading) {
    return (
      <div className="admin-p-0-bg-bg-primary">
        <Card className="admin-p-24-ta-center">
          <div className="admin-flex-ai-center-jc-center-gap-12">
            <RefreshCw className="admin-w-32-h-32-blue-anim-spin1slinearinfinite" />
            <span className="admin-lg-secondary-med">
              {t('admin2.cset_loading')}
            </span>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="admin-p-0-bg-bg-primary">
      <Card className="p-6">
        {/* Заголовок */}
        <div className="admin-flex-ai-center-jc-between-mb-24-pb-24-borderbottom-0a48a6">
          <div>
            <h2 className="admin-2xl-semi-primary-m-008px0-flex-ai-center-gap-12">
              <Building2 className="admin-w-32-h-32-blue" />
              {t('admin2.cset_title')}
            </h2>
            <p className="admin-secondary-sm-m-0">
              {t('admin2.cset_subtitle')}
            </p>
          </div>

          <div className="admin-flex-gap-12">
            <Button
              variant="outline"
              onClick={loadSettings}
              disabled={loading}
              className="admin-flex-ai-center-gap-8-p-8px16"
            >
              <RefreshCw className="w-4 h-4" />
              {t('admin2.cset_btn_refresh')}
            </Button>
            <Button
              onClick={saveSettings}
              disabled={saving}
              className="admin-flex-ai-center-gap-8-bg-blue-bd-none-p-8px16"
            >
              {saving ? (
                <RefreshCw className="admin-w-16-h-16-anim-spin1slinearinfinite" />
              ) : (
                <Save className="w-4 h-4" />
              )}
              {t('admin2.cset_btn_save')}
            </Button>
          </div>
        </div>

        {/* Сообщения */}
        {message.text && (
          <Card className="admin-p-16-mb-24" style={{ '--admin-backgroundColor': message.type === 'success' ? 'var(--mac-success-bg)' : 'var(--mac-error-bg)', '--admin-border': message.type === 'success' ? '1px solid var(--mac-success-border)' : '1px solid var(--mac-error-border)' } as CSSProperties}>
            <div className="flex items-center justify-center gap-2">
              {message.type === 'success' ? (
                <CheckCircle className="admin-w-20-h-20-success" />
              ) : (
                <AlertCircle className="admin-w-20-h-20-error" />
              )}
              <span className="admin-sm-med" style={{ '--admin-color': message.type === 'success' ? 'var(--mac-success)' : 'var(--mac-error)' } as CSSProperties}>
                {message.text}
              </span>
            </div>
          </Card>
        )}

        <div className="admin-grid-gtc-rauto-fitcminmax400pxc1fr-gap-24-mb-24">
          {/* Основная информация */}
          <Card className="p-6">
            <h3 className="admin-lg-semi-primary-mb-16-flex-ai-center-gap-8">
              <Building2 className="admin-w-20-h-20-blue" />
              {t('admin2.cset_h_basic')}
            </h3>

            <div className="flex flex-col gap-4">
              <div>
                <label className="admin-block-sm-med-primary-mb-8">
                  {t('admin2.cset_label_name')}
                </label>
                <Input
                  type="text"
                  value={settings.clinic_name || ''}
                  onChange={(e) => handleInputChange('clinic_name', e.target.value)}
                  placeholder={t('admin2.cset_ph_name')}
                  className="w-full"
                />
              </div>

              <div>
                <label className="admin-sm-med-primary-mb-8-flex-ai-center-gap-4">
                  <MapPin className="w-4 h-4" />
                  {t('admin2.cset_label_address')}
                </label>
                <Textarea
                  value={settings.clinic_address || ''}
                  onChange={(e) => handleInputChange('clinic_address', e.target.value)}
                  rows={2}
                  placeholder={t('admin2.cset_ph_address')}
                  className="w-full"
                />
              </div>

              <div>
                <label className="admin-sm-med-primary-mb-8-flex-ai-center-gap-4">
                  <Phone className="w-4 h-4" />
                  {t('admin2.cset_label_phone')}
                </label>
                <Input
                  type="tel"
                  value={settings.clinic_phone || ''}
                  onChange={(e) => handleInputChange('clinic_phone', e.target.value)}
                  placeholder="+998 (90) 123-45-67"
                  className="w-full"
                />
              </div>

              <div>
                <label className="admin-sm-med-primary-mb-8-flex-ai-center-gap-4">
                  <Mail className="w-4 h-4" />
                  Email
                </label>
                <Input
                  type="email"
                  value={settings.clinic_email || ''}
                  onChange={(e) => handleInputChange('clinic_email', e.target.value)}
                  placeholder="info@clinic.com"
                  className="w-full"
                />
              </div>

              <div className="admin-grid-autofit-220-16">
                <div>
                  <label className="admin-sm-med-primary-mb-8-flex-ai-center-gap-4">
                    <Clock className="w-4 h-4" />
                    {t('admin2.cset_label_working_hours_start')}
                  </label>
                  <Input
                    type="time"
                    aria-label={t('admin2.cset_label_working_hours_start')}
                    value={settings.clinic_working_hours_start}
                    onChange={(e) => handleInputChange('clinic_working_hours_start', e.target.value)}
                  />
                </div>
                <div>
                  <label className="admin-sm-med-primary-mb-8-flex-ai-center-gap-4">
                    <Clock className="w-4 h-4" />
                    {t('admin2.cset_label_working_hours_end')}
                  </label>
                  <Input
                    type="time"
                    aria-label={t('admin2.cset_label_working_hours_end')}
                    value={settings.clinic_working_hours_end}
                    onChange={(e) => handleInputChange('clinic_working_hours_end', e.target.value)}
                  />
                </div>
              </div>
              <p className="admin-xs-tertiary-mt-4-m-4px000">
                {t('admin2.cset_hint_working_hours')}
              </p>
            </div>
          </Card>

          {/* Системные настройки */}
          <Card className="p-6">
            <h3 className="admin-lg-semi-primary-mb-16-flex-ai-center-gap-8">
              <Globe className="admin-w-20-h-20-success" />
              {t('admin2.cset_h_system')}
            </h3>

            <div className="flex flex-col gap-4">
              <div>
                <label htmlFor={timezoneControlId} className="admin-sm-med-primary-mb-8-flex-ai-center-gap-4">
                  <Clock className="w-4 h-4" />
                  {t('admin2.cset_label_timezone')}
                </label>
                <div className="flex flex-col gap-2">
                  <Input
                    type="search"
                    aria-label={`${t('common.search')} — ${t('admin2.cset_aria_timezone')}`}
                    placeholder={`${t('common.search')} (IANA: Area/Location)`}
                    value={timezoneSearch}
                    onChange={(event) => setTimezoneSearch(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <select
                    id={timezoneControlId}
                    aria-label={`${clinicTimezoneLabel} — ${t('admin2.cset_aria_timezone')}`}
                    aria-describedby={timezoneHintId}
                    value={clinicTimezone}
                    className="admin-form-select w-full"
                    onChange={(event) => {
                      const zone = event.target.value;
                      if (!selectableZones.has(zone)) return;
                      handleInputChange('clinic_timezone', zone);
                      setTimezoneSearch('');
                    }}
                  >
                    {timezones.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
                <p id={timezoneHintId} className="admin-xs-tertiary-mt-4-m-4px000">
                  {t('admin2.cset_hint_timezone')}
                </p>
              </div>

              {/* Логотип */}
              <div>
                <label className="admin-sm-med-primary-mb-8-flex-ai-center-gap-4">
                  <Image className="w-4 h-4" />
                  {t('admin2.cset_label_logo')}
                </label>

                {/* Текущий логотип */}
                {(settings.clinic_logo_url || logoPreview) && (
                  <div className="mb-3">
                    <div className="admin-w-128-h-80-bd-2dashedvar-mac-border-radius-var--mac-radius-md-flex-ai-cent-5f1cf18b">
                      <img
                        src={logoPreview || settings.clinic_logo_url}
                        alt={t('admin2.cset_alt_logo')}
                        className="admin-maxw-100pct-maxh-100pct-of-contain"
                      />
                    </div>
                    {logoPreview && (
                      <Button
                        variant="outline"
                        onClick={resetLogo}
                        className="admin-mt-8-p-4px8-xs"
                      >
                        {t('admin2.cset_btn_cancel')}
                      </Button>
                    )}
                  </div>
                )}

                {/* Загрузка логотипа */}
                <div className="admin-flex-ai-center">
                  <input
                    type="file"
                    aria-label={t('admin2.cset_aria_logo_upload')}
                    accept="image/*"
                    onChange={handleLogoSelect}
                    className="admin-none"
                    id="logo-upload"
                  />
                  <label
                    htmlFor="logo-upload"
                    className="admin-cursor-pointer-inline-flex-ai-center-p-8px16-bd-1solidvar-mac-border-radiu-832d1430"
                    onMouseEnter={(e) => {
                      e.currentTarget.style.backgroundColor = 'var(--mac-accent-bg)';
                      e.currentTarget.style.borderColor = 'var(--mac-accent-blue)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = 'var(--mac-bg-secondary)';
                      e.currentTarget.style.borderColor = 'var(--mac-border)';
                    }}
                  >
                    <Upload className="w-4 h-4 mr-2" />
                    {t('admin2.cset_btn_choose_file')}
                  </label>
                </div>
                <p className="admin-xs-tertiary-mt-4-m-4px000">
                  {t('admin2.cset_hint_logo')}
                </p>
              </div>
            </div>
          </Card>
        </div>

        <Card className="p-6">
          <div className="admin-flex-ai-center-jc-between-gap-16-mb-20-pb-20-borderbottom-0a48a6">
            <div>
              <h3 className="admin-lg-semi-primary-m-008px0-flex-ai-center-gap-8">
                <Printer className="admin-w-20-h-20-blue" />
                {t('admin2.cset_h_print')}
              </h3>
              <p className="admin-secondary-sm-m-0-maxw-720">
                {t('admin2.cset_print_desc')}
              </p>
              <p className="admin-tertiary-xs-m-8px000-maxw-720">
                {t('admin2.cset_print_cabinet_note')}
              </p>
            </div>

            <div className="admin-flex-gap-12-wrap-jc-end">
              <Button
                variant="outline"
                onClick={loadTicketPrintSettings}
                disabled={ticketPrintLoading}
                className="admin-flex-ai-center-gap-8-p-8px16"
              >
                <RefreshCw className="w-4 h-4" />
                {t('admin2.cset_btn_refresh')}
              </Button>
              <Button
                onClick={saveTicketPrintSettingsHandler}
                disabled={ticketPrintSaving || ticketPrintLoading}
                className="admin-flex-ai-center-gap-8-bg-blue-bd-none-p-8px16"
              >
                {ticketPrintSaving ? (
                  <RefreshCw className="admin-w-16-h-16-anim-spin1slinearinfinite" />
                ) : (
                  <Save className="w-4 h-4" />
                )}
                {t('admin2.cset_btn_save')}
              </Button>
            </div>
          </div>

          {ticketPrintMessage.text && (
            <Card className="admin-p-16-mb-20" style={{ '--admin-backgroundColor': ticketPrintMessage.type === 'success' ? 'var(--mac-success-bg)' : 'var(--mac-error-bg)', '--admin-border': ticketPrintMessage.type === 'success' ? '1px solid var(--mac-success-border)' : '1px solid var(--mac-error-border)' } as CSSProperties}>
              <div className="flex items-center justify-center gap-2">
                {ticketPrintMessage.type === 'success' ? (
                  <CheckCircle className="admin-w-20-h-20-success" />
                ) : (
                  <AlertCircle className="admin-w-20-h-20-error" />
                )}
                <span className="admin-sm-med" style={{ '--admin-color': ticketPrintMessage.type === 'success' ? 'var(--mac-success)' : 'var(--mac-error)' } as CSSProperties}>
                  {ticketPrintMessage.text}
                </span>
              </div>
            </Card>
          )}

          {ticketPrintLoading ? (
            <div className="admin-flex-ai-center-jc-center-gap-12-p-24px0-secondary">
              <RefreshCw className="admin-w-24-h-24-anim-spin1slinearinfinite" />
              <span>{t('admin2.cset_loading_print')}</span>
            </div>
          ) : (
            <div className="admin-grid-gtc-rauto-fitcminmax280pxc1fr-gap-12">
              {TICKET_PRINT_SETTINGS_DEFINITIONS.map((item) => (
                <div
                  key={item.key}
                  className="admin-p-14-radius-var--mac-radius-md-bd-1solidvar-mac-border-bg-bg-secondary"
                >
                  <Checkbox
                    checked={Boolean(ticketPrintSettings[item.key as keyof typeof ticketPrintSettings])}
                    onChange={(checked) => handleTicketPrintChange(item.key, checked)}
                    label={item.label}
                    description={item.description}
                    disabled={ticketPrintSaving}
                    size="md"
                  />
                </div>
              ))}
            </div>
          )}
        </Card>
      </Card>
    </div>
  );
};

export default ClinicSettings;

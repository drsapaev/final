
/**
 * CartStepV2 — Step 2 of AppointmentWizardV2.
 *
 * UX Audit Stage 3 (Wizard issue 5.2):
 * Вынесен из AppointmentWizardV2.jsx.
 * Этот компонент отвечает за корзину услуг: выбор категории, поиск услуг,
 * добавление в корзину, редактирование позиций, повторные назначения.
 *
 * Props передаются из родительского AppointmentWizardV2.
 */

import { useMemo } from 'react';
import { AlertCircle, X } from 'lucide-react';
import { Button, Tooltip } from '../ui/macos';
import { normalizeCategoryCode, parseServiceCode } from '../../utils/serviceCodeUtils';
import { MIXED_REPEAT_WARNING, collectDoctorAssignmentGaps, filterDoctorsForService, getWizardDoctorDisplayName, queueTagToWizardCategory, type DoctorsRequestStatus } from './wizardUtils';
// UX Audit R-3.3: largest inline style blocks migrated to CSS classes.
import './CartStepV2.css';
import { useTranslation } from '../../i18n/useTranslation';
import React from "react";

// === Domain types ===
// CartStepV2 is step 2 of AppointmentWizardV2. The parent owns all state;
// the child receives data + callbacks. Service / doctor / cart shapes are
// dynamic (backend-driven), so they ride along via index signatures.

const CATALOG_CATEGORIES = new Set(['specialists', 'laboratory', 'procedures', 'other', 'xray', 'ultrasound', 'physiotherapy']);

export interface CartItem {
  id?: string | number;
  service_id?: string | number;
  service?: string;
  name?: string;
  quantity?: number;
  price?: number;
  service_price?: number;
  doctor_id?: string | number | null;
  doctor_name?: string;
  doctor?: string;
  visit_type?: string;
  [key: string]: unknown;
}

export interface CartState {
  items?: CartItem[];
  [key: string]: unknown;
}

export interface CartService {
  id?: string | number;
  name: string;
  category_code?: string;
  queue_tag?: string;
  service_code?: string;
  code?: string;
  is_consultation?: boolean;
  // Метаданные каталога для раскладки услуги по карточкам врачей.
  requires_doctor?: boolean;
  doctor_selection_required?: boolean;
  doctor_booking_available?: boolean;
  department_key?: string;
  // RQ-08.a: серверные допустимые специальности врача (null — не применимо);
  // приоритетный путь фильтра врача, UI не зависит от alias-таблицы.
  accepted_specialties?: string[] | null;
  price?: number;
  duration?: number;
  [key: string]: unknown;
}

export interface CartDoctor {
  id?: string | number;
  name?: string;
  full_name?: string;
  specialty?: string;
  [key: string]: unknown;
}

export interface CartErrors {
  [key: string]: unknown;
}

export interface RepeatEligibility {
  eligible?: boolean;
  reason?: string;
  repeat_discount_percent?: number;
  [key: string]: unknown;
}

export interface RepeatEligibilityMap {
  [itemId: string]: RepeatEligibility | undefined | null | unknown;
}

export interface RepeatSuggestionSummary {
  [key: string]: unknown;
}

export interface CartStepV2Props {
  /** Cart state (items + visit metadata). */
  cart: CartState;
  /** Add a service to the cart. */
  onAddToCart: (service: CartService, doctor?: CartDoctor | null) => void;
  /** Remove an item from the cart by id. */
  onRemoveFromCart: (itemId: string | number | undefined) => void;
  /** All available services (filtered + grouped internally). */
  servicesData: CartService[];
  plannedVisitCount?: number;
  servicesStatus?: 'loading' | 'loaded' | 'error';
  onReloadServices?: () => void;
  /** Doctor lookup (array or map keyed by id). */
  doctorsData: CartDoctor[] | Record<string, CartDoctor>;
  /** Inline validation errors keyed by field. */
  errors?: CartErrors;
  /** Currently active category tab. */
  activeCategory: string;
  /** Service search query string. */
  searchQuery: string;
  /** Wizard edit mode; existing cart assignment remains read-only. */
  editMode?: boolean;
  /** QR full-update retains this owner. null means the owner could not be resolved. */
  lockedDoctorId?: string | number | null;
  /** SSOT: function to resolve a service display name (accepts cart item or service). */
  getServiceName: (itemOrService: { service_id?: string | number; name?: string; [key: string]: unknown }) => string;
  /** Update a single field on a cart item. Caller signature is (itemId, field, value). */
  onUpdateItem: (itemId: string | number | undefined, field: string, value: unknown) => void;
  /** Map of cart-item-id → repeat eligibility flag. */
  repeatEligibilityByItemId?: RepeatEligibilityMap;
  /** Loading flag for repeat eligibility lookups. */
  isRepeatEligibilityLoading?: boolean;
  /** Apply a repeat-eligibility suggestion (caller may pass an item id or none). */
  onApplyRepeatSuggestion?: (...args: unknown[]) => void;
  /** Summary of repeat suggestions shown to the user. */
  repeatSuggestionSummary?: RepeatSuggestionSummary;
  /** Fix D: server-side quote status. When provided, totals come from the backend quote (SSOT). */
  cartQuoteStatus?: 'idle' | 'loading' | 'ready' | 'error';
  /** Fix D: authoritative server-computed cart total (from /registrar/cart/quote). */
  cartQuoteTotal?: number | null;
  /** Fix D: server quote failure detail (e.g. «для услуги не указана цена»). */
  cartQuoteMessage?: string;
  /**
   * Round-3 review PR 3511 (P2): статус запроса списка врачей. Только 'loaded'
   * подтверждает достоверность roster — в том числе ПУСТОГО (тогда
   * закреплённые услуги дают doctor_missing с инструкцией). 'loading'/
   * 'error' не создают ложных конфиг-ошибок. Не передан (legacy-вызовы) —
   * переданный массив считается достоверным (прежний pure-default).
   */
  doctorsRequestStatus?: DoctorsRequestStatus;
  [key: string]: unknown;
}

const CartStepV2 = ({
  cart,
  onAddToCart,
  onRemoveFromCart,
  servicesData,
  plannedVisitCount = 0,
  servicesStatus = 'loaded',
  onReloadServices,
  doctorsData,
  errors,
  // New props from parent
  activeCategory,
  searchQuery,
  lockedDoctorId,
  getServiceName, // ✅ SSOT: Функция для получения названий услуг
  onUpdateItem,
  repeatEligibilityByItemId,
  isRepeatEligibilityLoading,
  onApplyRepeatSuggestion,
  repeatSuggestionSummary,
  cartQuoteStatus,
  cartQuoteTotal,
  cartQuoteMessage,
  doctorsRequestStatus
}: CartStepV2Props) => {
  const { t: rawT } = useTranslation(); const t = rawT;
  const doctorRowLabel = (name: string) =>
    t('misc.csv_vrach_row_doctorname').replace('{row.doctorName}', name);
  // Local state removed - lifted to AppointmentWizardV2

  // Categories are now defined globally at the top of the file


  // PR 3438 review P1-1: классификация doctor-card — ТОЛЬКО серверное
  // решение doctor_selection_required (учитывает queue ownership: тег
  // ресурсной очереди владеет записью, K10/ecg-подобные услуги НЕ
  // doctor-performed и остаются в общем списке). Fallback на прежнюю
  // формулу по сырым флагам — только для легаси-ответов каталога без
  // поля (DTO RQ-05.b делает его обязательным).
  const isDoctorPerformed = (service: CartService) => {
    const serverDecision = service.doctor_selection_required;
    if (typeof serverDecision === 'boolean') return serverDecision;
    return Boolean(service.is_consultation || service.requires_doctor);
  };

  // Фильтрация и группировка услуг
  const getDisplayedServices = () => {
    if (!Array.isArray(servicesData)) return [];

    const filtered = servicesData;

    // 1. Фильтрация по поиску (Глобальный поиск)
    if (searchQuery.trim()) {
      const query = searchQuery.trim().toLowerCase();
      return filtered.filter((service) =>
      service.name.toLowerCase().includes(query) ||
      Boolean(service.service_code && String(service.service_code).toLowerCase().includes(query)) ||
      Boolean(!service.service_code && service.code && String(service.code).toLowerCase().includes(query))
      );
    }

    // 2. Фильтрация по категории (если нет поиска)
    // Edit mode loads every service, but category tabs still filter what is displayed.
    return filtered.filter((service) => {
      const routedCategory = queueTagToWizardCategory(service.queue_tag);
      if (routedCategory && CATALOG_CATEGORIES.has(activeCategory)) return activeCategory === routedCategory;
      const normalizedCategory = service.category_code
        ? normalizeCategoryCode(service.category_code)
        : parseServiceCode(service.service_code).category;
      const doctorPerformed = isDoctorPerformed(service);

      // RQ-07 / S-05: классификация — ТОЛЬКО по каноническим метаданным DTO:
      // category_code (SSOT-нормализация serviceCodeUtils) и is_consultation.
      // Прежние эвристики по тексту названия (name.includes('консультация'/
      // 'экг'/'эхокг'/'рентген')) и по legacy-кодам (K10/K11/'ECG'/^S\d+$)
      // убраны: смена локали или новый код услуги не должны прятать услугу
      // и не должны менять её группу (услуга категории K с переводным
      // названием исчезала из всех вкладок; услуга категории P со словом
      // «консультация» уезжала в «Специалистов»). Название участвует только
      // в поиске выше. При неизвестном category_code — fallback на канонический
      // префикс service_code (parseServiceCode), не на текст названия.

      switch (activeCategory) {
        case 'specialists':
          // Специалисты: каноническая категория (K/S/D → specialists) или
          // явный is_consultation из DTO. Legacy ЭКГ/ЭхоКГ (категория K)
          // остаются здесь без текстовых эвристик.
          return normalizedCategory === 'specialists' || doctorPerformed;
        case 'laboratory':
          return normalizedCategory === 'laboratory' && !doctorPerformed;
        case 'procedures':
          return normalizedCategory === 'procedures' && !doctorPerformed;
        case 'xray':
        case 'ultrasound':
        case 'physiotherapy':
          return false; // Only an explicit room tag can direct a service here.
        case 'other':
          // Неклассифицированные услуги (категория не распознана) остаются
          // видимыми явно на «Прочем» — не исчезают.
          return normalizedCategory === 'other' && !doctorPerformed;
        default:
          return true;
      }
    });
  };

  const displayedServices = getDisplayedServices();

  // The parent atomically increments or inserts the exact service/doctor pair.
  const handleServiceToggle = (service: CartService, doctor?: CartDoctor) =>
    onAddToCart(service, doctor ?? null);

  // Fix D: локальная сумма БЕЗ применения скидок — скидки считает backend
  // (_apply_service_discount): repeat configurable percent / benefit / all_free.
  // Раньше здесь repeat-консультации обнулялись и показывали неверный 0.
  // Когда передан cartQuoteStatus, отображается серверная квота (SSOT).
  const cartTotal = useMemo(() => {
    if (!Array.isArray(cart?.items)) return 0;
    const items = cart.items as CartItem[];
    let total = 0;
    items.forEach((item) => {
      // Fix D: отсутствие цены не сворачивается в 0 — учёт через quote-error
      total += (Number(item.service_price) || 0) * (item.quantity || 1);
    });
    return Math.round(total);
  }, [cart?.items, servicesData]);

  // Fix D: строка «Итого» — только серверный расчёт, когда статус известен
  const totalDisplay = (() => {
    if (cartQuoteStatus === 'loading') return t('misc.aw_quote_calculating');
    if (cartQuoteStatus === 'ready' && cartQuoteTotal != null) {
      return `${Number(cartQuoteTotal).toLocaleString('ru-RU')} ${t('misc.aw_currency_sum')}`;
    }
    if (cartQuoteStatus === 'error') return t('misc.aw_quote_error');
    if (cartQuoteStatus === undefined || cartQuoteStatus === 'idle') {
      // Standalone-использование (stories) без квоты: сумма без скидок.
      if (cart?.discount_mode && cart.discount_mode !== 'none') {
        return t('misc.aw_quote_calculating');
      }
      return `${cartTotal.toLocaleString('ru-RU')} ${t('misc.aw_currency_sum')}`;
    }
    return t('misc.aw_quote_calculating');
  })();

  const normalizedDoctorsData = useMemo(() => {
    if (Array.isArray(doctorsData)) {
      return doctorsData.filter((doctor): doctor is CartDoctor =>
        Boolean(doctor && typeof doctor === 'object' && !Array.isArray(doctor) && doctor.id != null && doctor.active !== false && doctor.is_active !== false)
      );
    }

    if (!doctorsData || typeof doctorsData !== 'object') {
      return [];
    }

    return Object.values(doctorsData)
      .flatMap((value) => (Array.isArray(value) ? value : [value]))
      .filter((doctor): doctor is CartDoctor =>
        Boolean(doctor && typeof doctor === 'object' && !Array.isArray(doctor) && doctor.id != null && doctor.active !== false && doctor.is_active !== false)
      );
  }, [doctorsData]);

  const selectedItemForService = (service: CartService, doctorId: string | number | null): CartItem | undefined =>
    cart?.items?.find((item) => {
      if (String(item.doctor_id ?? '') !== String(doctorId ?? '')) return false;
      if (service.id != null && String(item.service_id) === String(service.id)) return true;
      if (item.service_id != null || !service.service_code) return false;
      const itemCode = String(item.service_name || item._temp_name || '').toUpperCase().trim();
      const serviceCode = String(service.service_code).toUpperCase().trim();
      return itemCode === serviceCode ||
        itemCode.replace(/^([A-Z])0+(\d+)$/, '$1$2') === serviceCode.replace(/^([A-Z])0+(\d+)$/, '$1$2');
    });

  const doctorServices = displayedServices.filter(isDoctorPerformed);
  const regularServices = displayedServices.filter((service) => !isDoctorPerformed(service));
  const doctorQuery = searchQuery.trim().toLowerCase();
  const specialtyLabel = (value?: string) => {
    if (!value) return '';
    const key = 'clinicWizard.' + value;
    const label = t(key);
    return label && label !== key ? label : value;
  };
  const showDoctorCards = Boolean(doctorQuery) || doctorServices.length > 0 || activeCategory === 'specialists';
  const doctorGroups = (showDoctorCards ? normalizedDoctorsData : [])
    .filter((doctor) => lockedDoctorId === undefined ||
      (lockedDoctorId !== null && String(doctor.id) === String(lockedDoctorId)))
    .map((doctor) => {
      const doctorName = getWizardDoctorDisplayName(doctor);
      const matchesDoctor = Boolean(doctorQuery && (
        doctorName.toLowerCase().includes(doctorQuery) ||
        specialtyLabel(doctor.specialty).toLowerCase().includes(doctorQuery) ||
        String(doctor.specialty || '').toLowerCase().includes(doctorQuery)
      ));
      const candidateServices = matchesDoctor ? servicesData.filter(isDoctorPerformed) : doctorServices;
      return {
        doctor,
        doctorName,
        matchesDoctor,
        services: candidateServices.filter((service) => filterDoctorsForService([doctor], service).length > 0),
      };
    })
    .filter((group) => {
      if (group.services.length || group.matchesDoctor) return true;
      if (doctorQuery) return false;
      // A room signatory with no personal consultation is booked via the
      // shared queue. Keep other empty cards so missing assignments stay visible.
      const tag = String(group.doctor.specialty ?? '').trim().toLowerCase();
      return !queueTagToWizardCategory(tag) || !servicesData.some(service =>
        String(service.queue_tag || '').trim().toLowerCase() === tag && !isDoctorPerformed(service));
    });

  // Workstream A (Task 3): услуги с явным назначением (Service.doctor_id),
  // которые не может предложить НИ одна карточка — назначенный врач
  // неактивен/отсутствует или не проходит специальность услуги. Не
  // переезжают к коллегам: показываем точную причину и путь администратора.
  // Round-3 review PR 3511 (P2): пустой roster судится только когда запрос врачей
  // УСПЕШНО завершён ('loaded') — иначе (loading/error) блок не показываем,
  // чтобы сбой загрузки не выглядел конфиг-ошибкой каталога. Проп не передан
  // (legacy) — массив по-прежнему считается достоверным.
  const doctorAssignmentGaps = useMemo(
    () => collectDoctorAssignmentGaps(servicesData, normalizedDoctorsData, {
      rosterLoaded: doctorsRequestStatus === undefined ? undefined : doctorsRequestStatus === 'loaded',
    }),
    [servicesData, normalizedDoctorsData, doctorsRequestStatus],
  );

  const displayedServiceIds = new Set(displayedServices.map((service) => String(service.id)));
  const visibleAssignmentGaps = doctorAssignmentGaps.filter((gap) => displayedServiceIds.has(String(gap.serviceId)));

  const consultationRows = useMemo(() =>
  (cart?.items || []).
  map((item) => {
    const service = servicesData?.find((s) => s.id === item.service_id);
    if (!service?.is_consultation) {
      return null;
    }
    const doctor = normalizedDoctorsData.find((d) => String(d.id) === String(item.doctor_id));
    return {
      itemId: item.id,
      serviceName: getServiceName ? getServiceName(item) : service.name,
      doctorName: doctor ? getWizardDoctorDisplayName(doctor) : item.doctor_name || null,
      eligibility: repeatEligibilityByItemId?.[item.id ?? ''] || null
    };
  }).
  filter((r): r is NonNullable<typeof r> => r !== null),
  [cart?.items, servicesData, normalizedDoctorsData, getServiceName, repeatEligibilityByItemId]);

  return (
    // UX Audit R-3.3: main container inline style → .cart-step-v2 class
    <div className="cart-step-v2">
      {/* Верхняя панель: Поиск и Категории */}
      {/* Верхняя панель: Поиск и Категории */}


      {/* Основная область: Сетка услуг (Скролл внутри) */}
      <div className="cart-step-v2__services-area">
        {servicesStatus === 'loading' && <p role="status">{t('common.loading')}</p>}
        {servicesStatus === 'error' &&
        <div className="cart-step-v2__empty-services" role="alert">
          <p>{t('misc.aw_services_list_update_failed')}</p>
          {onReloadServices &&
          <Button type="button" onClick={onReloadServices}>
            {t('misc.aw_refresh_services_title')}
          </Button>}
        </div>}
        {servicesStatus === 'loaded' && <>
        {searchQuery &&
        <div className="cart-step-v2__search-info">
            {t('misc.aw_service_search_results', { count: new Set([...regularServices, ...doctorGroups.flatMap((group) => group.services)].map((service) => service.id)).size })}
          </div>
        }

        {visibleAssignmentGaps.length > 0 &&
        <details className="cart-step-v2__assignment-gaps">
          <summary>{t('misc.aw_doctor_assignment_gap_title')}</summary>
          <ul>
            {visibleAssignmentGaps.map((gap) => (
              <li key={`${String(gap.serviceId)}:${String(gap.pinnedDoctorId)}`}>
                {gap.reason === 'doctor_missing'
                  ? t('misc.aw_doctor_assignment_gap_missing', {
                      service: gap.serviceName,
                      id: String(gap.pinnedDoctorId),
                    })
                  : t('misc.aw_doctor_assignment_gap_specialty', {
                      service: gap.serviceName,
                    })}
              </li>
            ))}
          </ul>
          <span className="cart-step-v2__discount-hint">
            {t('misc.aw_doctor_assignment_gap_path')}
          </span>
        </details>
        }

        {doctorGroups.length > 0 &&
        <div className="cart-step-v2__doctor-grid">
          {doctorGroups.map(({ doctor, doctorName, services }) =>
            <section key={String(doctor.id)} className="cart-step-v2__doctor-card" aria-label={doctorName}>
              <div className="cart-step-v2__doctor-header">
                <strong className="cart-step-v2__doctor-name">{doctorName}</strong>
                <span className="cart-step-v2__doctor-meta">
                  {[specialtyLabel(doctor.specialty), doctor.cabinet != null && t('misc.aw_doctor_cabinet', { cabinet: doctor.cabinet })]
                    .filter(Boolean).join(' · ')}
                </span>
              </div>
              <div className="cart-step-v2__doctor-services">
                {services.map((service) => {
                  const selectedItem = selectedItemForService(service, doctor.id ?? null);
                  const bookingUnavailable = service.doctor_booking_available === false;
                  const unavailableHint = t('misc.aw_service_queue_unavailable');
                  return <button
                    key={`${String(doctor.id)}:${String(service.id)}`}
                    type="button"
                    className={`cart-step-v2__doctor-service ${selectedItem ? 'selected' : ''}`}
                    aria-label={bookingUnavailable
                      ? `${service.name} — ${doctorName}. ${unavailableHint}`
                      : `${t('misc.snm_btn_add_service')}: ${service.name} — ${doctorName}`}
                    disabled={bookingUnavailable}
                    onClick={() => handleServiceToggle(service, doctor)}>
                    <span className="cart-step-v2__service-info">
                      <span className="cart-step-v2__service-name-row">
                        {service.service_code && <span className="cart-step-v2__service-code">{String(service.service_code).toUpperCase()}</span>}
                        <span className="cart-step-v2__service-name">{service.name}</span>
                      </span>
                      <span className="service-price-text">
                        {service.price != null
                          ? `${service.price.toLocaleString('ru-RU')} ${t('misc.aw_currency_sum')}`
                          : t('misc.aw_quote_price_not_set')}
                      </span>
                      {bookingUnavailable && <span className="cart-step-v2__discount-hint">{unavailableHint}</span>}
                    </span>
                    <span className="cart-step-v2__doctor-service-action">
                      {bookingUnavailable ? t('misc.qj_registration_unavailable') : selectedItem ? `+${selectedItem.quantity || 1}` : t('misc.snm_btn_add_service')}
                    </span>
                  </button>;
                })}
                {services.length === 0 &&
                  <span className="cart-step-v2__discount-hint">{t('admin2.sc_empty_title')}</span>}
              </div>
            </section>
          )}
        </div>
        }

        <div className="cart-step-v2__services-grid">
          {regularServices.map((service) => {
            const isInCart = Boolean(selectedItemForService(service, null));
            return (
              <label
                key={service.id}
                className={`compact-service-card ${isInCart ? 'selected' : ''}`}>

                <input type="checkbox" aria-label={service.name} checked={isInCart} onChange={() => handleServiceToggle(service)}
                  className="cart-step-v2__service-checkbox" />

                <div className="cart-step-v2__service-info">
                  <div className="service-name-text cart-step-v2__service-name-row" title={service.name}>
                    {/* PR-25: show service code badge for unambiguous identification */}
                    {service.service_code && (
                      <span className="cart-step-v2__service-code">
                        {String(service.service_code).toUpperCase()}
                      </span>
                    )}
                    <span className="cart-step-v2__service-name">{service.name}</span>
                  </div>
                  <div className="service-price-text">
                    {service.price != null
                      ? `${service.price.toLocaleString('ru-RU')} ${t('misc.aw_currency_sum')}`
                      : t('misc.aw_quote_price_not_set')}
                  </div>
                </div>
              </label>);

          })}

          {regularServices.length === 0 && doctorGroups.length === 0 &&
          <div className="cart-step-v2__empty-services">
              {doctorServices.length > 0
                ? lockedDoctorId === null
                  ? 'Врач исходной QR-записи не определён. Услуги врача добавить нельзя.'
                  : 'Нет доступного врача для этих услуг'
                : 'Услуги не найдены'}
            </div>
          }
        </div>
        </>}
      </div>

      {/* Нижняя панель: Корзина */}
      <div className="cart-step-v2__bottom-panel">
        <div className="cart-step-v2__summary-row">
          <span>Выбрано: {cart?.items?.reduce((sum, item) => sum + (item.quantity || 1), 0) || 0} шт.</span>
          <span className="cart-step-v2__cart-total">
            Итого: {totalDisplay}
          </span>
        </div>

        {cartQuoteStatus === 'error' && Boolean(cartQuoteMessage) &&
        <div className="cart-step-v2__discount-hint">
            {cartQuoteMessage}
          </div>
        }

        {consultationRows.length > 0 &&
        <div className="cart-step-v2__consultation-section">
            <div className="cart-step-v2__consultation-row">
              <span className="cart-step-v2__consultation-title">
                Повторная скидка для консультаций
              </span>
              <Button
              size="small"
              onClick={onApplyRepeatSuggestion}
              disabled={Boolean(isRepeatEligibilityLoading)}>
                Применить повторную скидку
              </Button>
            </div>

            {Boolean(repeatSuggestionSummary?.hasMixed) &&
          <div className="cart-step-v2__mixed-warning">
                {MIXED_REPEAT_WARNING}
              </div>
          }

            {consultationRows.map((row) => {
            const eligibility = row.eligibility as RepeatEligibility | null | undefined;
            const isEligible = Boolean(eligibility?.eligible);
            const reason = eligibility?.reason || t('misc.csv_proverka_nedostupna');
            const discount = Number(eligibility?.repeat_discount_percent || 0);
            return (
              <div key={row.itemId} className="cart-step-v2__consultation-row">
                  <div className="cart-step-v2__consultation-info">
                    <div className="cart-step-v2__consultation-service-name" title={row.serviceName}>
                      {row.serviceName}
                    </div>
                    <div className="cart-step-v2__consultation-doctor">
                      {row.doctorName ? doctorRowLabel(row.doctorName) : t('misc.csv_vrach_ne_vybran')}
                    </div>
                  </div>
                  {/* QW-10 fix: wrapped repeat-eligibility badge in Tooltip with explanation. */}
                  {/* Previously only had native title={reason} — users didn't know WHAT the badge meant. */}
                  <Tooltip
                    content={isRepeatEligibilityLoading && !row.eligibility ?
                      t('misc.csv_proveryaem_istoriyu_vizitov_') :
                      isEligible ?
                      t('misc.csv_etomu_patsientu_polozhena_po', { discount: discount, reason: reason }) :
                      t('misc.csv_povtornaya_skidka_nedostupna', { reason: reason })
                    }
                    position="top"
                    delay={300}>
                  <div style={{
                  flexShrink: 0,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  fontSize: 'var(--mac-font-size-xs)',
                  fontWeight: 'var(--mac-font-weight-semibold)',
                  color: isEligible ? 'var(--mac-success)' : 'var(--mac-warning)',
                  background: isEligible ?
                  'color-mix(in srgb, var(--mac-success), transparent 90%)' :
                  'color-mix(in srgb, var(--mac-warning), transparent 88%)',
                  border: isEligible ?
                  '1px solid color-mix(in srgb, var(--mac-success), transparent 75%)' :
                  '1px solid color-mix(in srgb, var(--mac-warning), transparent 70%)'
                }}>
                    {isRepeatEligibilityLoading && !row.eligibility ?
                  t('misc.csv_proverka') :
                  isEligible ?
                  t('misc.csv_dostupna_povtornaya_skidka_d', { discount: discount }) :
                  t('misc.csv_povtornaya_skidka_nedostupna_2', { reason: reason })}
                  </div>
                  </Tooltip>
                </div>);
          })}
          </div>
        }

        {/* Считаем визиты тем же способом, что и при оформлении корзины. */}
        {plannedVisitCount > 1 && (
            <div style={{
              marginBottom: 'var(--mac-spacing-2)',
              padding: '6px 10px',
              background: 'color-mix(in srgb, var(--mac-accent-blue, #007aff), transparent 88%)',
              border: '1px solid color-mix(in srgb, var(--mac-accent-blue, #007aff), transparent 75%)',
              borderRadius: 'var(--mac-radius-sm)',
              fontSize: 'var(--mac-font-size-xs)',
              fontWeight: 'var(--mac-font-weight-semibold)',
              color: 'var(--mac-accent-blue, #007aff)',
            }}>
              Будет создано визитов: {plannedVisitCount} · Услуг: {cart.items?.length}
            </div>
        )}

        {/* Горизонтальный скролл корзины */}
        {(() => { const ci = cart?.items; return Boolean(Array.isArray(ci) && ci.length > 0) as boolean; })() ? (
        <div style={{
          display: 'flex',
          gap: 'var(--mac-spacing-2)',
          overflowX: 'auto',
          paddingBottom: '4px'
        }}>
            {((cart?.items || []) as CartItem[]).map((item) => {
            // ✅ SSOT: Используем единую функцию для получения названия услуги
            const displayName = String(getServiceName ? getServiceName(item) : item.service_name || t('misc.csv_neizvestnaya_usluga'));
            const service = servicesData?.find((s) => s.id === item.service_id);
            const requiresDoctor = Boolean(service?.doctor_selection_required);
            const doctor = normalizedDoctorsData.find((candidate) => String(candidate.id) === String(item.doctor_id));
            const doctorName = doctor ? getWizardDoctorDisplayName(doctor) : item.doctor_name;

            return (
              <div key={item.id} style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 'var(--mac-spacing-1)',
                padding: '6px 8px',
                background: 'var(--mac-bg-secondary)',
                border: '1px solid var(--mac-border)',
                borderRadius: 'var(--mac-radius-sm)',
                fontSize: 'var(--mac-font-size-xs)',
                minWidth: requiresDoctor ? '240px' : 'auto'
              }}>
                  <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 'var(--mac-spacing-2)',
                  whiteSpace: 'nowrap'
                }}>
                    <span className="cart-step-v2__cart-item-name" title={displayName}>
                      {displayName}
                    </span>
                    {/* PR-23 P0 #2: quantity stepper */}
                    <div className="cart-step-v2__qty-controls">
                      <button
                        onClick={() => {
                          const newQty = (item.quantity || 1) - 1;
                          if (newQty <= 0) {
                            onRemoveFromCart(item.id);
                          } else {
                            onUpdateItem?.(item.id, 'quantity', newQty);
                          }
                        }}
                        aria-label={`Decrease quantity for ${displayName}`}
                        className="cart-step-v2__qty-btn">−</button>
                      <span className="cart-step-v2__qty-value">{item.quantity || 1}</span>
                      <button
                        onClick={() => onUpdateItem?.(item.id, 'quantity', (item.quantity || 1) + 1)}
                        aria-label={`Increase quantity for ${displayName}`}
                        className="cart-step-v2__qty-btn">+</button>
                    </div>
                    <button
                    onClick={() => onRemoveFromCart(item.id)}
                    aria-label={`Remove ${displayName} from appointment cart`}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--mac-danger)',
                      cursor: 'pointer',
                      padding: 0,
                      display: 'flex'
                    }}>

                      <X size={14} />
                    </button>
                  </div>
                  {item.doctor_id != null &&
                    <div className="cart-step-v2__cart-doctor-name">
                      {doctorRowLabel(doctorName || t('misc.aw_doctor_hash', { id: item.doctor_id }))}
                    </div>}
                  {requiresDoctor && item.doctor_id == null &&
                    <div className="cart-step-v2__discount-hint">{t('misc.aw_doctors_required')}</div>}
                </div>);

          })}
          </div>) : (

        <div className="cart-step-v2__footer-hint">
            Корзина пуста
          </div>
        )}

        {/* Ошибки валидации */}
        {/* Codex R10 PR 3118 (P2): errors?.quote в условии — сообщение уже
            приоритизирует errors.quote, но блок скрывался, когда квота
            простаивает/загружается и выставлена ТОЛЬКО quote-ошибка: кнопка
            выглядела «нажатой в пустоту». */}
        {Boolean(errors?.cart || errors?.doctors || errors?.repeat || errors?.quote) &&
        <div style={{
          padding: 'var(--mac-spacing-2)',
          background: 'color-mix(in srgb, var(--mac-error), transparent 82%)',
          border: '1px solid color-mix(in srgb, var(--mac-error), transparent 70%)',
          borderRadius: 'var(--mac-radius-sm)',
          color: 'var(--mac-error)',
          fontSize: 'var(--mac-font-size-xs)',
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--mac-spacing-2)'
        }}>
            <AlertCircle size={14} />
            {String(errors?.quote ?? errors?.cart ?? errors?.doctors ?? errors?.repeat ?? '')}
          </div>
        }
      </div>
    </div>);

};



export default CartStepV2;

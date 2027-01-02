import type { CSSProperties } from 'react';

import { useTranslation } from '../../i18n/useTranslation';
import { useEffect, useId, useRef, useState } from 'react';
import { useBeforeUnload } from '../../hooks/useNavigationGuard';
import { hasPriceChangeKeys, isPriceRevisionConflict, isUnknownTransportOutcome, parseExactPrice, priceRevisionMap, servicePriceId, verifiesPriceMutation } from '../../utils/servicePriceRevision';
import { api } from '../../api/client';
import { isAxiosError } from 'axios';
import logger from '../../utils/logger';
import {
  CheckSquare,
  X,
  Save,
  AlertCircle,
  DollarSign,
  Clock,
  Tag,
  Power
} from 'lucide-react';
import {
  Alert,
  Card,
  Button,
  Input,
  Checkbox,
  Select,
} from '../ui/macos';
import { notify } from '../../services/notify';
import type { ComponentType } from 'react';

interface ServiceItem {
  id: number | string;
  [key: string]: unknown;
}

// Local service-category shape. Named `ServiceCategoryDto` because
// `ServiceCategory` is a canonical domain type in @/types/domain/clinic.
interface ServiceCategoryDto {
  id: number | string;
  name_ru: string;
  [key: string]: unknown;
}

interface BatchFailedService {
  service_id: number | string;
  error: string;
}

interface BatchUpdateResult {
  updated_count: number;
  failed_count: number;
  updated_services?: Array<number | string>;
  failed_services: BatchFailedService[];
}

interface ServiceBatchField {
  key: string;
  label: string;
  type: 'number' | 'select' | 'boolean';
  options?: unknown[];
  icon: ComponentType<{ size?: number | string; className?: string; style?: CSSProperties }>;
}

interface ServiceBatchEditProps {
  selectedServices: ServiceItem[];
  categories: ServiceCategoryDto[];
  selectionRefreshing?: boolean;
  selectionRefreshFailed?: boolean;
  onRetrySelection?: () => void;
  onComplete: () => void;
  onCancel: () => void;
  blockedPriceIds?: string[];
  blockedMixedBatchIds?: string[];
  conflictPriceIds?: string[];
  onUnknownPriceOutcome?: (ids: string[]) => void;
  onUnknownMixedBatchOutcome?: (ids: string[]) => void;
}

const ServiceBatchEdit = ({ selectedServices, categories, selectionRefreshing = false, selectionRefreshFailed = false, onRetrySelection, onComplete, onCancel, blockedPriceIds = [], blockedMixedBatchIds = [], conflictPriceIds = [], onUnknownPriceOutcome, onUnknownMixedBatchOutcome }: ServiceBatchEditProps) => {
  const { t: rawT } = useTranslation(); const t = rawT;
  const [updates, setUpdates] = useState<Record<string, unknown>>({});
  const [comment, setComment] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<BatchUpdateResult | null>(null);
  // Price revision and selection are captured on opening, not derived from
  // live table props after a refresh. Only an explicit price refresh rebases.
  const [baseline, setBaseline] = useState(() => selectedServices.map(service => ({ ...service })));
  const [priceConflict, setPriceConflict] = useState(false);
  const [priceReviewed, setPriceReviewed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [priceOutcomeUnknown, setPriceOutcomeUnknown] = useState(false);
  const requestRef = useRef(false);
  const completionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completionDeliveredRef = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (completionTimerRef.current !== null) {
        clearTimeout(completionTimerRef.current);
        completionTimerRef.current = null;
      }
    };
  }, []);

  // Manual close and delayed success belong to this modal only. Neither may
  // clear the selection or draft of a later batch mounted by the catalog.
  const completeOnce = () => {
    if (!mountedRef.current || completionDeliveredRef.current) return;
    completionDeliveredRef.current = true;
    if (completionTimerRef.current !== null) {
      clearTimeout(completionTimerRef.current);
      completionTimerRef.current = null;
    }
    onComplete();
  };
  const monetary = hasPriceChangeKeys(updates);
  const pricePrecisionErrorId = useId();
  const draftPrice = parseExactPrice(updates.price);
  const invalidPricePrecision = Object.hasOwn(updates, 'price') && draftPrice === null;
  // Target identity remains fixed even after an explicit monetary refresh.
  const [selectionIds] = useState(() => selectedServices.map(service => String(service.id)));
  const [selectionInvalidated, setSelectionInvalidated] = useState(false);
  const currentIds = selectedServices.map(service => String(service.id));
  const currentIdsRef = useRef(currentIds);
  currentIdsRef.current = currentIds;
  const selectionDiffers = selectionIds.length === 0 || selectionIds.length !== currentIds.length ||
    new Set(currentIds).size !== currentIds.length || selectionIds.some(id => !currentIds.includes(id));
  if (selectionDiffers && !selectionInvalidated) setSelectionInvalidated(true);
  const selectionChanged = selectionDiffers || selectionInvalidated;
  const selectionReadBlocked = selectionChanged || selectionRefreshing || selectionRefreshFailed;
  const selectionReadBlockedRef = useRef(selectionReadBlocked);
  selectionReadBlockedRef.current = selectionReadBlocked;
  const blockedPrice = monetary && selectionIds.some(id => blockedPriceIds.includes(id));
  const blockedMixedBatch = selectionIds.some(id => blockedMixedBatchIds.includes(id));
  const expectedRevisions = priceRevisionMap(baseline);
  const needsPriceRefresh = priceConflict || (monetary && (!expectedRevisions ||
    (!priceReviewed && selectionIds.some(id => conflictPriceIds.includes(id)))));
  const submitBlocked = loading || refreshing || priceOutcomeUnknown || selectionReadBlocked || blockedPrice || blockedMixedBatch || needsPriceRefresh || invalidPricePrecision;
  // Selecting a field alone is clean; typed values/comment or unresolved
  // requests are not. A verified result retires the editable draft.
  useBeforeUnload(loading || refreshing || priceOutcomeUnknown ||
    (!result && (Object.keys(updates).length > 0 || comment !== '')));

  const markBatchUnknown = () => {
    setPriceOutcomeUnknown(true);
    onUnknownPriceOutcome?.(selectionIds);
    // A mixed write may have changed metadata without advancing any price
    // revision. Keep its target fence in the owning catalog after this modal
    // closes. Pure monetary outcomes retain the existing price-only fence.
    if (monetary && Object.keys(updates).some(key => key !== 'price' && key !== 'currency')) {
      onUnknownMixedBatchOutcome?.(selectionIds);
    }
  };

  const refreshPriceSnapshots = async () => {
    if (requestRef.current || blockedPrice || blockedMixedBatch || priceOutcomeUnknown || selectionReadBlocked) return;
    requestRef.current = true;
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      const rows = await Promise.all(baseline.map(async service => {
        const id = servicePriceId(service.id);
        if (!id) throw Error('Invalid service identity');
        const { data } = await api.get('/services/' + id) as { data: ServiceItem };
        if (servicePriceId(data?.id) !== id) throw Error('Unexpected service identity');
        return data;
      }));
      if (selectionReadBlockedRef.current || selectionIds.length !== currentIdsRef.current.length || selectionIds.some(id => !currentIdsRef.current.includes(id))) {
        setRefreshFailed(true);
        return;
      }
      if (!priceRevisionMap(rows)) throw Error('Missing price revision');
      setBaseline(rows.map(service => ({ ...service })));
      setPriceConflict(false);
      setPriceReviewed(true);
    } catch {
      setRefreshFailed(true);
    } finally {
      requestRef.current = false;
      setRefreshing(false);
    }
  };

  const availableFields: ServiceBatchField[] = [
    { key: 'price', label: t('admin2.sbe_field_price'), type: 'number', icon: DollarSign },
    { key: 'currency', label: t('admin2.sbe_field_currency'), type: 'select', options: ['UZS', 'USD'], icon: Tag },
    { key: 'duration_minutes', label: t('admin2.sbe_field_duration'), type: 'number', icon: Clock },
    { key: 'category_id', label: t('admin2.sbe_field_category'), type: 'select', options: categories, icon: Tag },
    { key: 'active', label: t('admin2.sbe_field_active'), type: 'boolean', icon: Power },
    { key: 'requires_doctor', label: t('admin2.sbe_field_requires_doctor'), type: 'boolean', icon: CheckSquare },
    { key: 'is_consultation', label: t('admin2.sbe_field_consultation'), type: 'boolean', icon: CheckSquare },
    { key: 'allow_doctor_price_override', label: t('admin2.sbe_field_price_override'), type: 'boolean', icon: CheckSquare }
  ];

  const [selectedFields, setSelectedFields] = useState<Set<string>>(new Set());

  const toggleField = (fieldKey: string) => {
    if (requestRef.current) return;
    const newSelected = new Set(selectedFields);
    if (newSelected.has(fieldKey)) {
      newSelected.delete(fieldKey);
      const newUpdates = { ...updates };
      delete newUpdates[String(fieldKey)];
      setUpdates(newUpdates);
    } else {
      newSelected.add(fieldKey);
    }
    setSelectedFields(newSelected);
  };

  const handleFieldChange = (fieldKey: string, value: unknown) => {
    if (requestRef.current) return;
    if ((fieldKey === 'price' || fieldKey === 'currency') && value === '') {
      setUpdates(prev => {
        const next = { ...prev };
        delete next[fieldKey];
        return next;
      });
      return;
    }
    setUpdates(prev => ({ ...prev, [String(fieldKey)]: value }));
  };

  const handleSubmit = async () => {
    if (requestRef.current || submitBlocked || (monetary && !expectedRevisions)) return;
    if (Object.keys(updates).length === 0) {
      notify.warning(t('admin2.select_field_warning'));
      return;
    }

    const submittedUpdates = Object.hasOwn(updates, 'price')
      ? { ...updates, price: draftPrice }
      : updates;
    requestRef.current = true;
    try {
      setLoading(true);
      const response = await api.post('/services/admin/batch-update', {
        service_ids: baseline.map(service => service.id),
        updates: submittedUpdates,
        comment: comment || undefined,
        ...(monetary ? { expected_price_revisions: expectedRevisions } : {})
      });
      const data = response.data as BatchUpdateResult;
      if (monetary) {
        // The batch reply retains its legacy counts/IDs; verify acknowledged
        // mutations against fresh versioned rows before displaying success.
        const succeeded = Array.isArray(data?.updated_services) ? data.updated_services.map(servicePriceId) : [];
        const failed = Array.isArray(data?.failed_services) ? data.failed_services.map(item => servicePriceId(item.service_id)) : [];
        const returned = [...succeeded, ...failed];
        if (succeeded.length !== data?.updated_count || failed.length !== data?.failed_count ||
            returned.length !== selectionIds.length || new Set(returned).size !== selectionIds.length ||
            selectionIds.some(id => !returned.includes(id))) {
          markBatchUnknown();
          return;
        }
        try {
          const verifications = await Promise.all(baseline.filter(service => succeeded.includes(servicePriceId(service.id))).map(async service => {
            const fresh = await api.get('/services/' + servicePriceId(service.id)) as { data: ServiceItem };
            return verifiesPriceMutation(service, submittedUpdates, fresh.data);
          }));
          if (!verifications.every(Boolean)) {
            markBatchUnknown();
            return;
          }
        } catch {
          markBatchUnknown();
          return;
        }
      }
      setResult(data);

      if (data.failed_count === 0 && mountedRef.current && !completionDeliveredRef.current) {
        completionTimerRef.current = setTimeout(completeOnce, 2000);
      }
    } catch (error) {
      logger.error('Ошибка batch обновления:', error);
      if (monetary && isPriceRevisionConflict(error)) {
        setPriceConflict(true);
        setPriceReviewed(false);
      } else if (monetary && (isUnknownTransportOutcome(error) ||
        (isAxiosError(error) && error.response?.status === 500))) {
        // An HTTP 500 can occur after a committed batch. Unchanged money
        // may leave the price revisions intact while metadata was written.
        // Neither a matching price token nor a later GET proves it is safe
        // to replay the same batch. Keep the ordinary unknown-outcome fence.
        markBatchUnknown();
      } else {
        notify.error(t('admin2.batch_update_error'));
      }
    } finally {
      requestRef.current = false;
      setLoading(false);
    }
  };
  if (result) {
    return (
      <Card variant="default" className="admin-p-24">
        <div className="admin-text-center">
          {result.failed_count === 0 ? (
            <>
              <div className="admin-w-64-h-64-radius-50pct-bgc-rgba-16-185-129-0-1-d-flex-ai-center-jc-center-m-0-auto-16px">
                <CheckSquare size={32} className="admin-success" />
              </div>
              <h3 className="admin-fs-18-fw-600-primary-m-0-0-8px-0-2">
                {t('admin2.sbe_success_title')}
              </h3>
              <p className="admin-fs-14-secondary-m-0-0-20px-0-1">
                {t('admin2.sbe_updated_count', { count: result.updated_count })}
              </p>
            </>
          ) : (
            <>
              <div className="admin-w-64-h-64-radius-50pct-bgc-rgba-245-158-11-0-1-d-flex-ai-center-jc-center-m-0-auto-16px">
                <AlertCircle size={32} className="admin-warning" />
              </div>
              <h3 className="admin-fs-18-fw-600-primary-m-0-0-8px-0-1">
                {t('admin2.sbe_partial_title')}
              </h3>
              <p className="admin-fs-14-secondary-m-0-0-20px-0">
                {t('admin2.sbe_partial_summary', { success: result.updated_count, failed: result.failed_count })}
              </p>
              {result.failed_services.length > 0 && (
                <div className="admin-ta-left-p-12-bgc-bg-secondary-radius-8-mb-20">
                  <h4 className="admin-fs-13-fw-600-mb-8">
                    {t('admin2.sbe_errors_title')}
                  </h4>
                  {result.failed_services.map((fail, idx) => (
                    <div key={idx} className="admin-fs-12-error-mb-4">
                      {t('admin2.sbe_error_line', { id: fail.service_id, error: fail.error })}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          <Button onClick={completeOnce}>
            {t('admin2.sbe_close')}
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card variant="default" className="admin-p-0">
      <div className="admin-p-20px-24px-bd-b-1px-solid-var-mac-bo">
        <h3 className="admin-fs-18-fw-600-primary-m-0-0-8px-0">
          {t('admin2.sbe_title')}
        </h3>
        <p className="admin-fs-14-secondary-m-0">
          {t('admin2.sbe_selected_count', { count: baseline.length })}
        </p>
      </div>

      <div className="admin-p-24-maxh-500-ovy-auto">
        {priceOutcomeUnknown && <Alert type="warning" title={t('admin2.sc_save_outcome_unknown_title')} description={t('admin2.sc_price_revision_batch_unknown')} />}
        {!priceOutcomeUnknown && selectionChanged && <Alert type="warning" description={t('admin2.sc_price_revision_selection_changed')} />}
        {!priceOutcomeUnknown && !selectionChanged && selectionRefreshFailed && (
          <Alert type="warning" description={t('admin2.sbe_target_refresh_failed')}
            action={onRetrySelection && (
              <Button type="button" variant="outline" onClick={onRetrySelection}
                disabled={selectionRefreshing || loading || refreshing} aria-busy={selectionRefreshing}>
                {t('admin2.sbe_target_refresh_retry')}
              </Button>
            )} />
        )}
        {!priceOutcomeUnknown && !selectionChanged && blockedMixedBatch && <Alert type="warning" description={t('admin2.sc_mixed_batch_outcome_blocked')} />}
        {!priceOutcomeUnknown && !selectionChanged && !blockedMixedBatch && blockedPrice && <Alert type="warning" description={t('admin2.sc_price_revision_blocked_batch')} />}
        {!priceOutcomeUnknown && !selectionChanged && !blockedMixedBatch && !blockedPrice && needsPriceRefresh && (
          <Alert type="warning" title={t('admin2.sc_price_revision_title')}
            description={refreshFailed ? t('admin2.sc_price_revision_refresh_failed') : t('admin2.sc_price_revision_refresh_hint')}
            action={<Button type="button" disabled={refreshing || loading || selectionReadBlocked} aria-busy={refreshing} onClick={refreshPriceSnapshots}>{t('admin2.sc_price_revision_refresh_btn')}</Button>} />
        )}
        {!priceOutcomeUnknown && !blockedMixedBatch && priceReviewed && !needsPriceRefresh && monetary && (
          <Alert type="info" description={t('admin2.sc_price_revision_batch_review')} />
        )}
        <div className="admin-mb-20">
          <h4 className="admin-fs-14-fw-600-primary-mb-16">{t('admin2.sbe_target_preview')}</h4>
          {/* The review and the next write share the exact captured baseline, not live catalog props. */}
          <ul aria-label={t('admin2.sbe_target_preview')} className="admin-flex-col-12">
            {baseline.map(service => (
              <li key={String(service.id)}>
                <span>{typeof service.name === 'string' && service.name.trim() ? service.name : String(service.id)}</span>
                {' · '}
                {priceReviewed && monetary && <><span>{String(service.price ?? '—')}</span>{' '}</>}
                <span>{typeof service.currency === 'string' && service.currency.trim() ? service.currency : t('admin2.sbe_target_currency_unknown')}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="admin-mb-20">
          <label className="admin-d-block-fs-14-fw-600-primary-mb-12">
            {t('admin2.sbe_select_fields')}
          </label>
          <div className="admin-d-grid-gtc-repeat-auto-fill-min-gap-8">
            {availableFields.map(field => {
              const FieldIcon = field.icon;
              return (
                <button
                  key={field.key}
                  disabled={loading || refreshing}
                  onClick={() => toggleField(field.key)}
                  className="admin-p-10px-12px-radius-8-cur-pointer-d-flex-ai-center-gap-8-fs-13-primary-tr-all-0-2s-ease-bd-dyn-bgc-dyn" style={{ '--admin-bd0': selectedFields.has(field.key)
                      ? '2px solid var(--mac-accent)'
                      : '1px solid var(--mac-border)', '--admin-bgc1': selectedFields.has(field.key)
                      ? 'rgba(59, 130, 246, 0.05)'
                      : 'var(--mac-bg-primary)' } as CSSProperties}
                >
                  <FieldIcon size={16} className="admin-col-dyn" style={{ '--admin-col0': selectedFields.has(field.key) ? 'var(--mac-accent)' : 'var(--mac-text-secondary)' } as CSSProperties} />
                  {String(field.label)}
                </button>
              );
            })}
          </div>
        </div>

        {selectedFields.size > 0 && (
          <div className="admin-p-16-bgc-bg-secondary-radius-8-mb-20">
            <h4 className="admin-fs-14-fw-600-primary-mb-16">
              {t('admin2.sbe_new_values')}
            </h4>
            <div className="admin-flex-col-12">
              {Array.from(selectedFields).map(fieldKey => {
                const field = availableFields.find(f => f.key === fieldKey);
                if (!field) return null;

                if (field.type === 'number') {
                  return (
                    <div key={String(fieldKey)}>
                      <label className="admin-d-block-fs-13-fw-500-primary-mb-6-2">
                        {String(field.label)}
                      </label>
                      <Input
                        type={fieldKey === 'price' ? 'text' : 'number'}
                        inputMode={fieldKey === 'price' ? 'decimal' : undefined}
                        error={fieldKey === 'price' && invalidPricePrecision}
                        aria-describedby={fieldKey === 'price' && invalidPricePrecision ? pricePrecisionErrorId : undefined}
                        disabled={loading || refreshing}
                        value={typeof updates[String(fieldKey)] === 'number' || typeof updates[String(fieldKey)] === 'string' ? updates[String(fieldKey)] as string | number : ''}
                        onChange={(e) => handleFieldChange(fieldKey, fieldKey === 'price' ? e.target.value : parseFloat(e.target.value) || 0)}
                        placeholder={t('admin2.sbe_input_placeholder', { label: field.label.toLowerCase() })}
                      />
                      {fieldKey === 'price' && invalidPricePrecision && (
                        <div id={pricePrecisionErrorId}>
                          <Alert type="error" description={t('admin2.sc_price_exact_format_error')} />
                        </div>
                      )}
                    </div>
                  );
                }

                if (field.type === 'select') {
                  const rawOptions = field.options || [];
                  const options = fieldKey === 'category_id'
                    ? (rawOptions as ServiceCategoryDto[]).map(cat => ({ value: String(cat.id), label: cat.name_ru }))
                    : (rawOptions as string[]).map(opt => ({ value: opt, label: opt }));

                  const currentValue = updates[String(fieldKey)];
                  const selectValue = (typeof currentValue === 'string' || typeof currentValue === 'number') ? currentValue : '';

                  return (
                    <div key={String(fieldKey)}>
                      <label className="admin-d-block-fs-13-fw-500-primary-mb-6-1">
                        {String(field.label)}
                      </label>
                      <Select
                        key={loading || refreshing ? 'pending' : 'ready'}
                        disabled={loading || refreshing}
                        value={selectValue}
                        onChange={(value) => handleFieldChange(fieldKey, value)}
                        options={[
                          { value: '', label: t('admin2.sbe_select_placeholder', { label: field.label.toLowerCase() }) },
                          ...options
                        ]}
                        size="large"
                      />
                    </div>
                  );
                }

                if (field.type === 'boolean') {
                  return (
                    <Checkbox
                      key={String(fieldKey)}
                      id={String(fieldKey)}
                      disabled={loading || refreshing}
                      checked={Boolean(updates[String(fieldKey)])}
                      onChange={(checked) => handleFieldChange(fieldKey, checked)}
                      label={String(field.label)}
                    />
                  );
                }

                return null;
              })}
            </div>
          </div>
        )}

        <div>
          <label className="admin-d-block-fs-13-fw-500-primary-mb-6">
            {t('admin2.sbe_comment_label')}
          </label>
          <Input
            type="text"
            value={comment}
            disabled={loading || refreshing}
            onChange={(e) => { if (!requestRef.current) setComment(e.target.value); }}
            placeholder={t('admin2.sbe_comment_placeholder')}
          />
        </div>
      </div>

      <div className="admin-p-16px-24px-bd-t-1px-solid-var-mac-bo-d-flex-jc-end-gap-12">
        <Button variant="outline" onClick={onCancel} disabled={loading || refreshing}>
          <X size={16} className="admin-mr-8" />
          {t('admin2.sbe_cancel')}
        </Button>
        <Button
          onClick={handleSubmit}
          disabled={submitBlocked || selectedFields.size === 0}
        >
          <Save size={16} className="admin-mr-8" />
          {loading ? t('admin2.sbe_saving') : t('admin2.sbe_update_count', { count: baseline.length })}
        </Button>
      </div>
    </Card>
  );
};


export default ServiceBatchEdit;

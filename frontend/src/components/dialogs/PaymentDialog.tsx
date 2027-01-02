import { useState, useEffect, useRef, useCallback } from 'react';
import { Check, Printer } from 'lucide-react';
import ModernDialog from './ModernDialog';
import React from 'react';
import { toast } from 'react-toastify';
import { usePaymentMethods } from '../../hooks/usePaymentMethods';
import './PaymentDialog.css';

import logger from '../../utils/logger';
import { Input } from '../ui/macos';
import { useTranslation } from '../../i18n/useTranslation';
import type { Appointment } from '../../types/domain/clinic';
import { getRegistrarPaymentSummary } from '../../api/registrarPayments';
import { getAuthSessionGeneration } from '../../api/client';
import { formatPreviewList, getPaymentTicketSource, getRegistrarPaymentRefs } from '../../pages/registrar/registrarHelpers';
import type { RegistrarPaymentInput, RegistrarPaymentSummary } from '../../api/registrarPayments';

interface PaymentDialogProps {
  isOpen: boolean;
  onClose: () => void;
  appointment: Appointment | null;
  onPaymentSuccess: (paymentData: RegistrarPaymentInput) => Promise<RegistrarPaymentSummary>;
  onPrintTicket?: (appointment?: unknown) => void;
}

interface RecoveryIdentity {
  patient: number | null;
  refs: string[];
  legacy: string | null;
  anonymous: number | null;
}

interface RecoveryEntry {
  identity: RecoveryIdentity;
  phase: 'pending' | 'unconfirmed' | 'review';
  attempt: RegistrarPaymentInput;
}

interface PaymentRecoveryScope {
  generation: number;
  entries: Map<string, RecoveryEntry>;
  anonymousRows: WeakMap<Appointment, number>;
  nextAnonymous: number;
}

function newRecoveryScope(generation: number): PaymentRecoveryScope {
  return { generation, entries: new Map(), anonymousRows: new WeakMap(), nextAnonymous: 0 };
}

function positiveIdentity(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function legacyIdentity(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}

function exactRecoveryKey(identity: RecoveryIdentity): string | null {
  return identity.patient !== null && identity.refs.length > 0
    ? JSON.stringify([identity.patient, identity.refs]) : null;
}

function overlapsRecovery(left: RecoveryIdentity, right: RecoveryIdentity): boolean {
  if (left.patient !== null && right.patient !== null && left.patient !== right.patient) return false;
  if (left.refs.length && right.refs.length) return left.refs.some(ref => right.refs.includes(ref));
  if (left.legacy !== null && right.legacy !== null) return left.legacy === right.legacy;
  // Unidentified rows can only match the same in-memory row object. Never
  // equate two unrelated missing identifiers or infer an amount from labels.
  return left.anonymous !== null && left.anonymous === right.anonymous;
}

const PaymentDialog = (props: PaymentDialogProps) => {
  const { paymentMethods } = usePaymentMethods({ enableBackendFetch: true });
  const { appointment, isOpen } = props;
  const generation = getAuthSessionGeneration();
  const recovery = useRef<PaymentRecoveryScope>(newRecoveryScope(generation));
  if (recovery.current.generation !== generation) recovery.current = newRecoveryScope(generation);
  const scope = recovery.current;
  const refs = appointment ? getRegistrarPaymentRefs(appointment as Record<string, unknown>) : [];
  const strictRefs = refs.length > 0 && refs.every(ref => positiveIdentity(ref.record_id) !== null);
  const patient = positiveIdentity(appointment?.patient_id);
  const legacy = legacyIdentity(appointment?.id);
  let anonymous: number | null = null;
  if (appointment && !strictRefs && legacy === null) {
    anonymous = scope.anonymousRows.get(appointment) ?? ++scope.nextAnonymous;
    scope.anonymousRows.set(appointment, anonymous);
  }
  const identity: RecoveryIdentity = {
    patient,
    refs: strictRefs ? refs.map(ref => `${ref.record_kind}:${ref.record_id}`) : [],
    legacy,
    anonymous,
  };
  const exactKey = exactRecoveryKey(identity);
  const sessionKey = JSON.stringify([generation, patient, identity.refs.length ? identity.refs : [legacy, anonymous]]);
  const entryKey = exactKey ?? sessionKey;
  const currentScope = () => getAuthSessionGeneration() === generation && recovery.current === scope;

  const pendingConflict = useCallback(() => currentScope() &&
    [...scope.entries.values()].some(entry => entry.phase === 'pending' && overlapsRecovery(entry.identity, identity)),
  [generation, scope, sessionKey]);
  const beginAttempt = useCallback((attempt: RegistrarPaymentInput) => {
    if (!currentScope() || pendingConflict()) return false;
    scope.entries.set(entryKey, { identity, phase: 'pending', attempt });
    return true;
  }, [generation, scope, entryKey, pendingConflict]);
  const settleAttempt = useCallback((attempt: RegistrarPaymentInput, confirmed: boolean) => {
    if (!currentScope()) return;
    const entry = scope.entries.get(entryKey);
    if (!entry || entry.attempt !== attempt || entry.phase !== 'pending') return;
    if (confirmed) scope.entries.delete(entryKey);
    else entry.phase = 'unconfirmed';
  }, [generation, scope, entryKey]);
  const markReviewed = useCallback((attempt: RegistrarPaymentInput) => {
    if (!currentScope()) return;
    const entry = scope.entries.get(entryKey);
    if (entry && entry.attempt === attempt && entry.phase === 'unconfirmed') entry.phase = 'review';
  }, [generation, scope, entryKey]);
  if (!isOpen || !appointment) return null;

  const matching = [...scope.entries.values()].filter(entry => overlapsRecovery(entry.identity, identity));
  const exact = exactKey === null ? undefined : scope.entries.get(exactKey);
  const resumedAttempt = exact?.phase === 'unconfirmed' && matching.length === 1 ? exact.attempt : null;
  const requiresReview = resumedAttempt === null && matching.length > 0;
  return <PaymentSession key={sessionKey} {...props} appointment={appointment} paymentMethods={paymentMethods}
    authGeneration={generation} resumedAttempt={resumedAttempt} requiresReview={requiresReview}
    pendingConflict={pendingConflict} beginAttempt={beginAttempt} settleAttempt={settleAttempt}
    markReviewed={markReviewed} />;
};

interface PaymentSessionProps extends PaymentDialogProps {
  appointment: Appointment;
  paymentMethods: ReturnType<typeof usePaymentMethods>['paymentMethods'];
  authGeneration: number;
  resumedAttempt: RegistrarPaymentInput | null;
  requiresReview: boolean;
  pendingConflict: () => boolean;
  beginAttempt: (attempt: RegistrarPaymentInput) => boolean;
  settleAttempt: (attempt: RegistrarPaymentInput, confirmed: boolean) => void;
  markReviewed: (attempt: RegistrarPaymentInput) => void;
}

const PaymentSession = ({
  paymentMethods,
  onClose,
  appointment,
  onPaymentSuccess,
  onPrintTicket,
  authGeneration,
  resumedAttempt,
  requiresReview,
  pendingConflict,
  beginAttempt,
  settleAttempt,
  markReviewed,
}: PaymentSessionProps) => {
  const { t: rawT } = useTranslation(); const t = rawT;
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [isProcessing, setIsProcessing] = useState(false);
  const [isPaid, setIsPaid] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [summary, setSummary] = useState<RegistrarPaymentSummary | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const processingRef = useRef(false);
  const unconfirmed = useRef<RegistrarPaymentInput | null>(resumedAttempt);
  const [manualReviewOnly] = useState(requiresReview);
  const [reviewRequired, setReviewRequired] = useState(requiresReview);
  const explicitReview = useRef(false);
  const [balanceChanged, setBalanceChanged] = useState(false);
  const sessionRef = useRef(0);

  // Replacing a worklist row with the same selection must not unlock an in-flight payment.
  // A different selection remounts this session. Only explicit retries reload its summary.
  const [selectedRecord] = useState(appointment);
  useEffect(() => {
    const session = ++sessionRef.current;
    const isCurrent = () => session === sessionRef.current && authGeneration === getAuthSessionGeneration();
    setSummary(null);
    setPaymentAmount('');
    setIsLoading(true);
    setPaymentMethod('cash');
    setIsPaid(false);
    setErrors({});
    setIsProcessing(false);
    processingRef.current = false;
    if (!isCurrent()) return;
    const wasPending = pendingConflict();
    getRegistrarPaymentSummary(selectedRecord as Record<string, unknown>)
      .then((data) => {
        if (!isCurrent()) return;
        if (!data.snapshot?.trim()) throw new Error('Missing payment snapshot');
        const attempt = unconfirmed.current;
        const changed = attempt !== null && attempt.payment_snapshot !== data.snapshot;
        setSummary(data);
        setBalanceChanged(changed);
        if (manualReviewOnly && !attempt) {
          // Missing identity cannot restore any old amount. Require an
          // explicit balance read, then still let the operator enter a new
          // amount manually. No default to full debt in this opening.
          setPaymentAmount('');
          const mustReview = !explicitReview.current || wasPending || pendingConflict();
          setReviewRequired(mustReview);
          if (mustReview) setErrors({ request: 'misc.pd_payment_unconfirmed' });
          return;
        }
        // A new balance does not tell us whose payment changed it. Require a
        // fresh opening for a top-up instead of pre-filling a second charge.
        setPaymentAmount(changed ? '' : String(attempt?.amount ?? data.remaining_amount));
        if (attempt && !changed) setPaymentMethod(attempt.method);
        if (changed && attempt) markReviewed(attempt);
      })
      .catch(() => {
        if (isCurrent()) setErrors({ request: 'admin2.bill_load_error' });
      })
      .finally(() => {
        if (isCurrent()) setIsLoading(false);
      });
    return () => { sessionRef.current += 1; };
  }, [selectedRecord, reload, authGeneration, manualReviewOnly, pendingConflict, markReviewed]);

  const validateForm = () => {
    const newErrors: Record<string, string> = {};

    if (!/^\d+(\.\d{1,2})?$/.test(paymentAmount) || !Number.isFinite(Number(paymentAmount)) || Number(paymentAmount) <= 0 || (summary && Number(paymentAmount) > Number(summary.remaining_amount))) {
      newErrors.amount = t('misc.pd_ukazhite_korrektnuyu_summu');
    }

    if (!paymentMethod) {
      newErrors.method = t('misc.pd_vyberite_sposob_oplaty');
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handlePayment = async () => {
    if (authGeneration !== getAuthSessionGeneration()) {
      setSummary(null);
      setPaymentAmount('');
      setErrors({ request: 'misc.pd_payment_unconfirmed' });
      return;
    }
    if (processingRef.current || pendingConflict() || balanceChanged || reviewRequired || !summary?.can_pay || !onPaymentSuccess) return;
    if (!validateForm()) return;

    const attempt = {
      amount: Number(paymentAmount), method: paymentMethod,
      payment_snapshot: summary.snapshot,
    };
    const pending = unconfirmed.current;
    if (pending && (pending.amount !== attempt.amount || pending.method !== attempt.method ||
      pending.payment_snapshot !== attempt.payment_snapshot)) {
      setErrors({ request: 'misc.pd_payment_unconfirmed' });
      return;
    }
    if (!beginAttempt(attempt)) return;
    processingRef.current = true;
    setIsProcessing(true);
    const session = sessionRef.current;
    const isCurrent = () => session === sessionRef.current && authGeneration === getAuthSessionGeneration();
    try {
      const result = await onPaymentSuccess(attempt);
      if (!result?.snapshot) throw new Error('Payment receipt is missing');
      settleAttempt(attempt, true);
      if (!isCurrent()) return;
      unconfirmed.current = null;
      setSummary(result);
      setIsPaid(true);
      toast.success(t('admin2.bill_pay_recorded'));
    } catch {
      settleAttempt(attempt, false);
      if (!isCurrent()) return;
      logger.error('Registrar payment was not confirmed');
      unconfirmed.current = attempt;
      setSummary(null);
      setPaymentAmount('');
      setErrors({ request: 'misc.pd_payment_unconfirmed' });
      toast.error(t('misc.pd_payment_unconfirmed'));
    } finally {
      if (isCurrent()) {
        processingRef.current = false;
        setIsProcessing(false);
      }
    }
  };

  const ticket = isPaid && onPrintTicket
    ? getPaymentTicketSource(appointment as Record<string, unknown>)
    : null;
  const handlePrintAndClose = () => {
    if (!ticket || !onPrintTicket) return;
    onPrintTicket(ticket);
    onClose();
  };

  const exactRetry = unconfirmed.current !== null && summary?.snapshot === unconfirmed.current.payment_snapshot;
  const records = appointment.grouped_records ?? [];
  const visits = summary?.visits.filter(visit => Number(visit.remaining_amount) > 0) ?? [];
  const services = formatPreviewList(appointment.services);

  const actions = isPaid
    ? [
        ...(ticket ? [{
          label: t('misc.pd_pechat_talona'),
          variant: 'primary',
          icon: <Printer size={16} />,
          onClick: handlePrintAndClose,
        }] : []),
        {
          label: t('misc.pd_zakryt'),
          variant: 'secondary',
          onClick: onClose,
        },
      ]
    : [
        {
          label: t('misc.pd_otmena_2'),
          variant: 'secondary',
          onClick: onClose,
          disabled: isProcessing,
          // Move focus off the table before its key handler can swallow the first Escape.
          props: { autoFocus: true },
        },
        {
          label: isProcessing ? t('misc.pd_obrabotka') : t('misc.pd_oplatit'),
          variant: 'success',
          icon: isProcessing ? null : <Check size={16} />,
          onClick: handlePayment,
          disabled: isProcessing || isLoading || balanceChanged || reviewRequired || (manualReviewOnly && !paymentAmount) || !summary?.can_pay || !onPaymentSuccess,
        },
      ];

  // UX Audit Registrar #5: emoji в заголовке (✅/💳) заменены на text-only.
  // Иконки есть в actions (Printer/Check) и в success state (CheckCircle2).
  const dialogTitle = isPaid ? t('admin2.bill_pay_recorded') : t('misc.pd_oplata_uslug');
  const currency = appointment.currency && appointment.currency !== 'UZS'
    ? appointment.currency
    : t('admin2.bill_currency');
  const money = (value: string | number) => new Intl.NumberFormat('ru-RU').format(Number(value));

  return (
    <ModernDialog
      isOpen
      onClose={onClose}
      title={dialogTitle}
      actions={actions}
      dialogClassName="payment-dialog--styled"
      closeOnBackdrop={!isProcessing}
      closeOnEscape={!isProcessing}
      showCloseButton={!isProcessing}
    >
      {isLoading && <p role="status">{t('common.loading')}</p>}
      {balanceChanged && <p role="alert">{t('misc.pd_balance_changed')}</p>}
      {errors.request && <div role="alert">
        <p>{t(errors.request)}</p>
        <button type="button" onClick={() => {
          explicitReview.current = true;
          setReload((value) => value + 1);
        }}>{t('common.refresh')}</button>
      </div>}
      {summary && <dl className="payment-patient-card" aria-live="polite">
        <dt>{t('admin2.bill_stat_total_amount')}</dt><dd>{money(summary.total_amount)} {currency}</dd>
        <dt>{t('admin2.bill_stat_paid')}</dt><dd>{money(summary.paid_amount)} {currency}</dd>
        <dt>{t('admin2.bill_balance_due')}</dt><dd>{money(summary.remaining_amount)} {currency}</dd>
      </dl>}
      {isPaid ? (
        <div className="payment-success">
          <div className="payment-success-icon">
            <Check size={28} />
          </div>
          <h4 className="payment-success-title">
            {t(summary?.payment_status === 'paid' ? 'admin2.bill_status_paid' : 'admin2.bill_status_partially_paid')}
          </h4>
          <p className="payment-success-details">
            Сумма:{' '}
            <strong>{money(paymentAmount)} {currency}</strong>
            <br />
            Способ: <strong>{paymentMethods.find((method) => method.value === paymentMethod)?.label || paymentMethod}</strong>
          </p>
        </div>
      ) : (
        <div>
          {/* Информация о пациенте */}
          <div className="payment-patient-card">
            <h4 className="payment-patient-title">
              Пациент
            </h4>
            <p className="payment-patient-name">
              {String(appointment.patient_fio ?? '')}
            </p>
            {records.length > 0 ? (
              <ul className="payment-patient-services">
                {visits.map(visit => {
                  const names = records.flatMap(record => {
                    const row = record as { visit_id?: number | string; services?: unknown[] };
                    return Number(row?.visit_id) === visit.visit_id && Array.isArray(row.services)
                      ? row.services : [];
                  });
                  const label = formatPreviewList(names);
                  return (
                    <li key={visit.visit_id}>
                      {t('emr_workspace.visit_number', { id: visit.visit_id })}
                      {typeof label === 'string' && label && ` · ${label}`}
                      {' · '}{t('admin2.bill_balance_due')} {money(visit.remaining_amount)} {currency}
                    </li>
                  );
                })}
              </ul>
            ) : typeof services === 'string' && services && (
              <p className="payment-patient-services">
                {t('nav.services')}: {services}
              </p>
            )}
          </div>

          {/* Форма оплаты */}
          <div className="payment-form">
            {/* Сумма */}
            <div>
              <label htmlFor="payment-amount" className="payment-field-label">
                {t('admin2.bill_pay_amount_label')} *
              </label>
              <Input
                id="payment-amount"
                type="number"
                aria-label={t('admin2.bill_pay_amount_label')}
                aria-invalid={!!errors.amount}
                aria-describedby={errors.amount ? 'payment-amount-error' : undefined}
                value={paymentAmount}
                disabled={isProcessing || isLoading || balanceChanged || reviewRequired || exactRetry || !summary?.can_pay}
                min="0.01"
                step="0.01"
                max={summary ? String(summary.remaining_amount) : undefined}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
                  setPaymentAmount(e.target.value);
                  if (errors.amount) {
                    setErrors((prev) => ({ ...prev, amount: '' }));
                  }
                }}
                placeholder={t('misc.pd_vvedite_summu')}
                className={`payment-amount-input ${errors.amount ? 'payment-amount-input--error' : ''}`}
              />
              {errors.amount && (
                <p id="payment-amount-error" className="payment-field-error">
                  {errors.amount}
                </p>
              )}
            </div>

            {/* Способ оплаты */}
            <div>
              <label className="payment-field-label">
                Способ оплаты *
              </label>
              <div className="payment-methods-grid">
                {paymentMethods.map((method) => {
                  // FIX (paymentMethods-jsx): config теперь хранит компонент
                  // Icon, а не React-элемент. Рендерим как компонент.
                  const MethodIcon = method.Icon || method.Icon;
                  return (
                  <button
                    key={method.value}
                    type="button"
                    disabled={isProcessing || isLoading || balanceChanged || reviewRequired || exactRetry || !summary?.can_pay}
                    onClick={() => {
                      setPaymentMethod(method.value);
                      if (errors.method) {
                        setErrors((prev) => ({ ...prev, method: '' }));
                      }
                    }}
                    className={`payment-method-btn ${paymentMethod === method.value ? 'payment-method-btn--selected' : ''}`}
                  >
                    {MethodIcon && <MethodIcon size={16} />}
                    {method.label}
                  </button>
                  );
                })}
              </div>
              {errors.method && (
                <p className="payment-field-error">
                  {errors.method}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </ModernDialog>
  );
};


export default PaymentDialog;

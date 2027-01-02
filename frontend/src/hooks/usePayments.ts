import { useCallback, useState } from 'react';
import { api } from '../api/client';
import { getErrorStatus } from '../utils/error-utils';
import { getErrorMessage } from '../utils/errorHandler';
import logger from '../utils/logger';
import type { AsyncState } from '../types/async-state';
import type { components } from '../types/api';
import { idleState, loadingState, successState, errorState, getError } from '../types/async-state';

const formatPaymentError = (err: unknown, fallbackMessage: string): string =>
  getErrorMessage(err, fallbackMessage);

interface PaginationInfo {
  total: number;
  page: number;
  size: number;
  pages: number;
}

interface PaymentListParams {
  date_from?: string;
  date_to?: string;
  search?: string;
  page?: number;
  size?: number;
  status?: string;
}

interface PaymentListResult {
  success: boolean;
  data: unknown[];
  pagination: PaginationInfo;
  error?: string;
}

// audit/phase-merge: renamed from `PaymentResult` to avoid shadowing the
// canonical domain type in `types/domain/billing.ts` (which has
// `transaction_id` + `redirect_url` fields and is the SSOT for payment
// results). This local interface is a hook-internal operation outcome
// wrapper with a different shape (`data` field) — keeping it under a
// distinct name satisfies the `no-domain-type-duplication` lint rule.
interface PaymentOperationResult {
  outcomeUnknown?: boolean;
  success: boolean;
  data?: unknown;
  error?: string;
}

type ExportParams = Pick<PaymentListParams, 'date_from' | 'date_to' | 'status' | 'search'>;

interface DateRangeParams {
  date_from?: string;
  date_to?: string;
}

type RefundParams = components['schemas']['RefundRequest'];

interface HourlyStatsParams {
  target_date?: string;
}

export interface UsePaymentsReturn {
  loading: boolean;
  error: string | null;
  getPendingPayments: (params?: PaymentListParams) => Promise<PaymentListResult>;
  getPayments: (params?: PaymentListParams) => Promise<PaymentListResult>;
  createPayment: (paymentData: Record<string, unknown>) => Promise<PaymentOperationResult>;
  markVisitAsPaid: (visitId: string | number) => Promise<PaymentOperationResult>;
  getPaymentById: (paymentId: string | number) => Promise<PaymentOperationResult>;
  cancelPayment: (paymentId: string | number, reason: string) => Promise<PaymentOperationResult>;
  confirmPayment: (paymentId: string | number) => Promise<PaymentOperationResult>;
  getStats: (params?: DateRangeParams) => Promise<PaymentOperationResult>;
  exportPayments: (params?: ExportParams) => Promise<{ success: boolean; error?: string }>;
  refundPayment: (paymentId: string | number, params: RefundParams) => Promise<PaymentOperationResult>;
  getReceipt: (paymentId: string | number, options?: { preview?: boolean }) => Promise<{ success: boolean; delivery?: 'preview' | 'download'; error?: string }>;
  getHourlyStats: (params?: HourlyStatsParams) => Promise<PaymentOperationResult>;
}

export const usePayments = (): UsePaymentsReturn => {
  const [requestState, setRequestState] = useState<AsyncState<unknown>>(idleState<unknown>());

  const loading = requestState.status === 'loading';
  const error = getError(requestState);

  const getPendingPayments = useCallback(
    async ({
      date_from,
      date_to,
      search,
      page = 1,
      size = 20,
    }: PaymentListParams = {}): Promise<PaymentListResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const params: Record<string, unknown> = {
          page,
          size,
          ...(date_from && { date_from }),
          ...(date_to && { date_to }),
          ...(search && { search }),
        };

        const response = await api.get('/cashier/pending-payments', { params });
        const data = response.data as Record<string, unknown>;

        setRequestState(successState<unknown>(null));

        return {
          success: true,
          data: (data.items as unknown[]) || [],
          pagination: {
            total: data.total as number,
            page: data.page as number,
            size: data.size as number,
            pages: data.pages as number,
          },
        };
      } catch (err) {
        logger.error('Error fetching pending payments:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось загрузить список ожидающих оплат. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));

        return {
          success: false,
          error: errorMessage,
          data: [],
          pagination: { total: 0, page: 1, size: 20, pages: 0 },
        };
      }
    },
    [],
  );

  const getPayments = useCallback(
    async ({
      date_from,
      date_to,
      page = 1,
      size = 20,
      search,
      status,
    }: PaymentListParams = {}): Promise<PaymentListResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const params: Record<string, unknown> = {
          page,
          size,
          ...(date_from && { date_from }),
          ...(date_to && { date_to }),
          ...(search && { search }),
          ...(status && { status }),
        };

        const response = await api.get('/cashier/payments', { params });
        const data = response.data as Record<string, unknown>;

        setRequestState(successState<unknown>(null));

        return {
          success: true,
          data: (data.items as unknown[]) || [],
          pagination: {
            total: data.total as number,
            page: data.page as number,
            size: data.size as number,
            pages: data.pages as number,
          },
        };
      } catch (err) {
        logger.error('Error fetching payment history:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось загрузить историю платежей. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));

        return {
          success: false,
          error: errorMessage,
          data: [],
          pagination: { total: 0, page: 1, size: 20, pages: 0 },
        };
      }
    },
    [],
  );

  const createPayment = useCallback(
    async (paymentData: Record<string, unknown>): Promise<PaymentOperationResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.post('/cashier/payments', paymentData);
        setRequestState(successState<unknown>(null));

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error creating payment:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось создать платёж. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));

        const status = getErrorStatus(err);
        return { success: false, error: errorMessage, outcomeUnknown: !status || status >= 500 || status === 408 };
      }
    },
    [],
  );

  const markVisitAsPaid = useCallback(
    async (visitId: string | number): Promise<PaymentOperationResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.post(`/cashier/visits/${visitId}/mark-paid`, {});
        setRequestState(successState<unknown>(null));

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error marking visit as paid:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось отметить визит как оплаченный. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));

        return { success: false, error: errorMessage };
      }
    },
    [],
  );

  const getPaymentById = useCallback(
    async (paymentId: string | number): Promise<PaymentOperationResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.get(`/cashier/payments/${paymentId}`);
        setRequestState(successState<unknown>(null));

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error fetching payment:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось загрузить платёж. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));

        return { success: false, error: errorMessage, data: null };
      }
    },
    [],
  );

  const cancelPayment = useCallback(
    async (paymentId: string | number, reason: string): Promise<PaymentOperationResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.post(`/cashier/payments/${paymentId}/cancel`, { reason });
        setRequestState(successState<unknown>(null));

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error canceling payment:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось отменить платёж. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));

        return { success: false, error: errorMessage };
      }
    },
    [],
  );

  const confirmPayment = useCallback(
    async (paymentId: string | number): Promise<PaymentOperationResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.post(`/cashier/payments/${paymentId}/confirm`, {});
        setRequestState(successState<unknown>(null));

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error confirming payment:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось подтвердить платёж. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));
        throw errorMessage;
      }
    },
    [],
  );

  const getStats = useCallback(
    async ({ date_from, date_to }: DateRangeParams = {}): Promise<PaymentOperationResult> => {
      try {
        const params: Record<string, unknown> = {
          ...(date_from && { date_from }),
          ...(date_to && { date_to }),
        };

        const response = await api.get('/cashier/stats', { params });

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error fetching stats:', err);
        return {
          success: false,
          error: formatPaymentError(
            err,
            'Не удалось загрузить статистику платежей. Проверьте соединение и попробуйте снова.',
          ),
          data: null,
        };
      }
    },
    [],
  );

  const exportPayments = useCallback(
    async ({ date_from, date_to, status, search }: ExportParams = {}): Promise<{ success: boolean; error?: string }> => {
      try {
        const params: Record<string, unknown> = {
          ...(date_from && { date_from }),
          ...(date_to && { date_to }),
          ...(status && { status }),
          ...(search && { search }),
        };

        const response = await api.get('/cashier/payments/export', {
          params,
          responseType: 'blob',
        });

        const blob = new Blob([response.data as BlobPart]);
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `payments_${date_from || 'all'}_${date_to || 'all'}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);

        return { success: true };
      } catch (err) {
        logger.error('Error exporting payments:', err);
        return {
          success: false,
          error: formatPaymentError(
            err,
            'Не удалось экспортировать платежи. Проверьте соединение и попробуйте снова.',
          ),
        };
      }
    },
    [],
  );

  const refundPayment = useCallback(
    async (paymentId: string | number, params: RefundParams): Promise<PaymentOperationResult> => {
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.post(`/cashier/payments/${paymentId}/refund`, params);
        setRequestState(successState<unknown>(null));

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error refunding payment:', err);
        const errorMessage = formatPaymentError(
          err,
          'Не удалось оформить возврат. Проверьте соединение и попробуйте снова.',
        );
        setRequestState(errorState<unknown>(String(errorMessage)));

        return { success: false, error: errorMessage };
      }
    },
    [],
  );

  const getReceipt = useCallback(
    async (paymentId: string | number, options?: { preview?: boolean }): Promise<{ success: boolean; delivery?: 'preview' | 'download'; error?: string }> => {
      let previewWindow: Window | null = null;
      let objectUrl: string | null = null;
      const closePreview = () => {
        try { if (previewWindow && !previewWindow.closed) previewWindow.close(); } catch { /* browser closed it */ }
      };
      // Open while handling the user's click, before awaiting the authenticated PDF.
      // No receipt content or payment fields are taken from the list row.
      if (options?.preview) {
        try {
          previewWindow = window.open('', '_blank', 'width=720,height=900');
          if (previewWindow) previewWindow.opener = null;
        } catch {
          closePreview();
          previewWindow = null;
        }
      }
      try {
        const response = await api.get(`/cashier/payments/${encodeURIComponent(String(paymentId))}/receipt`, {
          responseType: 'blob',
        });
        const received = response.data;
        if (!(received instanceof Blob) || (await received.slice(0, 5).text()) !== '%PDF-') {
          closePreview();
          return { success: false };
        }
        const blob = received.type === 'application/pdf'
          ? received
          : new Blob([received], { type: 'application/pdf' });
        objectUrl = window.URL.createObjectURL(blob);
        const url = objectUrl;
        if (previewWindow) {
          const target = previewWindow;
          if (target.closed) {
            window.URL.revokeObjectURL(url);
            return { success: false };
          }
          try {
            target.location.replace(url);
          } catch {
            closePreview();
            previewWindow = null;
          }
          if (previewWindow) {
            // The built-in PDF viewer owns the print controls; do not claim an
            // OS print dialog opened or revoke its URL before the viewer closes.
            const timer = window.setInterval(() => {
              if (target.closed) {
                window.clearInterval(timer);
                window.URL.revokeObjectURL(url);
              }
            }, 1000);
            return { success: true, delivery: 'preview' };
          }
        }
        const a = document.createElement('a');
        a.href = url;
        a.download = `receipt_${paymentId}.pdf`;
        document.body.appendChild(a);
        try { a.click(); } finally { a.remove(); }
        // Allow the browser to consume the download before revoking its URL.
        window.setTimeout(() => window.URL.revokeObjectURL(url), 60000);
        return { success: true, delivery: 'download' };
      } catch (err) {
        closePreview();
        if (objectUrl) window.URL.revokeObjectURL(objectUrl);
        logger.error('Error getting receipt:', err instanceof Error ? err.name : 'UnknownError');
        return {
          success: false,
          error: formatPaymentError(
            err,
            'Не удалось получить чек. Проверьте соединение и попробуйте снова.',
          ),
        };
      }
    },
    [],
  );

  const getHourlyStats = useCallback(
    async ({ target_date }: HourlyStatsParams = {}): Promise<PaymentOperationResult> => {
      try {
        const params: Record<string, unknown> = {
          ...(target_date && { target_date }),
        };

        const response = await api.get('/cashier/stats/hourly', { params });

        return { success: true, data: response.data };
      } catch (err) {
        logger.error('Error fetching hourly stats:', err);
        return {
          success: false,
          error: formatPaymentError(
            err,
            'Не удалось загрузить почасовую статистику. Проверьте соединение и попробуйте снова.',
          ),
          data: [],
        };
      }
    },
    [],
  );

  return {
    loading,
    error,
    getPendingPayments,
    getPayments,
    createPayment,
    markVisitAsPaid,
    getPaymentById,
    cancelPayment,
    confirmPayment,
    getStats,
    exportPayments,
    refundPayment,
    getReceipt,
    getHourlyStats,
  };
};

export default usePayments;

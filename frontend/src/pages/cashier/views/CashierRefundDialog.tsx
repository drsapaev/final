import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  Dialog, DialogTitle, DialogContent, DialogActions, Typography, Box, Button,
} from '../../../components/ui/macos';
import { formatUZS } from '../../../utils/formatCurrency';
import {
  loadRefundOptions, type CashierRefundOptions, type CashierTranslationFn, type RefundTarget,
} from '../cashierPaymentContracts';

export interface CashierRefundDialogProps {
  refundRequiresSelection: boolean;
  closeRefundDialog: () => void;
  refundPaymentId: string | number | null;
  refundLimit: number;
  refundPaymentAmount: number;
  refundAmount: string;
  setRefundAmount: (amount: string) => void;
  refundReason: string;
  setRefundReason: (reason: string) => void;
  handleRefund: (target?: RefundTarget) => void;
  processingAction: { type?: string; id?: string | number } | null;
  tI18n: CashierTranslationFn;
}

export function CashierRefundDialog({
  refundPaymentId, refundRequiresSelection, refundLimit, refundPaymentAmount, refundAmount,
  setRefundAmount, refundReason, setRefundReason, closeRefundDialog, handleRefund, processingAction, tI18n,
}: CashierRefundDialogProps) {
  const [options, setOptions] = useState<CashierRefundOptions>();
  const [choice, setChoice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!refundRequiresSelection || !refundPaymentId) return;
    let active = true;
    loadRefundOptions(refundPaymentId).then(
      data => { if (active) setOptions(data); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [refundRequiresSelection, refundPaymentId, attempt]);

  const busy = processingAction?.type === 'refund';
  const lineFor = (key: string) => options?.lines.find(line => String(line.visit_service_id) === key);
  const selected = lineFor(choice);
  const whole = choice === 'whole';
  const target: RefundTarget | undefined = whole ? { whole_remaining: true } :
    selected ? { visit_service_id: selected.visit_service_id } : undefined;
  const balance = (key: string) => key === 'whole' ? options?.remaining_amount : lineFor(key)?.refundable_amount;
  const limit = refundRequiresSelection ? Number(balance(choice) || 0) : refundLimit;
  const choose = (key: string) => {
    setChoice(key);
    setRefundAmount(balance(key) ?? '');
  };

  return (
      <Dialog open onClose={closeRefundDialog}>
        <DialogTitle>
          <Box display="flex" alignItems="center">
            {tI18n('cashier.refund_title')} · {tI18n('cashier.payment_id_label', { id: refundPaymentId })}
          </Box>
        </DialogTitle>
        <DialogContent>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Typography variant="body2" color="textSecondary">
              {tI18n('cashier.refund_dialog_subtitle', { amount: formatUZS(refundPaymentAmount) })}
            </Typography>
            {refundRequiresSelection && (
              failed ? (
                <div role="alert">
                  {tI18n('cashier.refund_lines_failed')}
                  <Button variant="outline" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>
                    {tI18n('cashier.refund_retry')}
                  </Button>
                </div>
              ) : (
                <label>
                  {tI18n('cashier.refund_target')}
                  <select
                    className="cashier-refund-input"
                    value={choice}
                    disabled={!options || busy}
                    onChange={event => choose(event.currentTarget.value)}
                  >
                    <option value="" disabled>{tI18n('cashier.refund_select')}</option>
                    {options?.lines.map(line => (
                      <option key={line.visit_service_id} value={line.visit_service_id}
                        disabled={!(Number(line.refundable_amount) > 0)}>
                        {line.name} · №{line.visit_service_id} · {formatUZS(line.refundable_amount)}
                      </option>
                    ))}
                    {options && (
                      <option value="whole">
                        {tI18n('cashier.refund_whole')} · {formatUZS(options.remaining_amount)}
                      </option>
                    )}
                  </select>
                  {options?.lines.length === 0 && (
                    <span role="status">{tI18n('cashier.refund_unallocated')}</span>
                  )}
                </label>
              )
            )}
            <Box>
              <Typography variant="body2" gutterBottom>{tI18n('cashier.refund_amount_label')}:</Typography>
              <input
                type="number"
                aria-label={tI18n('cashier.refund_amount_label')}
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
                className="cashier-refund-input"
                max={limit}
                disabled={busy || !limit || whole}
                step="0.01"
                min={0.01} />

            </Box>
            <Box>
              <Typography variant="body2" gutterBottom>{tI18n('cashier.refund_reason_label')}:</Typography>
              <textarea
                aria-label={tI18n('cashier.refund_reason_label')}
                value={refundReason}
                disabled={busy}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder={tI18n('cashier.refund_reason_placeholder')}
                rows={3}
                className="cashier-refund-textarea" />

            </Box>
          </Box>
        </DialogContent>
        <DialogActions>
          <Button variant="outline" onClick={closeRefundDialog}>
            {tI18n('cashier.cancel')}
          </Button>
          <Button variant="danger" onClick={() => handleRefund(target)}
            disabled={busy || !refundPaymentId || refundReason.trim().length < 3 ||
              !/^\d+(?:\.\d{1,2})?$/.test(refundAmount) ||
              !(Number(refundAmount) > 0 && Number(refundAmount) <= limit)}>
            {processingAction?.type === 'refund' ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
            {tI18n('cashier.refund_execute_btn')}
          </Button>
        </DialogActions>
      </Dialog>
  );
}

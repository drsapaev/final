import { useEffect, useMemo, useState } from 'react';
import { Button, Modal } from '../../../components/ui/macos';
import notify from '../../../services/notify';
import {
  fetchQueueEntryTransferTargets,
  transferQueueEntry,
  type QueueTransferTargets,
} from '../../../api/queue';

type TransferCandidate = {
  queue_entry_id: number;
  daily_queue_id: number | null;
  number: number | null;
  queue_name: string;
  doctor_name: string;
};

const hasTransferAction = (value: unknown): boolean => Array.isArray(value)
  && value.some((item) => String(item).trim().toLowerCase() === 'transfer_queue');

const transferCandidatesFor = (row: Record<string, unknown> | null): TransferCandidate[] => {
  if (!row) return [];
  const ticketNumbers = Array.isArray(row.queue_numbers)
    ? row.queue_numbers as Array<Record<string, unknown>>
    : [];
  const groupedRecords = Array.isArray(row.grouped_records)
    ? row.grouped_records as Array<Record<string, unknown>>
    : [];
  const records = [...ticketNumbers, ...groupedRecords];
  if (records.length === 0) records.push(row);
  const seen = new Set<number>();
  return records.flatMap((item) => {
    if (!hasTransferAction(item.available_actions)
      && !(item === row && hasTransferAction(row.available_actions))) return [];
    const entryId = Number(item.queue_entry_id ?? (item === row ? row.queue_entry_id : NaN));
    if (!Number.isInteger(entryId) || entryId <= 0 || seen.has(entryId)) return [];
    seen.add(entryId);
    const rawNumber = Number(item.number ?? item.queue_number ?? (item === row ? row.queue_number : NaN));
    return [{
      queue_entry_id: entryId,
      daily_queue_id: Number(item.daily_queue_id ?? (item === row ? row.daily_queue_id : NaN)) || null,
      number: Number.isFinite(rawNumber) && rawNumber > 0 ? rawNumber : null,
      queue_name: String(item.queue_name ?? item.queue_tag ?? (item === row ? row.queue_name ?? row.queue_tag : '') ?? ''),
      doctor_name: String(item.queue_doctor_name ?? item.doctor_name ?? (item === row ? row.queue_doctor_name : '') ?? ''),
    }];
  });
};

interface QueueTransferDialogProps {
  isOpen: boolean;
  row: Record<string, unknown> | null;
  onClose: () => void;
  onTransferred: (entryId: number, queueId: number, number: number) => void;
  tI18n: (key: string, options?: Record<string, unknown>) => string;
}

export default function QueueTransferDialog({
  isOpen,
  row,
  onClose,
  onTransferred,
  tI18n,
}: QueueTransferDialogProps) {
  const candidates = useMemo(() => transferCandidatesFor(row), [row]);
  const [entryId, setEntryId] = useState('');
  const [targets, setTargets] = useState<QueueTransferTargets | null>(null);
  const [reason, setReason] = useState('doctor_replacement');
  const [targetQueueId, setTargetQueueId] = useState('');
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    setEntryId(candidates.length === 1 ? String(candidates[0].queue_entry_id) : '');
    setTargets(null);
    setTargetQueueId('');
    setError(false);
  }, [candidates, isOpen]);

  useEffect(() => {
    if (!isOpen || !entryId) {
      setTargets(null);
      setTargetQueueId('');
      return;
    }
    let active = true;
    setLoadingTargets(true);
    setTargets(null);
    setTargetQueueId('');
    setError(false);
    fetchQueueEntryTransferTargets(Number(entryId))
      .then((result) => { if (active) setTargets(result); })
      .catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoadingTargets(false); });
    return () => { active = false; };
  }, [entryId, isOpen]);

  const selectedCandidate = candidates.find((candidate) => String(candidate.queue_entry_id) === entryId);

  const submit = async () => {
    if (!selectedCandidate || !targets || (selectedCandidate.daily_queue_id && selectedCandidate.daily_queue_id !== targets.queue_id)
      || (selectedCandidate.number && selectedCandidate.number !== targets.number)) {
      setError(true);
      return;
    }
    if (!entryId || !targetQueueId || !targets || targets.entry_id !== Number(entryId) || saving || !navigator.onLine) return;
    setSaving(true);
    setError(false);
    try {
      const result = await transferQueueEntry(Number(entryId), Number(targetQueueId), targets, reason);
      const target = targets?.targets.find((item) => item.queue_id === result.target_queue_id);
      notify.success(tI18n('registrarPanel.rp_transfer_success', {
        doctor: target?.doctor_name ?? '—',
        number: result.target_number,
      }));
      onTransferred(result.entry_id, result.target_queue_id, result.target_number);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={saving ? undefined : onClose}
      title={tI18n('registrarPanel.rp_transfer_title')}
      size="default"
      closeOnBackdrop={!saving}
      closeOnEscape={!saving}
      actions={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {tI18n('common.cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={() => { void submit(); }}
            disabled={!entryId || !targetQueueId || loadingTargets || saving || !targets?.targets.length}
            loading={saving}
          >
            {tI18n('registrarPanel.rp_transfer_confirm')}
          </Button>
        </>
      )}
    >
      <div className="space-y-4">
        <p>{tI18n('registrarPanel.rp_transfer_desc')}</p>
        {candidates.length > 1 && (
          <label className="grid gap-1">
            <span>{tI18n('registrarPanel.rp_transfer_entry_label')}</span>
            <select
              aria-label={tI18n('registrarPanel.rp_transfer_entry_label')}
              value={entryId}
              onChange={(event) => setEntryId(event.target.value)}
            >
              <option value="">{tI18n('registrarPanel.rp_transfer_choose_entry')}</option>
              {candidates.map((candidate) => (
                <option key={candidate.queue_entry_id} value={candidate.queue_entry_id}>
                  {candidate.queue_name || tI18n('misc.eat_queue_default')} · №{candidate.number ?? '—'}
                  {candidate.doctor_name ? ` · ${candidate.doctor_name}` : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        {selectedCandidate && targets && (
          <p>
            {targets.doctor_name} {targets.cabinet} · {targets.queue_tag || selectedCandidate.queue_name || '—'} · №{targets.number}
          </p>
        )}
        <label className="grid gap-1">
          <span>{tI18n('registrarPanel.rp_transfer_target_label')}</span>
          <select
            aria-label={tI18n('registrarPanel.rp_transfer_target_label')}
            value={targetQueueId}
            onChange={(event) => setTargetQueueId(event.target.value)}
            disabled={!entryId || loadingTargets || !targets?.targets.length}
          >
            <option value="">{tI18n('registrarPanel.rp_transfer_choose_target')}</option>
            {(targets?.targets ?? []).map((target) => (
              <option key={target.queue_id} value={target.queue_id}>
                {target.doctor_name}{target.cabinet ? ` · ${tI18n('misc.aw_doctor_cabinet', { cabinet: target.cabinet })}` : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1">
          {tI18n('registrarPanel.transferReason')}
          <select value={reason} onChange={event => setReason(event.target.value)} disabled={saving}>
            {['doctor_replacement', 'patient_request', 'registration_error'].map(key =>
              <option key={key} value={key}>{tI18n('registrarPanel.' + key)}</option>)}
          </select>
        </label>
        {loadingTargets && <p role="status">{tI18n('common.loading')}</p>}
        {targets && targets.targets.length === 0 && (
          <p role="status">{tI18n('registrarPanel.rp_transfer_no_targets')}</p>
        )}
        {error && <p role="alert">{tI18n('registrarPanel.rp_transfer_error')}</p>}
      </div>
    </Modal>
  );
}

/**
 * Registrar Panel — Queue View.
 *
 * Decomposition step 6a: extracted from RegistrarPanel.jsx (lines 2447-2503).
 *
 * Wraps ModernQueueManager with a card header. Handles URL search params
 * for date, doctor, and search query.
 *
 * @param {Object} props
 * @param {Object} props.searchParams - URLSearchParams from useSearchParams
 * @param {Function} props.setSearchParams - setter for URL params
 * @param {Function} props.loadAppointments - reload appointments after queue update
 * @param {Function} props.getSpacing - theme spacing helper
 * @param {Function} props.getFontSize - theme font size helper
 * @param {Function} props.getColor - theme color helper
 * @param {string} props.language - UI language code
 * @param {string} props.theme - 'light' or 'dark'
 * @param {Array} props.doctors - doctors list for ModernQueueManager
 */
import React from 'react';
import { Button, Card, CardHeader, CardContent } from '@/components/ui/macos';
import { AnimatedTransition } from '@/components/ui';
import type { QueueTableEntry } from '@/components/queue/QueueTable';
import { normalizeIssuedQueueTicket } from '../registrarHelpers';
import QueueTransferDialog from './QueueTransferDialog';
import ModernQueueManager from '@/components/queue/ModernQueueManager';
import { getLocalDateString } from '@/utils/dateUtils';
import logger from '@/utils/logger';
// i18n-unification: use unified useTranslation instead of getRegistrarTranslator
import { useTranslation } from '@/i18n/useTranslation';
import type { RegistrarWorklistLoadOutcome } from '../useRegistrarWorklistData';

interface QueueOperationsProps {
  onForceMajeure?: (row: QueueTableEntry) => void;
  onTransferred?: (entryId: number, queueId: number, number: number) => void;
}

function QueueOperations({ entries, ready, onForceMajeure, onTransferred }: QueueOperationsProps & {
  entries: QueueTableEntry[];
  ready: boolean;
}) {
  const { t } = useTranslation();
  const [entryId, setEntryId] = React.useState('');
  const [open, setOpen] = React.useState(false);
  const owner = entries[0];
  if (!owner || owner.queue_owner_kind !== 'doctor' || !owner.daily_queue_id ||
    !owner.queue_owner_id || !owner.record_date || !entries.every(entry =>
      entry.queue_owner_kind === 'doctor' && entry.queue_owner_id === owner.queue_owner_id
      && entry.daily_queue_id === owner.daily_queue_id && entry.record_date === owner.record_date)) return null;
  const candidates = entries.filter(entry => entry.queue_entry_id && Array.isArray(entry.available_actions)
    && entry.available_actions.includes('transfer_queue'));
  const chosen = candidates.find(entry => String(entry.queue_entry_id) === entryId);
  return <div className="reg-toolbar">
    {onTransferred && candidates.length > 0 && <>
      <select aria-label={t('registrarPanel.rp_transfer_entry_label')} value={chosen ? entryId : ''}
        disabled={!ready || open} onChange={event => setEntryId(event.target.value)}>
        <option value="">{t('registrarPanel.rp_transfer_choose_entry')}</option>
        {candidates.map(entry => <option key={String(entry.queue_entry_id)} value={String(entry.queue_entry_id)}>
          {normalizeIssuedQueueTicket(entry.number) ?? t('registrarPanel.rp_queue_no_ticket')} · {entry.patient_name}
        </option>)}
      </select>
      <Button disabled={!ready || !chosen} onClick={() => setOpen(true)}>
        {t('registrarPanel.rp_transfer_action')}
      </Button>
      {open && chosen && <QueueTransferDialog isOpen row={chosen} tI18n={t}
        onClose={() => setOpen(false)} onTransferred={(id, queue, ticket) => {
          setOpen(false);
          setEntryId('');
          onTransferred(id, queue, ticket);
        }} />}
    </>}
    {onForceMajeure && <Button disabled={!ready} onClick={() => onForceMajeure(owner)}>
      {t('misc.acm_fors_mazhor')}
    </Button>}
  </div>;
}

interface QueueViewProps extends QueueOperationsProps {
  searchParams: URLSearchParams;
  setSearchParams: (params: URLSearchParams) => void;
  loadAppointments: () => void | Promise<RegistrarWorklistLoadOutcome | void>;
  getSpacing: (key: string) => string;
  getFontSize: (key: string) => string;
  getColor: (key: string) => string;
  language: string;
  theme: string;
  doctors: unknown[];
}

const QueueView = React.memo(({
  searchParams,
  setSearchParams,
  loadAppointments,
  getSpacing,
  getFontSize,
  getColor,
  language,
  theme,
  doctors,
  onForceMajeure,
  onTransferred,
}: QueueViewProps) => {
  // UX Audit R-3.8: используем t() для локализации заголовка и подзаголовка.
  // i18n-unification: t() now routes flat keys to registrarPanel.* namespace.
  const { t: tI18n } = useTranslation();
  const t = ((key: string) => (tI18n as unknown as (k: string) => string)('registrarPanel.' + key)) as (key: string) => string;
  return (
    <AnimatedTransition type="fade" delay={100}>
      <Card variant="default" style={{ margin: `0 ${getSpacing('xl')} ${getSpacing('xl')} ${getSpacing('xl')}` }}>
        <CardHeader>
          <AnimatedTransition type="slide" direction="up" delay={200}>
            <h1 style={{
              margin: 0,
              fontSize: getFontSize('3xl'),
              fontWeight: 'var(--mac-font-weight-regular)',
              lineHeight: '1.25',
              display: 'flex',
              alignItems: 'center',
              gap: getSpacing('sm'),
              color: getColor('textPrimary'),
            }}>
              {t('tabs_queue')}
            </h1>
          </AnimatedTransition>
          <AnimatedTransition type="fade" delay={400}>
            <div style={{
              fontSize: getFontSize('lg'),
              opacity: 0.9,
              lineHeight: '1.5',
              color: getColor('textSecondary'),
            }}>
              {/* UX Audit R-3.8: subtitle локализован через t() */}
              {t('queue_subtitle')}
            </div>
          </AnimatedTransition>
        </CardHeader>

        <CardContent>
          <ModernQueueManager
            mode="registrar"
            selectedDate={searchParams.get('date') || getLocalDateString()}
            selectedDoctor={searchParams.get('doctor') || ''}
            searchQuery={searchParams.get('q') || ''}
            onQueueUpdate={() => { void loadAppointments(); }}
            renderRegistrarOperations={(entries, refresh, ready) => (
              <QueueOperations key={String(entries[0]?.daily_queue_id)} entries={entries} ready={ready}
                onForceMajeure={onForceMajeure}
                onTransferred={onTransferred && ((id, queue, number) => {
                  onTransferred(id, queue, number);
                  void refresh();
                })} />
            )}
            onDateChange={(newDate: string) => {
              logger.info('RegistrarPanel received date change:', newDate);
              const newParams = new URLSearchParams(searchParams);
              if (newDate && newDate !== getLocalDateString()) newParams.set('date', newDate);
              else newParams.delete('date');
              setSearchParams(newParams);
            }}
            onDoctorChange={(newDoctorId: string) => {
              logger.info('RegistrarPanel received doctor change:', newDoctorId);
              const newParams = new URLSearchParams(searchParams);
              newParams.set('doctor', newDoctorId);
              if (newDoctorId) {
                newParams.set('doctor_id', newDoctorId);
                newParams.delete('dept');
              } else newParams.delete('doctor_id');
              setSearchParams(newParams);
            }}
            language={language}
            theme={theme}
            doctors={doctors as never}
          />
        </CardContent>
      </Card>
    </AnimatedTransition>
  );
});

QueueView.displayName = 'QueueView';

export default QueueView;

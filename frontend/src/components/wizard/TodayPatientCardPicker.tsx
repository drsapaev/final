import { useEffect, useState } from 'react';
import { usePatientsApi } from '../../hooks/usePatientsApi';
import { useTranslation } from '../../i18n/useTranslation';
import { formatUzbekPhoneDisplay } from '../../utils/phoneUtils';
import ModernDialog from '../dialogs/ModernDialog';
import { Button, Input } from '../ui/macos';
import { convertDateFromISO } from './wizardUtils';

type Choice = { id: number; fio: string };
type Card = Choice & { birthDate?: string; phone?: string };
type Context = Record<string, unknown> | null;
type Lookup = { context: Context; query: string };
type LookupResult = { lookup: Lookup; cards: Card[] | null };
type Match = Awaited<ReturnType<ReturnType<typeof usePatientsApi>['searchPatients']>>[number] & { fio?: string };

export function useTodayPatientCardChoice(initialData: Context, editMode: boolean) {
  const [choice, setTodayCardChoice] = useState<{ context: Context; id: number } | null>(null);
  const addServiceToday = !editMode && initialData?.add_service_today === true;
  const initialId = initialData?.patient_id;
  const linkedTodayPatientId = addServiceToday && typeof initialId === 'number'
    && Number.isSafeInteger(initialId) && initialId > 0 ? initialId : null;
  const canChooseTodayCard = addServiceToday && linkedTodayPatientId === null
    && initialData?.add_service_choose_patient === true;
  const addServicePatientId = linkedTodayPatientId
    ?? (canChooseTodayCard && choice?.context === initialData ? choice.id : null);
  return { addServiceToday, linkedTodayPatientId, canChooseTodayCard, addServicePatientId,
    awaitingTodayCard: canChooseTodayCard && addServicePatientId === null, setTodayCardChoice };
}

export function TodayPatientIdentity({ name, patientId }: { name: string; patientId?: number | null }) {
  const { t } = useTranslation();
  return <p><strong>{t('misc.acm_add_service_today')}</strong>{' \u00b7 '}{name || (patientId ? '#' + patientId : '')}</p>;
}

function toCard(record: Match): Card[] {
  const { id } = record;
  if (typeof id !== 'number' && (typeof id !== 'string' || !/^\d+$/.test(id))) return [];
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) return [];
  const fio = record.fio || record.full_name || [record.last_name, record.first_name, record.middle_name].filter(Boolean).join(' ');
  return [{ id: numericId, fio, birthDate: record.birth_date || undefined, phone: record.phone || undefined }];
}

function matchRank(card: Card, term: string) {
  const name = card.fio.toLowerCase();
  const query = term.toLowerCase();
  return card.phone === term ? 0 : name === query ? 1 : name.includes(query) ? 2 : 3;
}

export default function TodayPatientCardPicker({ context, onClose, onChoose }: {
  context: Context;
  onClose?: () => void;
  onChoose: (patient: Choice) => void;
}) {
  const { t } = useTranslation();
  const { searchPatients } = usePatientsApi();
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [result, setResult] = useState<LookupResult | null>(null);
  const active = lookup?.context === context ? lookup : null;
  const query = active?.query ?? '';
  const completed = result && result.lookup === active ? result : null;
  const search = (value: string) => setLookup({ context, query: value });

  useEffect(() => { setLookup(null); setResult(null); }, [context]);
  useEffect(() => {
    const term = active?.query.trim();
    if (!active || !term || term.length < 2) return;
    let obsolete = false;
    const timer = setTimeout(async () => {
      try {
        const matches = await searchPatients(term);
        if (!obsolete) {
          const cards = matches.flatMap(toCard).sort((a, b) => matchRank(a, term) - matchRank(b, term));
          setResult({ lookup: active, cards: cards.slice(0, 10) });
        }
      } catch {
        if (!obsolete) setResult({ lookup: active, cards: null });
      }
    }, 300);
    return () => { obsolete = true; clearTimeout(timer); };
  }, [active, searchPatients]);

  return (
    <ModernDialog isOpen onClose={onClose} title={t('registrarPanel.rp_welcome_find_patient')}
      actions={[{ label: t('misc.cancel'), onClick: () => onClose?.(), variant: 'secondary' }]}
      closeOnBackdrop={false} closeOnEscape showCloseButton={false}
      className="appointment-wizard-v2" maxWidth="70rem"
      dialogStyle={{ backgroundColor: 'var(--mac-bg-primary)' }}>
      <div className="wizard-container-v2">
        <div className="wizard-content-v2">
          <TodayPatientIdentity name={String(context?.patient_fio ?? '')} />
          <Input type="search" aria-label={t('cardio.patient_search_placeholder')}
            placeholder={t('cardio.patient_search_placeholder')} value={query}
            onChange={(event) => search(event.currentTarget.value)} />
          {completed?.cards === null && (
            <div role="alert">
              <p>{t('misc.aw_search_failed')}</p>
              <Button onClick={() => search(query)}>{t('misc.aw_search_retry')}</Button>
            </div>
          )}
          <div aria-busy={query.trim().length >= 2 && !completed}>
            {completed?.cards?.length === 0 && <p role="status">{t('cardio.patient_search_empty_title')}</p>}
            {completed?.cards && completed.cards.length > 0 && (
              <ul>
                {completed.cards.map(({ id, fio, birthDate, phone }) => (
                  <li key={id}>
                    <Button onClick={() => onChoose({ id, fio })}>
                      {fio}{' \u00b7 '}{birthDate ? convertDateFromISO(birthDate) : '\u2014'}
                      {' \u00b7 '}{phone ? formatUzbekPhoneDisplay(phone) : '\u2014'}{' \u00b7 #'}{id}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </ModernDialog>
  );
}

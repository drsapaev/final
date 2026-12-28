import { useId, useState } from 'react';
import { specialtyLabelKey } from '../../utils/emrSpecialty';
import { useTranslation } from '../../i18n/useTranslation';
import { formatRegistrarDate } from '../../utils/dateUtils';
import './VisitIdentity.css';

interface VisitIdentityProps {
  name?: string;
  patientId?: string | number | null;
  age?: number | string | null;
  phone?: string | null;
  specialty?: string;
  visitId?: string | number | null;
  date?: string | null;
  visitStatus?: string | null;
}

function ContactDisclosure({ phone }: { phone: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span className="visit-identity__contact">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {t(open ? 'emr_workspace.hide_contact' : 'emr_workspace.show_contact')}
      </button>
      <span id={id} hidden={!open} dir="ltr">{open && phone}</span>
    </span>
  );
}

/** Only explicit patient and visit identifiers belong here. Queue numbers and document IDs are separate. */
export function VisitIdentity({ name, patientId, age, phone, specialty, visitId, date, visitStatus }: VisitIdentityProps) {
  const { t } = useTranslation();
  const specialtyKey = specialty && specialtyLabelKey(specialty);
  const visitDate = date && formatRegistrarDate(date);
  const status = visitStatus?.toLowerCase();
  const open = status === 'in_progress' || status === 'open';
  const complete = status === 'closed' || status === 'completed' || status === 'served' || status === 'done';
  return (
    <div className="visit-identity">
      <div className="visit-identity__title">
        <h2>{name || t('doctor.unknown')}</h2>
        {phone && <ContactDisclosure key={JSON.stringify([patientId, visitId])} phone={phone} />}
      </div>
      <div className="visit-identity__meta">
        {patientId != null && patientId !== '' && <span>{t('misc.emr_patient', { id: patientId })}</span>}
        {age != null && age !== '' && <span>{t('emr_workspace.patient_age', { age })}</span>}
        {specialty && <span>{specialtyKey ? t(specialtyKey) : specialty}</span>}
        {visitId != null && visitId !== '' && <span>{t('emr_workspace.visit_number', { id: visitId })}{visitDate && ` · ${visitDate}`}</span>}
        {(open || complete) && <strong>{t(open ? 'emr_workspace.visit_open' : 'emr_workspace.visit_closed')}</strong>}
      </div>
    </div>
  );
}

import { z } from 'zod';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Input, Textarea } from '../ui/macos';

const methodFields = ['method_code', 'method_version', 'source_ref', 'instruction_text'] as const;
const sections = ['reference_intervals', 'critical_values', 'qc_rules'] as const;
const schema = z.object({
  method_instructions: z.array(z.record(z.string(), z.unknown())).optional(),
  not_applicable_reasons: z.record(z.string(), z.string()).optional(),
  reference_intervals: z.array(z.unknown()).optional(),
  critical_values: z.array(z.unknown()).optional(),
  qc_rules: z.array(z.unknown()).optional(),
}).passthrough();

function parse(text: string) {
  try { return schema.parse(JSON.parse(text)); } catch { return null; }
}

// Drafts may be incomplete. Never synthesize a threshold, an instruction,
// a disposition or a "not applicable" reason on the clinic's behalf.
export function draftStatus(text: string) {
  const data = parse(text);
  if (!data) return 'invalid';
  const methods = data.method_instructions ?? [];
  if (methods.some(row => methodFields.some(key => {
    const value = row[key];
    if (typeof value !== 'string' || !value.trim()) return true;
    return (key === 'method_code' || key === 'method_version') &&
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value);
  }))) return 'methodHelp';
  const reasons = data.not_applicable_reasons ?? {};
  if (Object.values(reasons).some(reason => reason.trim().length < 20 || reason.trim().length > 1000)) {
    return 'reasonHelp';
  }
  return !methods.length || sections.some(key =>
    Boolean(data[key]?.length) === Boolean(reasons[key])) ? 'incomplete' : 'ready';
}

type Props = { text: string; onChange: (value: string) => void; disabled: boolean };

export default function LabClinicalDraftFields({ text, onChange, disabled }: Props) {
  const { t } = useTranslation();
  const data = parse(text);
  const methods = data?.method_instructions ?? [];
  const reasons = data?.not_applicable_reasons ?? {};
  const set = (patch: Record<string, unknown>) => onChange(JSON.stringify({ ...data, ...patch }, null, 2));
  function setReason(key: string, value: string) {
    const next = { ...reasons };
    if (value) next[key] = value;
    else delete next[key];
    set({ not_applicable_reasons: next });
  }
  return <>
    {data && <>
      <p>{t('labClinicalConfig.methodHelp')}</p>
      {methods.map((method, index) => (
        <fieldset key={index} disabled={disabled} className="lab-card-secondary">
          <legend>{t('labClinicalConfig.method')} {index + 1}</legend>
          {methodFields.map(key => {
            const value = method[key];
            const change = (next: string) => set({ method_instructions: methods.map((row, i) =>
              index === i ? { ...row, [key]: next } : row) });
            return <label key={key}>{t('labClinicalConfig.' + key)}
              {key === 'instruction_text'
                ? <Textarea rows={3} maxLength={10000} value={typeof value === 'string' ? value : ''}
                  onChange={e => change(e.target.value)} />
                : <Input value={typeof value === 'string' ? value : ''} onChange={e => change(e.target.value)} />}
            </label>;
          })}
          <Button type="button" size="small" variant="outline"
            onClick={() => set({ method_instructions: methods.filter((_, i) => index !== i) })}>
            {t('labClinicalConfig.removeMethod')}
          </Button>
        </fieldset>
      ))}
      <Button type="button" variant="outline" disabled={disabled || methods.length >= 1000}
        onClick={() => set({ method_instructions: [...methods, {}] })}>
        {t('labClinicalConfig.addMethod')}
      </Button>
      <p>{t('labClinicalConfig.reasonHelp')}</p>
      {sections.map(key => {
        const count = data[key]?.length ?? 0;
        return <div key={key} className="lab-card-secondary">
          <strong>{t('labClinicalConfig.' + key)} · {count}</strong>
          {(!count || reasons[key]) && <label>{t('labClinicalConfig.reason')}
            <Textarea rows={2} disabled={disabled} maxLength={1000} value={reasons[key] ?? ''}
              onChange={e => setReason(key, e.target.value)} />
          </label>}
        </div>;
      })}
    </>}
    <details>
      <summary>{t('labClinicalConfig.snapshot')}</summary>
      <p id="lab-clinical-config-json-help">{t('labClinicalConfig.snapshotHelp')}</p>
      <Textarea rows={12} value={text} disabled={disabled} onChange={e => onChange(e.target.value)}
        spellCheck={false} aria-label={t('labClinicalConfig.snapshot')}
        aria-describedby="lab-clinical-config-json-help" />
    </details>
  </>;
}

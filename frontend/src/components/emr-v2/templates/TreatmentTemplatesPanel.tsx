import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Edit2, Files, Pin } from 'lucide-react';
import { useDoctorTreatmentTemplates, type TreatmentTemplate } from '@/hooks/useDoctorTreatmentTemplates';
import treatmentTemplatesData from '@/data/treatmentTemplates.json';
import { useTranslation } from '@/i18n/useTranslation';
import { Button, Input, Textarea } from '../../ui/macos';
import { DoctorTemplatesPanel, TemplateDialog } from '../DoctorTemplatesPanel';
import './TreatmentTemplatesPanel.css';

const sources = ['saved_templates', 'treatment_phrases', 'built_in_examples'] as const;
const categories = ['medications', 'examinations', 'labs', 'followup'] as const;
type Category = typeof categories[number];
type Example = { id: string; title: string; body: string; tags?: string[] };
const library: Record<string, Partial<Record<Category, Example[]>>> = treatmentTemplatesData;

interface Props {
  specialty: string;
  icd10Code: string;
  hasDoctor: boolean;
  onClose: () => void;
  onApply: (text: string, source: Record<string, unknown>) => void;
}

export function TreatmentTemplatesButton({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  const { t } = useTranslation();
  return (
    <Button type="button" size="small" variant="outline" aria-haspopup="dialog"
      onClick={onClick} disabled={disabled}>
      <Files size={15} aria-hidden="true" /> {t('emr_workspace.treatment_sources')}
    </Button>
  );
}

/** Each source is mounted on demand. Only reviewed templates and explicit
 * example text can reach the narrative. Neither creates a prescription. */
export function TreatmentTemplatesPanel({ specialty, icd10Code, hasDoctor, onClose, onApply }: Props) {
  const { t } = useTranslation();
  const [source, setSource] = useState<typeof sources[number]>('saved_templates');
  const [editing, setEditing] = useState<TreatmentTemplate | null>(null);
  const title = t('emr_workspace.treatment_sources');
  const selector = (
    <div className="treatment-options" role="group" aria-label={title}>
      {sources.map(key => (
        <button type="button" key={key} aria-pressed={key === source} onClick={() => setSource(key)}>
          {t(`emr_workspace.${key}`)}
        </button>
      ))}
    </div>
  );

  if (source === 'saved_templates') {
    return <DoctorTemplatesPanel isOpen section="treatment" icd10Code={icd10Code || null}
      sourceSelector={selector} onClose={onClose} onApply={(text, metadata) => {
        if (metadata) onApply(text, metadata);
      }} />;
  }

  return createPortal(
    <TemplateDialog title={title} onClose={editing ? () => setEditing(null) : onClose}>
      {!editing && selector}
      {source === 'built_in_examples' ? (
        <Examples specialty={specialty} onInsert={example => {
          onApply(example.body, { source: 'template', templateId: example.id });
          onClose();
        }} />
      ) : icd10Code && hasDoctor ? (
        <PastPhrases icd10Code={icd10Code} editing={editing} setEditing={setEditing} />
      ) : (
        <p role="status">{t(icd10Code ? 'emr_workspace.treatment_no_phrases' : 'emr_workspace.treatment_need_code')}</p>
      )}
    </TemplateDialog>, document.body,
  );
}

function Examples({ specialty, onInsert }: { specialty: string; onInsert: (example: Example) => void }) {
  const { t } = useTranslation();
  const [category, setCategory] = useState<Category>('medications');
  const [query, setQuery] = useState('');
  const search = query.trim().toLocaleLowerCase();
  const items = (library[specialty] ?? library.general)?.[category] ?? [];
  const visible = items.filter(item =>
    [item.title, item.body, ...(item.tags ?? [])].some(value => value.toLocaleLowerCase().includes(search)),
  );
  const canInsert = category === 'medications';

  return (
    <div className="treatment-examples">
      <Input type="search" aria-label={t('misc.ttp_poisk_shablona_lecheniya')}
        placeholder={t('misc.ttp_poisk_shablona')} value={query}
        onChange={event => setQuery(event.target.value)} />
      <div role="group" aria-label={t('emr_workspace.treatment_categories')} className="treatment-options">
        {categories.map(key => (
          <button type="button" key={key} aria-pressed={category === key} onClick={() => setCategory(key)}>
            {t(`misc.ttp_cat_${key}`)}
          </button>
        ))}
      </div>
      <p role="status">{t(canInsert ? 'emr_workspace.treatment_example_help' : 'emr_workspace.treatment_reference')}</p>
      {!visible.length && <p>{t('emr_workspace.no_entries')}</p>}
      {visible.map(item => (
        <article className="treatment-example" key={item.id}>
          <div lang="ru">
            <h3>{item.title}</h3>
            <p>{item.body}</p>
            {item.tags?.length ? <small>{item.tags.join(' · ')}</small> : null}
          </div>
          {canInsert && (
            <Button type="button" size="small" variant="outline" onClick={() => onInsert(item)}>
              {t('emr_workspace.treatment_insert')}
            </Button>
          )}
        </article>
      ))}
    </div>
  );
}

/** The historical ICD collection supports pinning and maintenance, never
 * application to the current patient. Its edit buffer survives failed PUTs. */
function PastPhrases({ icd10Code, editing, setEditing }: {
  icd10Code: string;
  editing: TreatmentTemplate | null;
  setEditing: (item: TreatmentTemplate | null) => void;
}) {
  const { t } = useTranslation();
  const { templates, loading, error, refetch, pinTemplate, unpinTemplate, updateTemplate } =
    useDoctorTreatmentTemplates({ icd10Code });
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function save(mode: 'replace' | 'save_as_new') {
    if (!editing || !text.trim() || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      if (await updateTemplate(String(editing.id), text, mode)) setEditing(null);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  if (editing) return (
    <div className="treatment-examples">
      <label className="emr-workspace-field">{t('misc.ts_tekst_shablona_lecheniya')}
        <Textarea rows={6} value={text} disabled={saving} aria-label={t('misc.ts_tekst_shablona_lecheniya')}
          onChange={event => setText(event.target.value)} />
      </label>
      {failed && <p role="alert">{t('misc.ts_edit_save_failed')}</p>}
      <div className="treatment-actions">
        <Button type="button" variant="ghost" disabled={saving} onClick={() => setEditing(null)}>{t('misc.cancel')}</Button>
        <Button type="button" variant="outline" disabled={saving || !text.trim()} onClick={() => void save('replace')}>
          {t('emr_workspace.replace_template')}
        </Button>
        <Button type="button" disabled={saving || !text.trim()} onClick={() => void save('save_as_new')}>
          {t('emr_workspace.save_template_copy')}
        </Button>
      </div>
    </div>
  );
  if (loading) return <p role="status">{t('emr_workspace.loading')}</p>;
  if (error) return (
    <div role="alert">
      <p>{t('misc.dtp_oshibka_zagruzki_shablonov')}</p>
      <Button type="button" onClick={() => void refetch()}>{t('misc.dtp_povtorit')}</Button>
    </div>
  );
  if (!templates.length) return <p role="status">{t('emr_workspace.treatment_no_phrases')}</p>;

  return (
    <div className="treatment-examples">
      <strong>{icd10Code}</strong>
      {templates.map(item => (
        <article key={item.id} className="treatment-example">
          <div>
            <p>{item.treatment_text}</p>
            {item.is_stale ? <small>{t('emr_workspace.treatment_stale')}</small> :
              item.frequency_label && <small>{t(item.frequency_label === 'часто' ? 'misc.ts_chasto' : 'misc.ts_redko')}</small>}
          </div>
          <div className="treatment-actions">
            <Button type="button" size="small" variant="ghost" aria-pressed={!!item.is_pinned}
              aria-label={t(item.is_pinned ? 'misc.ts_otkrepit' : 'misc.ts_zakrepit_maks_3')}
              onClick={() => void (item.is_pinned ? unpinTemplate : pinTemplate)(String(item.id))}>
              <Pin size={16} aria-hidden="true" />
            </Button>
            <Button type="button" size="small" variant="outline" aria-label={t('misc.ts_redaktirovat_shablon_lecheni')}
              onClick={() => { setFailed(false); setText(item.treatment_text); setEditing(item); }}>
              <Edit2 size={16} aria-hidden="true" /> {t('misc.ts_redaktirovat')}
            </Button>
          </div>
        </article>
      ))}
    </div>
  );
}

export default TreatmentTemplatesPanel;

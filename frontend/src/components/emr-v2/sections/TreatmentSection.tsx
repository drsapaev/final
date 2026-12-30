
/** Treatment narrative and structured prescriptions are separate fields. */
import { useState, useCallback, useMemo } from 'react';
import { Undo2 } from 'lucide-react';
import EMRSection from './EMRSection';
import EMRSmartFieldV2 from './EMRSmartFieldV2';
import { TreatmentTemplatesButton, TreatmentTemplatesPanel } from '../templates';
import PrescriptionEditor from './PrescriptionEditor';
import { useDoctorPhrases } from '@/hooks/useDoctorPhrases';
import logger from '@/utils/logger';
import { useTranslation } from '@/i18n/useTranslation';
import { Button } from '../../ui/macos';

interface TreatmentSectionProps {
  value?: string;
  onUndoInsertion?: (() => void) | undefined;
  onChange?: (value: string, options?: Record<string, unknown>) => void;
  medications?: unknown[];
  onMedicationsChange?: ((list: unknown[]) => void) | undefined;
  disabled?: boolean;
  defaultOpen?: boolean;
  specialty?: string;
  icd10Code?: string;
  complaints?: string;
  suggestions?: unknown[];
  aiLoading?: boolean;
  onApplySuggestion?: ((s: unknown) => void) | undefined;
  onDismissSuggestion?: ((s: unknown) => void) | undefined;
  onRequestAI?: ((text: string) => void) | undefined;
  doctorId?: string | number | null | undefined;
  experimentalGhostMode?: boolean;
  onTelemetry?: ((payload: Record<string, unknown>) => void) | undefined;
  /**
   * EMRPRES-FE-001 (audit 3886, round 19): canonical visit identity for the
   * structured prescription editor — passed down so the uncommitted draft
   * form is discarded when the mounted editor switches to another visit.
   */
  visitKey?: string | number | null;
}


export function TreatmentSection({
  value = '',
  onChange,
  onUndoInsertion,
  medications = [],
  onMedicationsChange,
  disabled = false,
  defaultOpen = true,
  specialty = 'general',
  icd10Code = '', // for personalized templates
  complaints = '', // NEW: for AI availability check
  // AI Props
  suggestions = [],
  aiLoading = false,
  onApplySuggestion,
  onDismissSuggestion,
  onRequestAI,
  doctorId,
  experimentalGhostMode = false,
  onTelemetry,
  visitKey
}: TreatmentSectionProps) {
  const { t } = useTranslation();
  const [showTemplates, setShowTemplates] = useState(false);

  // 🧠 Connect Doctor History (phrase-level)
  const { suggestions: doctorSuggestions, loading: historyLoading } = useDoctorPhrases({
    doctorId: doctorId ?? undefined,
    field: 'treatment',
    specialty,
    currentText: value,
    config: { minQueryLength: 2 }
  });

  // Merge suggestions: history first, then AI
  const allSuggestions = useMemo(() => {
    const historyItems = doctorSuggestions.map((s: unknown) => {
      const item = s as Record<string, any>;
      return {
        id: item.id,
        content: item.text,
        source: 'history',
        confidence: 1.0
      };
    });
    return [...historyItems, ...suggestions];
  }, [doctorSuggestions, suggestions]);

  // ⚠️ AI доступен только если есть жалобы
  const aiEnabled = Boolean(complaints && complaints.trim().length > 0);

  // Handle AI request - only if complaints exist
  const handleRequestAI = useCallback((fieldName: string) => {
    if (!aiEnabled) {
      logger.log('[TreatmentSection] AI disabled - no complaints');
      return;
    }
    onRequestAI?.(fieldName);
  }, [aiEnabled, onRequestAI]);

  return (
    <EMRSection
      sectionKey="treatment"
      title={t('misc.ts_lechenie')}
      icon="💊"
      disabled={disabled}
      defaultOpen={defaultOpen}
      headerAction={expand => (
        <TreatmentTemplatesButton onClick={() => {
          expand();
          setShowTemplates(true);
        }} disabled={disabled || !onChange} />
      )}>
      <EMRSmartFieldV2
        value={value}
        onChange={onChange}
        placeholder={t('misc.ts_plan_lecheniya_naznacheniya')}
        multiline
        rows={4}
        disabled={disabled}
        id="emr-treatment"
        fieldName="treatment"
        suggestions={allSuggestions}
        aiLoading={aiLoading || historyLoading}
        onApplySuggestion={onApplySuggestion}
        onDismissSuggestion={onDismissSuggestion}
        onRequestAI={aiEnabled ? handleRequestAI : undefined}
        showAIButton={aiEnabled}
        experimentalGhostMode={experimentalGhostMode}
        onTelemetry={onTelemetry} />

      {!disabled && onUndoInsertion && (
        <div className="treatment-insertion" role="status">
          <span>{t('emr_workspace.treatment_inserted')}</span>
          <Button type="button" size="small" variant="outline" onClick={onUndoInsertion}>
            <Undo2 size={15} aria-hidden="true" /> {t('emr_workspace.treatment_undo')}
          </Button>
        </div>
      )}

      <div className="treatment-prescriptions">
        <h4>{t('emr_workspace.treatment_orders')}</h4>
        <PrescriptionEditor
          prescriptions={medications as import('./PrescriptionEditor').PrescriptionItem[]}
          onChange={onMedicationsChange}
          isEditable={!disabled}
          visitKey={visitKey}
        />
      </div>

      {showTemplates && !disabled && onChange && (
        <TreatmentTemplatesPanel
          key={JSON.stringify([visitKey, doctorId, icd10Code, specialty])}
          specialty={specialty}
          icd10Code={icd10Code}
          hasDoctor={Boolean(doctorId)}
          onClose={() => setShowTemplates(false)}
          onApply={(text, source) => {
            const separator = source.source === 'template' ? '\n\n---\n' : '\n\n';
            onChange(value.trim() ? value + separator + text : text, source);
          }}
        />
      )}
    </EMRSection>
  );
}

export default TreatmentSection;

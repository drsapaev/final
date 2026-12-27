
import React from 'react';
import { useState, useCallback } from 'react';
import EMRSection from './EMRSection';
import EMRTextField from './EMRTextField';
import { DoctorTemplatesPanel, DoctorTemplatesButton } from '../DoctorTemplatesPanel';
import { useDoctorSectionTemplates } from '@/hooks/useDoctorSectionTemplates';
import { useTranslation } from '@/i18n/useTranslation';


/**
 * RecommendationsSection Component
 *
 * @param {Object} props
 * @param {string} props.value - Current value
 * @param {Function} props.onChange - Change handler
 * @param {boolean} props.disabled - Read-only mode
 * @param {boolean} props.defaultOpen - Start expanded
 * @param {string} props.icd10Code - ICD-10 code for personalized templates
 */
interface RecommendationsSectionProps {
  value?: string;
  onChange?: ((value: string, options?: Record<string, unknown>) => void) | undefined;
  disabled?: boolean;
  defaultOpen?: boolean;
  icd10Code?: string;
}


export function RecommendationsSection({
  value = '',
  onChange,
  disabled = false,
  defaultOpen = true,
  icd10Code = ''
}: RecommendationsSectionProps) {
  const { t } = useTranslation();
  const [showMyExperience, setShowMyExperience] = useState(false);

  // Get templates from hook
  const {
    templates,
    loading: templatesLoading,
    hasTemplates
  } = useDoctorSectionTemplates({
    section: 'recommendations',
    icd10Code: icd10Code || null
  });

  // Handle template apply - append to current value
  const handleApplyTemplate = useCallback((text: string, source?: Record<string, unknown>) => {
    if (!text) return;
    const current = value || '';
    const newValue = current.trim() ?
    `${current.trim()}\n\n${text}` :
    text;
    onChange?.(newValue, source);
  }, [value, onChange]);

  return (
    <EMRSection
      sectionKey="recommendations"
      title={t('emr_workspace.recommendations')}
      icon="💡"
      disabled={disabled}
      defaultOpen={defaultOpen}
      headerAction={
      <DoctorTemplatesButton
        onClick={() => setShowMyExperience(true)}
        disabled={disabled || templatesLoading}
        hasTemplates={hasTemplates}
        count={templates.length} />

      }>

            <EMRTextField
        value={value}
        onValueChange={onChange}
        placeholder={t('emr_workspace.recommendations_hint')}
        multiline
        rows={2}
        disabled={disabled}
        id="emr-recommendations" />


            {/* My Experience Panel */}
            <DoctorTemplatesPanel
        section="recommendations"
        icd10Code={icd10Code}
        onApply={handleApplyTemplate}
        onClose={() => setShowMyExperience(false)}
        isOpen={showMyExperience} />

        </EMRSection>);

}

export default RecommendationsSection;

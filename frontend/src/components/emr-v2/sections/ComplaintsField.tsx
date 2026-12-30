/**
 * ComplaintsField - Эталонное поле «Жалобы»
 *
 * v2.0 - Multi-suggestion support:
 * - AI возвращает 2-3 варианта из ранее заполненных шаблонов
 * - Врач выбирает один из вариантов или продолжает вводить
 * - Подсказки основаны на истории EMR, а не на генерации
 *
 * Состояния:
 * 1. ПУСТО - placeholder, auto-focus
 * 2. В ПРОЦЕССЕ - печать, auto-save hint
 * 3. AI ПОДСКАЗКИ - несколько вариантов после паузы
 * 4. ЗАПОЛНЕНО - blur, готово к подписи
 * 5. ПОДПИСАНО - read-only
 * 6. ОШИБКА - при попытке подписать пустое
 */

import { useState, useEffect, useRef, useCallback, useId } from 'react';
import './ComplaintsField.css';
import logger from '@/utils/logger';
import { useTranslation } from '@/i18n/useTranslation';

// === Domain types ===
export interface ComplaintsFieldSuggestion {
  id?: string | number;
  content?: string;
  text?: string;
  [key: string]: unknown;
}

export interface ComplaintsFieldProps {
  /** Current complaints text (controlled). */
  value?: string;
  /** Called whenever the user edits the field. */
  onChange?: (value: string) => void;
  /** Whether the field is editable (read-only when false). */
  isEditable?: boolean;
  /** The document has been signed or amended. */
  isSigned?: boolean;
  /** Whether AI suggestions are enabled. */
  aiEnabled?: boolean;
  /** Request AI suggestions for the given draft text; returns 2-3 variants. */
  onRequestAI?: (text: string) => Promise<ComplaintsFieldSuggestion[]> | ComplaintsFieldSuggestion[] | undefined;
  /** Inline validation error message. */
  error?: string;
  /** Auto-focus the field on mount. */
  autoFocus?: boolean;
  /** Called when the field is first touched (focus). Caller may receive field name. */
  onFieldTouch?: (fieldName?: string) => void;
  /** Called when the field loses focus. */
  onBlur?: () => void;
  /** Optional label override. */
  label?: string;
  /** Optional placeholder override. */
  placeholder?: string;
  [key: string]: unknown;
}

// Debounce hook
const useDebounce = (value: string, delay: number) => {
    const [debouncedValue, setDebouncedValue] = useState(value);

    useEffect(() => {
        const timer = setTimeout(() => setDebouncedValue(value), delay);
        return () => clearTimeout(timer);
    }, [value, delay]);

    return debouncedValue;
};

const ComplaintsField = ({
    value = '',
    onChange,
    isEditable = true,
    isSigned = false,
    aiEnabled = true,
    onRequestAI,
    error,
    autoFocus = false,
    onFieldTouch,
    onBlur,
    label = 'Жалобы',
    placeholder = 'Введите жалобы пациента...'
}: ComplaintsFieldProps) => {
    const { t } = useTranslation();
    const accessibleLabel = label.trim() || t('emr_workspace.complaints');
    const complaintsFieldId = useId();
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    // EMRCOMPLAINT-FE-001 (audit 3886 round 27): every value/editability
    // change invalidates the in-flight suggestion request — a late response
    // for previous text must never repopulate the panel.
    const requestEpochRef = useRef(0);

    // Local state
    const [isFocused, setIsFocused] = useState(false);
    const [aiSuggestions, setAiSuggestions] = useState<ComplaintsFieldSuggestion[]>([]); // Массив вариантов
    const [selectedIndex, setSelectedIndex] = useState(0);   // Выбранный вариант
    const [isLoadingAI, setIsLoadingAI] = useState(false);
    const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);

    // Debounced value for AI suggestions (1.5 sec delay)
    const debouncedValue = useDebounce(value, 1500);

    // Auto-focus on mount
    useEffect(() => {
        if (autoFocus && isEditable && textareaRef.current) {
            const timer = setTimeout(() => {
                textareaRef.current?.focus();
            }, 100);
            return () => clearTimeout(timer);
        }
    }, [autoFocus, isEditable]);

    // Request AI suggestions after pause
    useEffect(() => {
        if (!aiEnabled || !isEditable || !isFocused) return;
        if (!debouncedValue || debouncedValue.length < 5) {
            // the request session for the previous text is over
            requestEpochRef.current += 1;
            setAiSuggestions([]);
            setIsLoadingAI(false);
            return;
        }

        // Don't request if already has suggestions for this value
        if (aiSuggestions.length > 0) return;

        const requestSuggestions = async () => {
            if (!onRequestAI) return;

            const epoch = ++requestEpochRef.current;
            setIsLoadingAI(true);
            try {
                const suggestions = await onRequestAI(debouncedValue);
                // EMRCOMPLAINT-FE-001: only the request that still owns the
                // current context may commit its result or reset the spinner.
                if (requestEpochRef.current !== epoch) return;
                if (Array.isArray(suggestions) && suggestions.length > 0) {
                    setAiSuggestions(suggestions);
                    setSelectedIndex(0);
                }
            } catch (e) {
                if (requestEpochRef.current === epoch) {
                    logger.error('AI suggestion error:', e);
                }
            } finally {
                if (requestEpochRef.current === epoch) {
                    setIsLoadingAI(false);
                }
            }
        };

        requestSuggestions();
    }, [debouncedValue, aiEnabled, isEditable, isFocused, onRequestAI, aiSuggestions.length]);

    // Clear AI suggestions when value changes — and kill any in-flight
    // request owned by the previous text (EMRCOMPLAINT-FE-001)
    useEffect(() => {
        requestEpochRef.current += 1;
        setAiSuggestions([]);
        setSelectedIndex(0);
        setIsLoadingAI(false);
    }, [value]);

    // A disabled editor ends the suggestion session as well
    useEffect(() => {
        if (!aiEnabled || !isEditable) {
            requestEpochRef.current += 1;
            setAiSuggestions([]);
            setSelectedIndex(0);
            setIsLoadingAI(false);
        }
    }, [aiEnabled, isEditable]);

    // Unmount invalidates everything still in flight
    useEffect(() => () => { requestEpochRef.current += 1; }, []);

    // Handlers
    const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
        onChange?.(e.target.value);
        onFieldTouch?.('complaints');
    }, [onChange, onFieldTouch]);

    const handleFocus = useCallback(() => {
        setIsFocused(true);
    }, []);

    const handleBlur = useCallback(() => {
        setIsFocused(false);
        setLastSavedAt(new Date());
        onBlur?.();
    }, [onBlur]);

    const handleAcceptSuggestion = useCallback((suggestion: ComplaintsFieldSuggestion) => {
        if (!suggestion) return;
        // EMRCOMPLAINT-FE-001: acceptance is gated against the CURRENT
        // editability, not the one when the request started.
        if (!isEditable) return;

        // Append suggestion text with proper separator
        const separator = value.trim().endsWith('.') ? ' ' : ', ';
        const newValue = value.trim() + separator + suggestion.text;

        onChange?.(newValue);
        setAiSuggestions([]);

        // Keep focus in field, cursor at end
        if (textareaRef.current) {
            textareaRef.current.focus();
            textareaRef.current.setSelectionRange(newValue.length, newValue.length);
        }
    }, [value, onChange, isEditable]);

    const handleDismissAI = useCallback(() => {
        setAiSuggestions([]);
    }, []);

    const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (aiSuggestions.length === 0) return;

        // Arrow Up/Down to navigate suggestions
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setSelectedIndex(prev => Math.min(prev + 1, aiSuggestions.length - 1));
            return;
        }

        if (e.key === 'ArrowUp') {
            e.preventDefault();
            setSelectedIndex(prev => Math.max(prev - 1, 0));
            return;
        }

        // Alt+Enter accepts the selected suggestion
        if (e.key === 'Enter' && e.altKey && aiSuggestions.length > 0) {
            e.preventDefault();
            handleAcceptSuggestion(aiSuggestions[selectedIndex]);
            return;
        }

        // 1, 2, 3 keys to select specific suggestion
        if (['1', '2', '3'].includes(e.key) && e.altKey) {
            e.preventDefault();
            const idx = parseInt(e.key) - 1;
            if (idx < aiSuggestions.length) {
                handleAcceptSuggestion(aiSuggestions[idx]);
            }
            return;
        }

        // Escape to dismiss suggestions
        if (e.key === 'Escape') {
            e.preventDefault();
            handleDismissAI();
            return;
        }
    }, [aiSuggestions, selectedIndex, handleAcceptSuggestion, handleDismissAI]);

    // Compute CSS classes
    const fieldClasses = [
        'complaints-field',
        isFocused && 'complaints-field--focused',
        !isEditable && 'complaints-field--readonly',
        error && 'complaints-field--error'
    ].filter(Boolean).join(' ');

    return (
        <div className="complaints-wrapper">
            {label.trim() && <label className="complaints-label" htmlFor={complaintsFieldId}>{label}</label>}

            <div className="complaints-container">
                <textarea
                    id={complaintsFieldId}
                    aria-label={accessibleLabel}
                    ref={textareaRef}
                    className={fieldClasses}
                    value={value}
                    onChange={handleChange}
                    onFocus={handleFocus}
                    onBlur={handleBlur}
                    onKeyDown={handleKeyDown}
                    placeholder={placeholder}
                    disabled={!isEditable}
                    rows={3}
                />

                {/* Auto-save indicator */}
                {isFocused && isEditable && !error && (
                    <div className="complaints-autosave">
                        {lastSavedAt
                            ? `💾 Сохранено ${lastSavedAt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`
                            : '💾 Auto-save через 3 сек'
                        }
                    </div>
                )}

                {/* Error message */}
                {error && (
                    <div className="complaints-error">
                        ⚠️ {error}
                    </div>
                )}

                {/* AI Suggestions - Multiple variants */}
                {aiSuggestions.length > 0 && isEditable && (
                    <div className="complaints-ai-suggestions">
                        <div className="complaints-ai-header">
                            <span className="complaints-ai-header__icon">📋</span>
                            <span className="complaints-ai-header__title">Варианты из шаблонов:</span>
                            <button
                                className="complaints-ai-header__close"
                                onClick={handleDismissAI}
                                tabIndex={-1}
                            >
                                ✕
                            </button>
                        </div>

                        <div className="complaints-ai-list">
                            {aiSuggestions.map((suggestion, idx) => (
                                <button
                                    key={suggestion.id || idx}
                                    className={`complaints-ai-item ${idx === selectedIndex ? 'complaints-ai-item--selected' : ''}`}
                                    onClick={() => handleAcceptSuggestion(suggestion)}
                                    tabIndex={-1}
                                >
                                    <span className="complaints-ai-item__number">{idx + 1}</span>
                                    <span className="complaints-ai-item__text">{suggestion.text ?? ''}</span>
                                    {suggestion.source ? (
                                        <span className="complaints-ai-item__source">{String(suggestion.source)}</span>
                                    ) : null}
                                </button>
                            ))}
                        </div>

                        <div className="complaints-ai-footer">
                            <span>↑↓ выбор</span>
                            <span>Alt+Enter принять</span>
                            <span>Esc закрыть</span>
                        </div>
                    </div>
                )}

                {/* AI Loading indicator */}
                {isLoadingAI && (
                    <div className="complaints-ai-loading">
                        🔍 Ищу похожие записи...
                    </div>
                )}

                {/* A temporarily disabled draft is not a signed document. */}
                {!isEditable && isSigned && (
                    <div className="complaints-readonly-badge">
                        🔒 {t('misc.emr_signed')}
                    </div>
                )}
            </div>
        </div>
    );
};

export default ComplaintsField;

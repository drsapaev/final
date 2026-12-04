/**
 * EMRHelpDialog - Справка и безопасность
 */
import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../../i18n/useTranslation';

interface EMRHelpDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

const EMRHelpDialog = ({ isOpen, onClose }: EMRHelpDialogProps) => {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;

    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const dialog = dialogRef.current;
    const focusFrame = window.requestAnimationFrame(() => {
      const firstControl = dialog?.querySelector<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      (firstControl ?? dialog)?.focus();
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }

      if (event.key !== 'Tab') return;
      const activeDialog = dialogRef.current;
      if (!activeDialog) return;
      const focusable = Array.from(activeDialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ));

      if (focusable.length === 0) {
        event.preventDefault();
        activeDialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const focusIsOutside = !activeDialog.contains(document.activeElement);
      if (event.shiftKey && (document.activeElement === first || focusIsOutside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || focusIsOutside)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', handleKeyDown);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const dialog = (
    <div className="emr-v2-modal-overlay emr-v2-help-overlay">
      <div
        ref={dialogRef}
        className="emr-v2-modal-content theme-soft-surface emr-v2-help-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{ borderRadius: 'var(--mac-radius-lg)' }}>
        <header className="emr-v2-modal-header" style={{ borderBottom: '1px solid var(--mac-border)', paddingBottom: '16px', marginBottom: 'var(--mac-spacing-4)' }}>
          <h2 id={titleId} style={{ margin: 0, fontSize: '1.25rem', color: 'var(--mac-accent)' }}>
            🛡️ AI-ассистент: Важная информация
          </h2>
          <button type="button" className="emr-v2-btn-close" onClick={onClose} aria-label={t('common.close')}>
            ✕
          </button>
        </header>

        <div className="emr-v2-modal-body" style={{ lineHeight: 1.6, color: 'var(--mac-text-primary)' }}>
          <div style={{ marginBottom: 'var(--mac-spacing-5)', padding: 'var(--mac-spacing-3)', background: 'var(--mac-accent-bg)', borderRadius: 'var(--mac-radius-md)', borderLeft: '4px solid var(--mac-accent)' }}>
            <strong>Главный принцип:</strong> Искусственный интеллект — это помощник, а не врач.
            Врач всегда принимает окончательное решение.
          </div>

          <ul style={{ paddingLeft: '20px' }}>
            <li style={{ marginBottom: 'var(--mac-spacing-3)' }}>
              <strong>🤖 ИИ не пишет в карту сам</strong>
              <br />
              Любой текст, который появляется в карте, добавляется только после вашего явного действия (клик, нажатие Enter/Tab).
              Автоматического заполнения без вашего контроля не происходит.
            </li>

            <li style={{ marginBottom: 'var(--mac-spacing-3)' }}>
              <strong>✅ Осознанное принятие</strong>
              <br />
              Принимая подсказку (AI или из вашей истории), вы подтверждаете, что прочитали её и согласны с содержимым.
              После сохранения это становится частью юридически значимого документа.
            </li>

            <li style={{ marginBottom: 'var(--mac-spacing-3)' }}>
              <strong>📜 Ваша история приоритетна</strong>
              <br />
              Система обучается на ваших собственных формулировках.
              Ваши проверенные фразы всегда будут предлагаться раньше, чем общие шаблоны AI.
            </li>
          </ul>

          <div style={{ marginTop: 'var(--mac-spacing-6)', paddingTop: '16px', borderTop: '1px solid var(--mac-border)', fontSize: '0.9rem', color: 'var(--mac-text-secondary)' }}>
            <em>
              Для включения экспериментального режима «Ghost Mode» (ввод серым текстом)
              нажмите кнопку 👻 в панели инструментов. Этот режим работает только в неподписанных картах.
            </em>
          </div>
        </div>

        <div className="emr-v2-modal-footer" style={{ marginTop: 'var(--mac-spacing-6)', display: 'flex', justifyContent: 'flex-end' }}>
          <button type="button" className="emr-v2-btn emr-v2-btn--primary" onClick={onClose}>
            Всё понятно
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
};

export default EMRHelpDialog;

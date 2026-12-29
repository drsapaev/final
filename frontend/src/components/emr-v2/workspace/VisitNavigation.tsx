import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@/i18n/useTranslation';

const sections = ['complaints', 'anamnesis_morbi', 'examination', 'diagnosis', 'treatment', 'recommendations'] as const;
export type VisitSection = typeof sections[number];

interface Props {
  missing: Partial<Record<VisitSection, boolean>>;
  preview?: () => void;
}

/** Keep navigation local to one editor. Never search by translated text or patient data. */
export function VisitNavigation({ missing, preview }: Props) {
  const { t } = useTranslation();
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState<VisitSection>('complaints');

  useEffect(() => {
    const header = nav.current?.closest('header');
    const main = header?.closest<HTMLElement>('.emr-v2-main');
    if (!header || !main) return;
    const targets = sections.map(key => ({ key, node: main.querySelector<HTMLElement>(`[data-visit-section="${key}"]`) }));
    let frame = 0;
    const refresh = () => {
      frame = 0;
      const edge = header.getBoundingClientRect().bottom + 20;
      let current: VisitSection = 'complaints';
      for (const { key, node } of targets) {
        if (node && node.getBoundingClientRect().top <= edge) current = key;
      }
      setActive(current);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(refresh); };
    const resize = () => {
      main.style.setProperty('--emr-header-height', `${header.offsetHeight}px`);
      schedule();
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    observer?.observe(header);
    observer?.observe(main);
    resize();
    window.addEventListener('scroll', schedule, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('scroll', schedule, true);
      cancelAnimationFrame(frame);
      main.style.removeProperty('--emr-header-height');
    };
  }, []);

  function jump(key: VisitSection) {
    const target = nav.current?.closest('.emr-v2-main')?.querySelector<HTMLButtonElement>(
      `[data-visit-section="${key}"] .emr-section__header`,
    );
    if (!target) return;
    if (target.getAttribute('aria-expanded') === 'false') target.click();
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start', inline: 'nearest' });
    setActive(key);
  }

  return (
    <nav ref={nav} className="emr-visit-nav" aria-label={t('emr_workspace.section_navigation')}>
      {sections.map(key => (
        <button key={key} type="button" onClick={() => jump(key)} aria-current={key === active ? 'location' : undefined}>
          {t(`emr_workspace.${key === 'anamnesis_morbi' ? 'history_short' : key}`)}
          {missing[key] && <span role="img" aria-label={t('emr_workspace.field_missing')} title={t('emr_workspace.field_missing')}> *</span>}
        </button>
      ))}
      <button type="button" onClick={preview} disabled={!preview} title={t('emr_workspace.preview')}>{t('emr_workspace.document_short')}</button>
    </nav>
  );
}

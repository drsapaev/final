import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { Menu, X } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { useTranslation } from '../../i18n/useTranslation';
import Sidebar from '../ui/macos/Sidebar';
import './PanelSidebar.css';

type Props = Pick<ComponentProps<typeof Sidebar>, 'items' | 'sections' | 'activeItem' | 'onItemClick'> & {
  compact: boolean;
};

export default function PanelSidebar({ compact, onItemClick, ...menu }: Props) {
  const { t } = useTranslation();
  const { pathname, search } = useLocation();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    setOpen(false);
  }, [compact, pathname, search]);

  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!open || !panel) return;
    const opener = trigger.current;
    panel.showModal();
    const initial = panel.querySelector<HTMLElement>('[aria-current="page"]') ?? panel.querySelector<HTMLElement>('button:not([tabindex])');
    initial?.focus();
    return () => {
      panel.close();
      opener?.focus({ preventScroll: true });
    };
  }, [open]);

  if (!compact) {
    return (
      <div className="panel-sidebar">
        <Sidebar {...menu} onItemClick={onItemClick} />
      </div>
    );
  }

  const close = () => setOpen(false);
  return (
    <div className="panel-sidebar-rail">
      <button ref={trigger} type="button" className="panel-sidebar-toggle" aria-haspopup="dialog" aria-controls={id}
        aria-expanded={open} aria-label={t('misc.sidebar_expand')} title={t('misc.sidebar_expand')}
        onClick={() => setOpen(true)}>
        <Menu aria-hidden="true" size={20} />
      </button>
      {!open && <Sidebar {...menu} onItemClick={onItemClick} collapsed collapsible={false} />}
      {/* Native top layer makes the rest of the app inert, including header and portals.
          The overlay never changes the grid tracks or shares a hit target with a menu item. */}
      <dialog id={id} ref={dialog} aria-modal="true" aria-label={t('misc.sidebar_navigation')}
        onKeyDown={event => {
          // Document hotkeys (especially dental Escape) must not change the
          // patient behind a modal menu. Keep native dialog dismissal.
          event.stopPropagation();
          if (event.key !== 'Tab') return;
          const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([tabindex])');
          const first = buttons[0];
          const last = buttons[buttons.length - 1];
          if (event.shiftKey ? event.target === first : event.target === last) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }}
        onCancel={event => { event.preventDefault(); close(); }}
        className="panel-sidebar-dialog">
        {open && <>
          <button type="button" aria-label={t('misc.sidebar_close')} tabIndex={-1}
            className="panel-sidebar-dimmer"
            onClick={close} />
          <div className="panel-sidebar-drawer">
            <button type="button" className="panel-sidebar-toggle"
              aria-label={t('misc.sidebar_close')} onClick={close}>
              <X size={20} aria-hidden="true" />
            </button>
            <Sidebar {...menu} collapsed={false} collapsible={false}
              onItemClick={item => { close(); onItemClick?.(item); }} />
          </div>
        </>}
      </dialog>
    </div>
  );
}

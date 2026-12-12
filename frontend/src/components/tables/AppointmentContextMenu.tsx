
import { useTranslation } from '../../i18n/useTranslation';
import { useEffect, useRef, useState } from 'react';
import { getBackendActionAvailability } from './appointmentsTableContracts';
import {
  getAddServiceTodayPatientId,
  getRegistrarCancelTargets,
  getRegistrarRescheduleVisitIds,
} from '../../pages/registrar/registrarHelpers';
import {
  User,
  Calendar,
  CreditCard,
  Printer,
  X,
  CheckCircle,
  Clock,

  Phone,
  Plus,
  Edit,
  Eye,
  AlertTriangle } from
'lucide-react';

const ACTION_ALIASES = {
  in_cabinet: ['in_cabinet', 'in-cabinet'],
  call: ['call', 'start_visit', 'start-visit'],
  complete: ['complete', 'complete_visit', 'complete-visit'],
  payment: ['payment', 'mark_paid', 'mark-paid'],
  print: ['print', 'print_ticket', 'print-ticket'],
};

const hasBackendAction = (
  row: Record<string, unknown> | null | undefined,
  action: string,
  flagName: string
) => {
  if (action === 'payment') {
    return getBackendActionAvailability(row, action, flagName) === true;
  }
  if (row && flagName && Object.prototype.hasOwnProperty.call(row, flagName)) {
    return Boolean(row[flagName]);
  }

  if (!Array.isArray(row?.available_actions)) {
    return false;
  }

  const actions = new Set((row?.available_actions as unknown[]).map((item: unknown) => String(item).trim().toLowerCase()));
  const aliases = ACTION_ALIASES[action as keyof typeof ACTION_ALIASES] || [action];
  return aliases.some((alias: string) => actions.has(alias));
};

interface AppointmentContextMenuProps {
  row: Record<string, unknown>;
  position: { x: number; y: number };
  onClose: () => void;
  onAction?: (itemId: string, row: Record<string, unknown>) => void;
  theme?: string;
  isDoctorView?: boolean;
}

const AppointmentContextMenu = ({
  row,
  position,
  onClose,
  onAction,
  theme = 'light',
  isDoctorView = false
}: AppointmentContextMenuProps) => {
  const { t: rawT } = useTranslation(); const t = rawT;
  const menuRef = useRef<HTMLDivElement>(null);
  const [isVisible, setIsVisible] = useState(false);

  const isDark = theme === 'dark';
  const colors = {
    bg: isDark ? 'var(--mac-text-primary)' : 'var(--mac-bg-primary)',
    border: isDark ? '#4b5563' : 'var(--mac-border)',
    text: isDark ? 'var(--mac-bg-secondary)' : 'var(--mac-text-primary)',
    textSecondary: isDark ? 'var(--mac-border)' : 'var(--mac-text-secondary)',
    hover: isDark ? 'var(--mac-text-primary)' : 'var(--mac-bg-secondary)',
    accent: 'var(--mac-accent-blue)',
    success: 'var(--mac-success)',
    warning: 'var(--mac-warning)',
    error: 'var(--mac-error)'
  };

  useEffect(() => {
    setIsVisible(true);

    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [onClose]);

  const menuItems = [
  {
    id: 'view',
    label: t('misc.acm_prosmotr'),
    icon: Eye,
    color: colors.text,
    visible: true
  },
  {
    id: 'edit',
    label: t('misc.acm_redaktirovat'),
    icon: Edit,
    color: colors.text,
    visible: true
  },
  {
    id: 'add_service_today',
    label: t('misc.acm_add_service_today'),
    icon: Plus,
    color: colors.accent,
    visible: !isDoctorView && getAddServiceTodayPatientId(row) !== null
  },
  { type: 'divider' },
  {
    id: 'in_cabinet',
    label: t('misc.acm_v_kabinet'),
    icon: User,
    color: colors.accent,
    visible: hasBackendAction(row, 'in_cabinet', 'can_start_visit')
  },
  {
    id: 'call',
    label: t('misc.acm_vyzvat'),
    icon: Clock,
    color: colors.success,
    visible: hasBackendAction(row, 'call', 'can_start_visit')
  },
  {
    id: 'complete',
    label: t('misc.acm_zavershit'),
    icon: CheckCircle,
    color: colors.success,
    visible: hasBackendAction(row, 'complete', 'can_complete')
  },
  { type: 'divider' },
  {
    id: 'payment',
    label: t('misc.acm_oplata'),
    icon: CreditCard,
    color: colors.success,
    visible: hasBackendAction(row, 'payment', 'can_mark_paid')
  },
  {
    id: 'print',
    label: t('misc.acm_pechat_talona'),
    icon: Printer,
    color: colors.accent,
    visible: hasBackendAction(row, 'print', 'can_print_ticket')
  },
  { type: 'divider' },
  {
    id: 'reschedule',
    label: t('misc.acm_perenesti'),
    icon: Calendar,
    color: colors.warning,
    visible: getRegistrarRescheduleVisitIds(row).length > 0
  },
  {
    id: 'cancel',
    label: t('misc.acm_otmenit'),
    icon: X,
    color: colors.error,
    visible: getRegistrarCancelTargets(row).length > 0
  },
  { type: 'divider' },
  {
    id: 'call_patient',
    label: t('misc.acm_pozvonit'),
    icon: Phone,
    color: colors.text,
    visible: !!row.patient_phone
  },
  { type: 'divider' },
  {
    id: 'force_majeure',
    label: t('misc.acm_fors_mazhor'),
    // UX Audit R-2.7: tooltip объясняет, что произойдёт при клике.
    // Без tooltip «Форс-мажор» — внутренний термин, неинтуитивный для регистратора.
    title: t('final.emergency_actions_title'),
    icon: AlertTriangle,
    color: colors.warning,
    visible: !isDoctorView
  },
  {
    id: 'schedule_next',
    label: t('misc.acm_naznachit_sleduyuschiy_vizit'),
    icon: Calendar,
    color: colors.accent,
    visible: !isDoctorView
  }].
  filter((item) => item.type === 'divider' || item.visible);

  // Вычисляем правильную позицию меню с учетом границ экрана
  const getAdjustedPosition = () => {
    const menuWidth = 220;
    const menuHeight = menuItems.length * 40; // примерная высота
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    let adjustedX = position.x;
    let adjustedY = position.y;

    // Проверяем, не выходит ли меню за правую границу экрана
    if (position.x + menuWidth > viewportWidth) {
      adjustedX = position.x - menuWidth;
    }

    // Проверяем, не выходит ли меню за нижнюю границу экрана
    if (position.y + menuHeight > viewportHeight) {
      adjustedY = position.y - menuHeight;
    }

    // Убеждаемся, что меню не выходит за левую и верхнюю границы
    adjustedX = Math.max(10, adjustedX);
    adjustedY = Math.max(10, adjustedY);

    return { x: adjustedX, y: adjustedY };
  };

  const adjustedPosition = getAdjustedPosition();

  const handleItemClick = (itemId: string) => {
    onAction?.(itemId, row);
    onClose?.();
  };

  return (
    <div
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 1000,
        pointerEvents: 'auto'
      }}>

      <div
        ref={menuRef}
        className="context-menu"
        style={{
          position: 'absolute',
          top: adjustedPosition.y,
          left: adjustedPosition.x,
          backgroundColor: colors.bg,
          border: `1px solid ${colors.border}`,
          borderRadius: 'var(--mac-radius-md)',
          boxShadow: 'var(--mac-shadow-lg)',
          minWidth: '180px',
          maxWidth: '220px',
          padding: 'var(--mac-spacing-2) 0',
          transform: isVisible ? 'scale(1)' : 'scale(0.95)',
          opacity: isVisible ? 1 : 0,
          transition: 'all 0.15s ease-out',
          transformOrigin: 'top left'
        }}>

        {menuItems.map((item, index) => {
          if (item.type === 'divider') {
            return (
              <div
                key={`divider-${index}`}
                style={{
                  height: '1px',
                  backgroundColor: colors.border,
                  margin: '4px 0'
                }} />);


          }

          const Icon = item.icon as React.ComponentType<{ size?: number }>;

          return (
            <button
              key={item.id ?? `item-${index}`}
              onClick={() => handleItemClick(item.id ?? '')}
              style={{
                width: '100%',
                padding: 'var(--mac-spacing-2) var(--mac-spacing-4)',
                border: 'none',
                backgroundColor: 'transparent',
                color: item.color,
                fontSize: 'var(--mac-font-size-base)',
                textAlign: 'left',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: 'var(--mac-spacing-3)',
                transition: 'background-color 0.15s ease'
              }}
              onMouseEnter={(e: React.MouseEvent<HTMLElement>) => {
                e.currentTarget.style.backgroundColor = colors.hover;
              }}
              onMouseLeave={(e: React.MouseEvent<HTMLElement>) => {
                e.currentTarget.style.backgroundColor = 'transparent';
              }}
              title={item.title}>

              {Icon ? <Icon size={16} /> : null}
              <span>{item.label}</span>
            </button>);

        })}
      </div>
    </div>);

};


export default AppointmentContextMenu;

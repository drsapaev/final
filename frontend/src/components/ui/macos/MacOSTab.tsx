import { useTranslation } from '@/i18n/useTranslation';
import type { CSSProperties, ReactNode, ComponentType, KeyboardEvent, MouseEvent as ReactMouseEvent, FocusEvent } from 'react';

type TabSize = 'sm' | 'md' | 'lg';
type TabVariant = 'default' | 'filled' | 'pills';
type TabOrientation = 'horizontal' | 'vertical';
type TabId = string | number;

interface TabIconProps {
  style?: CSSProperties;
}

interface TabDefinition {
  id: TabId;
  label: ReactNode;
  /** Track 3-1: icon accepts a component reference (e.g. lucide-react).
   * The legacy `| string` union member was a type-lie: a raw string would
   * render as an unknown DOM element; no consumer ever passed one. */
  icon?: ComponentType<TabIconProps>;
  badge?: ReactNode;
  disabled?: boolean;
}

interface MacOSTabProps {
  tabs: TabDefinition[];
  activeTab: TabId;
  onTabChange: (id: TabId) => void;
  size?: TabSize | string;
  variant?: TabVariant | string;
  orientation?: TabOrientation;
  /** Allow labels to wrap and fill the available width on compact panels. */
  fit?: boolean;
  className?: string;
  style?: CSSProperties;
  id?: string;
  labelledby?: string;
  role?: string;
}

interface TabSizeStyle extends CSSProperties {
  gap?: string;
}

interface TabVariantStyle extends CSSProperties {
  gap?: string;
}

interface TabButtonStyle extends CSSProperties {
  transition?: string;
}

const MacOSTab = ({
  tabs,
  activeTab,
  onTabChange,
  size = 'md',
  variant = 'default',
  orientation = 'horizontal',
  fit = false,
  className,
  style
}: MacOSTabProps) => {
  const { t } = useTranslation();
  void t;

  const sizeStyles: Record<TabSize, TabSizeStyle> = {
    sm: {
      padding: '6px 12px',
      fontSize: 'var(--mac-font-size-xs)',
      gap: '16px'
    },
    md: {
      padding: '8px 16px',
      fontSize: 'var(--mac-font-size-sm)',
      gap: '24px'
    },
    lg: {
      padding: '12px 20px',
      fontSize: 'var(--mac-font-size-base)',
      gap: '32px'
    }
  };

  const variantStyles: Record<TabVariant, TabVariantStyle> = {
    default: {
      borderBottom: '1px solid var(--mac-separator)',
      background: 'transparent'
    },
    filled: {
      borderBottom: 'none',
      background: 'var(--mac-bg-secondary)',
      borderRadius: 'var(--mac-radius-md)',
      padding: '4px'
    },
    pills: {
      borderBottom: 'none',
      background: 'transparent',
      gap: '8px'
    }
  };

  const currentSize = sizeStyles[size as TabSize];
  const currentVariant = variantStyles[variant as TabVariant];

  const containerStyle: CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    marginBottom: variant === 'default' ? '24px' : '0',
    ...currentVariant,
    ...style
  };

  const tabButtonStyle = (isActive: boolean): TabButtonStyle => ({
    padding: fit ? '8px clamp(4px, 1vw, 16px)' : currentSize.padding,
    border: 'none',
    borderRadius: variant === 'filled' ? 'var(--mac-radius-sm)' : variant === 'pills' ? 'var(--mac-radius-lg)' : '0',
    fontSize: currentSize.fontSize,
    fontWeight: isActive ? 'var(--mac-font-weight-semibold)' : 'var(--mac-font-weight-regular)',
    color: isActive ? 'var(--mac-accent-blue)' : 'var(--mac-text-secondary)',
    background: variant === 'filled' ? (isActive ? 'var(--mac-bg-primary)' : 'transparent') : 'transparent',
    cursor: 'pointer',
    transition: 'all var(--mac-duration-normal) var(--mac-ease)',
    display: 'flex',
    alignItems: 'center',
    outline: 'none !important',
    outlineOffset: '0',
    position: 'relative',
    whiteSpace: fit ? 'normal' : 'nowrap',
    ...(fit && { justifyContent: 'center', overflowWrap: 'anywhere', minWidth: 0 }),
    minHeight: '40px',
    boxSizing: 'border-box',
    boxShadow: 'none'
  });

  const handleTabClick = (tabId: TabId) => {
    onTabChange(tabId);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, tabId: TabId) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onTabChange(tabId);
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const previous = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
    const next = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
    if (![previous, next, 'Home', 'End'].includes(e.key)) return;
    const buttons = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(':scope > button:not(:disabled)');
    if (!buttons?.length) return;
    const index = Array.from(buttons).indexOf(e.currentTarget);
    const target = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
      : (index + (e.key === next ? 1 : -1) + buttons.length) % buttons.length;
    e.preventDefault();
    buttons[target].focus();
    buttons[target].click();
  };

  const handleMouseEnter = (e: ReactMouseEvent<HTMLButtonElement>, isActive: boolean) => {
    if (!isActive) {
      e.currentTarget.style.color = 'var(--mac-text-primary)';
      if (variant === 'filled') {
        e.currentTarget.style.background = 'var(--mac-bg-tertiary)';
      }
    }
  };

  const handleMouseLeave = (e: ReactMouseEvent<HTMLButtonElement>, isActive: boolean) => {
    if (!isActive) {
      e.currentTarget.style.color = 'var(--mac-text-secondary)';
      if (variant === 'filled') {
        e.currentTarget.style.background = 'transparent';
      }
    }
  };

  const handleFocus = (_e: FocusEvent<HTMLButtonElement>) => {
    // Ничего не делаем - убираем все эффекты фокуса
  };
  const handleBlur = (_e: FocusEvent<HTMLButtonElement>) => {
    // Ничего не делаем - убираем все эффекты фокуса
  };
  return (
    <div className={className} style={containerStyle}>
      {/* AXE-EXP-5: the tablist ARIA role on the direct parent of the
          role="tab" buttons — previously the buttons lived in a plain flex
          div, which fails axe aria-required-parent (a tab must be contained
          by a tablist; flagged on cashier/admin-users/admin-family
          surfaces). */}
      <div style={{ display: 'flex', gap: fit ? 4 : currentVariant.gap || currentSize.gap }} role="tablist" aria-orientation={orientation}>
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          const IconComponent = tab.icon;

          return (
            <button
              key={tab.id}
              type="button"
              disabled={tab.disabled}
              className="mac-tab-button"
              onClick={() => handleTabClick(tab.id)}
              onKeyDown={(e) => handleKeyDown(e, tab.id)}
              onMouseEnter={(e) => handleMouseEnter(e, isActive)}
              onMouseLeave={(e) => handleMouseLeave(e, isActive)}
              onFocus={handleFocus}
              onBlur={handleBlur}
              style={tabButtonStyle(isActive)}
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}>

              {IconComponent &&
              <IconComponent
                style={{
                  width: size === 'sm' ? '14px' : size === 'md' ? '16px' : '18px',
                  height: size === 'sm' ? '14px' : size === 'md' ? '16px' : '18px',
                  marginRight: '8px',
                  color: 'inherit'
                }} />

              }
              {tab.label}
              {tab.badge &&
              <span style={{
                marginLeft: '8px',
                padding: '2px 6px',
                borderRadius: 'var(--mac-radius-sm)',
                fontSize: 'var(--mac-font-size-xs)',
                fontWeight: 'var(--mac-font-weight-medium)',
                // AXE-EXP-3: white ink on the base accent was 4.01:1 — the
                // CC-2 strong token (5.42:1) carries it (same mac-badge
                // white-ink-fill class as Badge.tsx variants).
                background: 'var(--mac-accent-blue-strong, var(--mac-accent-blue))',
                color: 'white',
                minWidth: '18px',
                textAlign: 'center'
              }}>
                  {tab.badge}
                </span>
              }
              {isActive && variant === 'default' &&
              <div style={{
                position: 'absolute',
                bottom: '0',
                left: '0',
                right: '0',
                height: '3px',
                backgroundColor: 'var(--mac-accent-blue)',
                borderRadius: '2px 2px 0 0'
              }} />
              }
            </button>);

        })}
      </div>
      {variant === 'default' &&
      <div style={{
        borderBottom: '1px solid var(--mac-border)',
        marginTop: '0px'
      }} />
      }
    </div>);

};



export default MacOSTab;

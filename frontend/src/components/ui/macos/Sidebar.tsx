import React, { useState, type ReactNode, type CSSProperties, type MouseEvent, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useTheme } from '@/contexts/ThemeContext';
import Button from './Button';
import { useTranslation } from '@/i18n/useTranslation';

type SidebarVariant = 'default' | 'compact' | 'inset';

export interface SidebarItemData {
  id: string;
  to?: string;
  /** PR-UI-19 (C-6): i18n keys (nav.*) — resolved here via useTranslation. */
  labelKey?: string;
  badgeKey?: string;
  tooltipKey?: string;
  ariaLabelKey?: string;
  /** Fallback text (e.g. route title) when labelKey absent/missing. */
  label?: ReactNode;
  icon?: LucideIcon;
  badge?: ReactNode;
  tooltip?: string;
  title?: string;
  ariaLabel?: string;
}

interface SidebarSectionData {
  /** PR-UI-19 (C-6): i18n key for the section heading, resolved here. */
  titleKey?: string;
  title?: string;
  items?: SidebarItemData[];
}

interface SidebarProps extends Omit<React.HTMLAttributes<HTMLElement>, 'children' | 'style'> {
  items?: SidebarItemData[];
  sections?: SidebarSectionData[] | null;
  activeItem?: string;
  onItemClick?: (item: SidebarItemData) => void;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  header?: ReactNode;
  footer?: ReactNode;
  variant?: SidebarVariant;
  className?: string;
  style?: CSSProperties;
}

interface SidebarItemProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'style' | 'onClick'> {
  icon?: LucideIcon;
  label: ReactNode;
  badge?: ReactNode;
  active?: boolean;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  className?: string;
  style?: CSSProperties;
}

interface SidebarSectionProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children' | 'style' | 'title'> {
  title?: ReactNode;
  children?: ReactNode;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  className?: string;
  style?: CSSProperties;
}

interface SidebarStyle extends CSSProperties {
  transition?: string;
  WebkitBackdropFilter?: string;
}

/**
 * macOS-style Sidebar Component
 * Implements Apple's Human Interface Guidelines for sidebar navigation
 */
const Sidebar = React.forwardRef<HTMLElement, SidebarProps>(({
  items = [],
  sections = null,
  activeItem,
  onItemClick,
  collapsible = true,
  defaultCollapsed = false,
  collapsed,
  onCollapsedChange,
  header,
  footer,
  variant = 'default',
  className = '',
  style = {},
  ...props
}, ref) => {
  useTheme();
  const { t } = useTranslation();
  const sidebarId = React.useId();
  const navId = sidebarId + '-nav';
  const navRef = React.useRef<HTMLElement>(null);
  void variant;
  const [internalCollapsed, setInternalCollapsed] = useLocalStorage('mac-sidebar-collapsed', defaultCollapsed);
  const isControlled = typeof collapsed === 'boolean';
  const isCollapsed = isControlled ? (collapsed as boolean) : internalCollapsed;
  // Scroll only the navigation. scrollIntoView would also move the patient workspace.
  React.useLayoutEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector('[aria-current="page"]');
    if (!nav || !current) return;
    const bounds = nav.getBoundingClientRect();
    const button = current.getBoundingClientRect();
    if (button.top < bounds.top) nav.scrollTop += button.top - bounds.top - 8;
    else if (button.bottom > bounds.bottom) nav.scrollTop += button.bottom - bounds.bottom + 8;
  }, [activeItem, isCollapsed, sections?.length]);

  const toggleLabel = t(isCollapsed ? 'misc.sidebar_expand' : 'misc.sidebar_collapse');

  const setCollapsed = (nextCollapsed: boolean) => {
    if (!isControlled) {
      setInternalCollapsed(nextCollapsed);
    }
    onCollapsedChange?.(nextCollapsed);
  };

  const sidebarStyles: SidebarStyle = {
    width: isCollapsed ? '72px' : '280px',
    minHeight: 0,
    height: '100%',
    maxWidth: '100%',
    padding: 0,
    boxSizing: 'border-box',
    background: 'var(--mac-gradient-sidebar)',
    borderRight: '1px solid var(--mac-separator)',
    borderRadius: 'var(--mac-radius-lg)',
    boxShadow: 'var(--mac-shadow-md)',
    display: 'flex',
    flexDirection: 'column',
    transition: 'background-color var(--mac-duration-normal) var(--mac-ease)',
    position: 'relative',
    ...style
  };

  const headerStyles: CSSProperties = {
    padding: '8px 12px',
    borderBottom: '1px solid var(--mac-separator)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: isCollapsed ? 'center' : 'space-between',
    minHeight: '60px'
  };

  const navStyles: CSSProperties = {
    flex: 1,
    minHeight: 0,
    overscrollBehavior: 'contain',
    padding: isCollapsed ? '8px 6px' : '8px 12px',
    scrollbarWidth: 'thin',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    overflowY: 'auto'
  };

  const footerStyles: CSSProperties = {
    padding: isCollapsed ? '8px' : '16px 12px',
    borderTop: '1px solid var(--mac-separator)',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px'
  };

  const toggleCollapsed = () => {
    if (collapsible) {
      setCollapsed(!isCollapsed);
    }
  };

  return (
    <aside
      ref={ref}
      className={`mac-sidebar ${isCollapsed ? 'mac-sidebar--collapsed' : ''} ${className}`}
      style={sidebarStyles}
      {...props}>

      {(header || collapsible) && (
        <div className="mac-sidebar-header" style={headerStyles}>
          {header && !isCollapsed && <div className="mac-sidebar-header-content">{header}</div>}
          {collapsible && (
            <Button
              variant="ghost"
              size="small"
              aria-label={toggleLabel}
              aria-controls={navId}
              aria-expanded={!isCollapsed}
              onClick={toggleCollapsed}
              style={{
                width: '44px', height: '44px', padding: 0, borderRadius: 'var(--mac-radius-sm)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: 'var(--mac-text-primary)',
              }}
            >
              {isCollapsed
                ? <ChevronRight size={18} aria-hidden="true" />
                : <ChevronLeft size={18} aria-hidden="true" />}
            </Button>
          )}
        </div>
      )}

      {/* Navigation Items */}
      <nav ref={navRef} id={navId} aria-label={t('misc.sidebar_navigation')} className="mac-sidebar-nav" style={navStyles}>
        {(() => {
          // P-010 fix: helper to render a single sidebar item button.
          const renderItem = (item: SidebarItemData) => {
            const isActive = activeItem === item.id;
            // PR-UI-19 (C-6): resolve nav labels through i18n HERE. Sidebar is the
            // menu must react to language changes independently of the route, so
            // translating inside routeSelectors would freeze the previous
            // language until an unrelated rerender. Missing key in every locale
            // falls back to the item's fallback label (or the key itself).
            const displayLabel: ReactNode = item.labelKey
              ? t(item.labelKey, {
                  defaultValue: typeof item.label === 'string' ? item.label : item.labelKey,
                })
              : item.label;
            // PR-UI-19 (C-6, Codex round 1): badge/tooltip/ariaLabel follow the
            // active language too (AI safety disclaimer et al.), with the raw
            // values kept as fallbacks so nothing breaks on a missing key.
            const displayBadge = item.badgeKey
              ? t(item.badgeKey, { defaultValue: typeof item.badge === 'string' ? item.badge : item.badgeKey })
              : item.badge;
            const displayTooltip = item.tooltipKey
              ? t(item.tooltipKey, { defaultValue: item.tooltip })
              : item.tooltip;
            const displayAriaLabel = item.ariaLabelKey
              ? t(item.ariaLabelKey, { defaultValue: item.ariaLabel })
              : item.ariaLabel;
            const itemAriaLabel = (displayAriaLabel || displayTooltip || displayLabel) as string;
            // Keep the visible AI navigation label and safety badge in the
            // accessible name; the full safety warning is its description.
            const aiDisclaimerName = item.ariaLabelKey === 'nav.ai_disclaimer_aria' &&
              typeof displayLabel === 'string' && typeof displayAriaLabel === 'string';
            const aiDisclaimerId = aiDisclaimerName ? `${sidebarId}-${item.id}-ai-description` : undefined;
            const itemTitle = (displayTooltip || item.title || (isCollapsed ? (displayLabel as string) : undefined)) as string | undefined;
            const stacked = aiDisclaimerName && !isCollapsed;
            const itemStyles: CSSProperties = {
              display: stacked ? 'grid' : 'flex',
              gridTemplateColumns: stacked ? '20px minmax(0, 1fr)' : undefined,
              flexShrink: 0,
              minHeight: '44px',
              alignItems: 'center',
              padding: isCollapsed ? '10px' : '7px 10px',
              borderRadius: 'var(--mac-radius-md, 6px)',
              // Sprint 8: macOS Finder-style active state — accent bg, no border, subtle
              background: isActive ? 'var(--mac-nav-item-active)' : 'transparent',
              // CC-1: active ink was var(--mac-accent) — blue-on-blue (1.0:1) against
              // the solid --mac-nav-item-active !important background from the
              // embedded style block below; invisible in light and (after the
              // visibility-fix decommission) dark. The canonical pair token is
              // --mac-nav-item-active-text (= --mac-text-on-accent, white), the
              // same one SidebarItem already uses.
              color: isActive ? 'var(--mac-nav-item-active-text)' : 'var(--mac-text-primary)',
              textDecoration: 'none',
              fontSize: 'var(--mac-font-size-base, 13px)',
              fontWeight: isActive ? 'var(--mac-font-weight-semibold, 600)' : 'var(--mac-font-weight-regular, 400)',
              fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif',
              cursor: 'pointer',
              transition: 'background-color var(--mac-duration-fast, 0.15s) var(--mac-ease, ease), color var(--mac-duration-fast, 0.15s) var(--mac-ease, ease)',
              border: 'none',
              width: '100%',
              justifyContent: isCollapsed ? 'center' : 'flex-start',
              gap: isCollapsed ? '0' : stacked ? '3px 8px' : '8px',
              boxShadow: 'none',
              margin: '1px 0',
            };

            const handleItemClick = () => {
              if (onItemClick) {
                onItemClick(item);
              }
            };

            // Track 3-1: item.icon is now a LucideIcon component reference.
            const ItemIcon = item.icon;

            return (
              <button
                key={item.id}
                aria-label={aiDisclaimerName ? (isCollapsed ? displayLabel as string : undefined) : itemAriaLabel}
                aria-describedby={aiDisclaimerId}
                aria-current={isActive ? 'page' : undefined}
                className={`mac-sidebar-item ${isActive ? 'mac-sidebar-item--active' : ''}`}
                style={itemStyles}
                onClick={handleItemClick}
                title={itemTitle}>

                {ItemIcon &&
                <ItemIcon
                  size={20}
                  aria-hidden="true"
                  style={{
                    flexShrink: 0,
                    gridRow: stacked ? '1 / 3' : undefined,
                    // Sprint 8: active icon = accent color, inactive = secondary
                    // CC-1: active icon mirrors the label fix — nav-item-active-text
                    // on the solid active background (was var(--mac-accent), 1.0:1).
                    color: isActive ? 'var(--mac-nav-item-active-text)' : 'var(--mac-text-secondary)',
                    opacity: isActive ? 1 : 0.85,
                  }} />

                }

                {!isCollapsed &&
                <span style={{
                  flex: 1,
                  textAlign: 'left',
                  minWidth: 0,
                  whiteSpace: 'normal',
                  overflowWrap: 'anywhere',
                  color: isActive ? 'var(--mac-nav-item-active-text)' : 'var(--mac-text-primary)'
                }}>
                    {displayLabel}
                  </span>
                }

                {aiDisclaimerName && !isCollapsed && displayBadge && ' '}
                {!isCollapsed && displayBadge &&
                <span style={{
                  gridColumn: stacked ? '2' : undefined,
                  justifySelf: 'start',
                  whiteSpace: 'normal',
                  overflowWrap: 'anywhere',
                  backgroundColor: isActive ? 'transparent' : 'var(--mac-bg-tertiary)',
                  // AXE-EXP-2: inactive badge ink — secondary was 3.95:1 on
                  // the tertiary surface in dark; on-tertiary ink passes both
                  // themes (5.71:1 light / 6.74:1 dark).
                  color: isActive ? 'var(--mac-nav-item-active-text)' : 'var(--mac-text-on-tertiary)',
                  fontSize: 'var(--mac-font-size-xs, 11px)',
                  fontWeight: 'var(--mac-font-weight-semibold, 600)',
                  padding: '2px 7px',
                  borderRadius: 'var(--mac-radius-sm, 4px)',
                  minWidth: '18px',
                  textAlign: 'center'
                }}>
                    {displayBadge}
                  </span>
                }
                {aiDisclaimerId && <span id={aiDisclaimerId} hidden>{displayAriaLabel}</span>}
              </button>);
          };

          // Sprint 8: Section header base style — macOS native: uppercase, muted
          const sectionHeaderBaseStyle: CSSProperties = {
            padding: '16px 12px 6px 12px',
            fontSize: 'var(--mac-font-size-xs, 11px)',
            fontWeight: 'var(--mac-font-weight-semibold, 600)',
            textTransform: 'uppercase',
            letterSpacing: '0.5px',
            color: 'var(--mac-text-secondary)',
            overflowWrap: 'anywhere',
          };

          // If sections provided AND sidebar is expanded (not collapsed),
          // render grouped with macOS-native visual separators between sections.
          if (Array.isArray(sections) && sections.length > 0 && !isCollapsed) {
            return sections.map((section, sectionIdx) => {
              const sectionTitle: ReactNode = section.titleKey
                ? t(section.titleKey, { defaultValue: section.title })
                : section.title;
              return (
              <div key={`section-${sectionIdx}-${section.titleKey || section.title || ''}`} style={{ marginBottom: '2px' }}>
                {sectionTitle && (
                  <div
                    style={{
                      ...sectionHeaderBaseStyle,
                      borderTop: sectionIdx > 0 ? '1px solid var(--mac-separator, var(--mac-border))' : 'none',
                      marginTop: sectionIdx > 0 ? '8px' : '0',
                    }}
                    role="heading"
                    aria-level={3}
                    className="mac-sidebar-section-header">
                    {sectionTitle}
                  </div>
                )}
                {(section.items || []).map(renderItem)}
              </div>
              );
            });
          }
          // Flat fallback (original behavior)
          return items.map(renderItem);
        })()}

      </nav>

      {/* Footer */}
      {footer &&
      <div className="mac-sidebar-footer" style={footerStyles}>
          {!isCollapsed && footer}
        </div>
      }

      <style>{`
        .mac-sidebar-nav::-webkit-scrollbar {
          width: 6px;
        }

        .mac-sidebar-nav::-webkit-scrollbar-track {
          background: transparent;
        }

        .mac-sidebar-nav::-webkit-scrollbar-thumb {
          background: var(--mac-border);
          border-radius: 3px;
        }

        /* PR-49: Firefox scrollbar styling (was webkit-only) */
        .mac-sidebar-nav {
          scrollbar-width: thin;
          scrollbar-color: var(--mac-border) transparent;
        }

        .mac-sidebar-nav::-webkit-scrollbar-thumb:hover {
          background: var(--mac-text-tertiary);
        }

        .mac-sidebar-item:hover {
          background: ${isCollapsed ? 'transparent' : 'var(--mac-bg-secondary)'} !important;
        }

        .mac-sidebar-item:hover .mac-icon {
          color: var(--mac-text-primary) !important;
        }

        .mac-sidebar-item--active:hover {
          background: var(--mac-nav-item-active) !important;
        }

        /* PR-49: fixed orphan CSS — was missing selector, browser silently discarded */
        .mac-sidebar-item--active {
          background: var(--mac-nav-item-active) !important;
          border-color: var(--mac-nav-item-active-border) !important;
        }

        /* Dark mode adjustments */
        @media (prefers-color-scheme: dark) {
          .mac-sidebar {
            background-color: var(--mac-bg-tertiary);
            border-color: var(--mac-separator);
          }
        }

        /* High contrast mode */
        @media (prefers-contrast: high) {
          .mac-sidebar {
            border-width: 2px;
          }

          .mac-sidebar-item {
            border: 1px solid transparent;
          }

          .mac-sidebar-item--active {
            border-color: var(--mac-accent-blue);
          }
        }

        /* Reduced motion */
        @media (prefers-reduced-motion: reduce) {
          .mac-sidebar,
          .mac-sidebar-item {
            transition: none !important;
          }
        }
      `}</style>
    </aside>);

});

Sidebar.displayName = 'macOS Sidebar';

/**
 * Sidebar Item Component
 */
export const SidebarItem = React.forwardRef<HTMLButtonElement, SidebarItemProps>(({
  icon: ItemIcon,
  label,
  badge,
  active = false,
  onClick,
  className = '',
  style = {},
  ...props
}, ref) => {
  return (
    <button
      ref={ref}
      aria-label={typeof label === 'string' ? label : undefined}
      className={`mac-sidebar-item ${active ? 'mac-sidebar-item--active' : ''} ${className}`}
      style={{
        display: 'flex',
        alignItems: 'center',
        padding: '8px 12px',
        borderRadius: '4px', // Все 4 угла скруглены 4px
        background: active ? 'var(--mac-nav-item-active)' : 'var(--mac-nav-item-bg)',
        color: active ? 'var(--mac-nav-item-active-text)' : 'var(--mac-text-primary)',
        textDecoration: 'none',
        fontSize: '13px',
        fontWeight: active ? '600' : '400',
        fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif',
        cursor: 'pointer',
        transition: 'all 0.2s cubic-bezier(0.2, 0.8, 0.2, 1)',
        border: active ? '1px solid var(--mac-nav-item-active-border)' : '1px solid var(--mac-border)',
        width: '100%',
        justifyContent: 'flex-start',
        gap: '8px',
        ...style
      }}
      onClick={onClick}
      {...props}>

      {ItemIcon &&
      <ItemIcon
        size={20}
        aria-hidden="true"
        style={{
          color: active ? 'var(--mac-nav-item-active-text)' : 'var(--mac-text-primary)'
        }} />

      }

      <span style={{
        flex: 1,
        textAlign: 'left',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis'
      }}>
        {label}
      </span>

      {badge &&
      <span style={{
        backgroundColor: active ? 'rgba(255, 255, 255, 0.16)' : 'var(--mac-bg-secondary)',
        color: active ? 'var(--mac-nav-item-active-text)' : 'var(--mac-text-primary)',
        fontSize: '11px',
        fontWeight: '600',
        padding: '2px 6px',
        borderRadius: '10px',
        minWidth: '18px',
        textAlign: 'center'
      }}>
          {badge}
        </span>
      }
    </button>);

});

SidebarItem.displayName = 'macOS Sidebar Item';

/**
 * Sidebar Section Component
 */
export const SidebarSection = React.forwardRef<HTMLDivElement, SidebarSectionProps>(({
  title,
  children,
  collapsible = false,
  defaultCollapsed = false,
  className = '',
  style = {},
  ...props
}, ref) => {
  const [isCollapsed, setIsCollapsed] = useState<boolean>(defaultCollapsed);

  const sectionStyles: CSSProperties = {
    marginBottom: '16px',
    ...style
  };

  const headerStyles: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '0 12px',
    marginBottom: '8px',
    cursor: collapsible ? 'pointer' : 'default'
  };

  const contentStyles: SidebarStyle = {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    overflow: 'hidden',
    transition: 'all 0.2s cubic-bezier(0.2, 0.8, 0.2, 1)',
    maxHeight: isCollapsed ? '0' : 'none',
    opacity: isCollapsed ? 0 : 1
  };

  const handleToggle = () => {
    if (collapsible) {
      setIsCollapsed(!isCollapsed);
    }
  };
  const handleToggleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handleToggle();
    }
  };

  return (
    <div
      ref={ref}
      className={`mac-sidebar-section ${className}`}
      style={sectionStyles}
      {...props}>

      {title && collapsible &&
      <div
        className="mac-sidebar-section-header"
        style={headerStyles}
        onClick={handleToggle}
        onKeyDown={handleToggleKeyDown}
        role="button"
        tabIndex={0}>

          <span style={{
          fontSize: '11px',
          fontWeight: '600',
          color: 'var(--mac-text-tertiary)',
          textTransform: 'uppercase',
          letterSpacing: '0.05em',
          fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif'
        }}>
            {title}
          </span>

          {isCollapsed
            ? <ChevronRight size={16} aria-hidden="true" style={{
                color: 'var(--mac-text-tertiary)',
                transition: 'transform 0.2s cubic-bezier(0.2, 0.8, 0.2, 1)',
                transform: 'rotate(0deg)'
              }} />
            : <ChevronDown size={16} aria-hidden="true" style={{
                color: 'var(--mac-text-tertiary)',
                transition: 'transform 0.2s cubic-bezier(0.2, 0.8, 0.2, 1)',
                transform: 'rotate(0deg)'
              }} />}
        </div>
      }
      {title && !collapsible &&
      <div
        className="mac-sidebar-section-header"
        style={headerStyles}>

          <span style={{
          fontSize: '11px',
          fontWeight: '600',
          color: 'var(--mac-text-tertiary)',
          textTransform: 'uppercase',
          letterSpacing: '0.05em',
          fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif'
        }}>
            {title}
          </span>

        </div>
      }

      <div
        className="mac-sidebar-section-content"
        style={contentStyles}>

        {children}
      </div>
    </div>);

});

SidebarSection.displayName = 'macOS Sidebar Section';




export default Sidebar;

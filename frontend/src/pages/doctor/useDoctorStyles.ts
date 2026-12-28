import type { CSSProperties } from 'react';

import { useBreakpoint } from '../../hooks/useEnhancedMediaQuery';
import { useTheme } from '../../contexts/ThemeContext';

/**
 * PR-UI-15-2: the DoctorPanel style objects + resolved theme colors,
 * extracted verbatim from pages/DoctorPanel.tsx (registrar/cashier
 * decomposition precedent). One hook so the slim orchestrator and the
 * ./doctor/views/* components share the exact same computed styles.
 */
export function useDoctorStyles() {
  const { isMobile } = useBreakpoint();

  const {
    getColor,
    getSpacing,
    getShadow
  } = useTheme();

  // Цвета и стили
  const primaryColor = getColor('primary', 500);
  const panelSurface = 'var(--mac-card-bg)';
  const panelBorder = 'var(--mac-card-border)';
  // Используем централизованные функции темизации вместо прямых designTokens

  const pageStyle: CSSProperties = {
    minWidth: 0,
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif',
    fontSize: isMobile ? 'var(--mac-font-size-sm)' : 'var(--mac-font-size-base)',
    lineHeight: '1.5',
    color: 'var(--mac-text-primary)',
    transition: 'background var(--mac-duration-normal) var(--mac-ease)'
  };

  const contentStyle: CSSProperties = {
    boxSizing: 'border-box',
    padding: isMobile ? getSpacing('sm') : getSpacing('lg'),
    maxWidth: '1400px',
    marginInline: 'auto',
  };

  const patientsTableStyle: CSSProperties = {
    background: panelSurface,
    borderRadius: 'var(--mac-radius-xl)',
    overflow: 'hidden',
    boxShadow: getShadow('lg'),
    border: `1px solid ${panelBorder}`
  };

  const tableHeaderStyle: CSSProperties = {
    background: 'linear-gradient(135deg, color-mix(in srgb, var(--mac-bg-secondary), white 8%) 0%, color-mix(in srgb, var(--mac-bg-secondary), transparent 10%) 100%)',
    padding: getSpacing('lg'),
    borderBottom: '1px solid var(--mac-separator)'
  };

  const tableStyle: CSSProperties = {
    width: '100%',
    borderCollapse: 'collapse'
  };

  // Phase 3: thStyle/tdStyle constants removed — replaced by .doctor-th / .doctor-td CSS classes.
  // The CSS classes use var(--mac-*) tokens directly, eliminating the need for JS-side
  // getSpacing/getColor/getFontSize calls that produced the same values.

  return {
    isMobile,
    primaryColor,
    getColor,
    pageStyle,
    contentStyle,
    patientsTableStyle,
    tableHeaderStyle,
    tableStyle,
  };
}

export type DoctorStyles = ReturnType<typeof useDoctorStyles>;

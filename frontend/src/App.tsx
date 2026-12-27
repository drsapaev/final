import { useTranslation } from './i18n/useTranslation';
import { lazy, Suspense, useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ToastContainer } from 'react-toastify';
import { SpeedInsights } from '@vercel/speed-insights/react';
import { AppProviders } from './providers/AppProviders';
import { ThemeProvider, useTheme } from './contexts/ThemeContext';
import './styles/theme.css';
import './styles/dark-theme-visibility-fix.css';
import './styles/global-fixes.css';
import './design-system/tokens.css';
import './styles/macos.css';
import './styles/header-new.css';
import 'react-toastify/dist/ReactToastify.css';
import { bootstrapStoredColorScheme } from './theme/colorScheme';
import {
  Sidebar,
} from './components/ui/macos';
import HeaderNew from './components/layout/HeaderNew';
// PR 3351 (review round 2, P1): route-level dirty guard для /lab — общий
// реестр источников + диалог + sentinel против browser Back.
import { LabDirtyGuardProvider, useGuardedLabNavigate } from './components/laboratory/LabDirtyGuardContext';
// SW-05 fix: global command palette (Cmd+K)
import { CommandPalette, type CommandProfile } from './components/common/CommandPalette';
import GlobalNotificationCenter from './components/notifications/GlobalNotificationCenter';
import Health from './pages/Health';
import PublicSiteAppRoute from './PublicSiteAppRoute';
import LoginFormStyled from './components/auth/LoginFormStyled';
import Setup from './pages/Setup';
import { useSetupStatus } from './hooks/useSetupStatus';
import { useBreakpoint } from './hooks/useEnhancedMediaQuery';
import auth from './stores/auth';
import ResetPasswordPage from './pages/ResetPasswordPage';
import { ROUTE_REGISTRY } from './routing/routeRegistry';
import { ForbiddenPage, LegacyRouteRedirect, NotFoundPage, RouteAccessBoundary, UnauthorizedPage, resolveSetupRedirect } from './routing/routeGuards';
import { getRouteChromeState, type RouteProfile } from './routing/routeSelectors';
import { sanitizeSpeedInsightsEvent } from './utils/speedInsightsPrivacy';
import { clearPendingPublicBookingSelection } from './api/publicBooking';

bootstrapStoredColorScheme();

const beforeSendSpeedInsights = (event: Record<string, unknown>) => sanitizeSpeedInsightsEvent(event, ROUTE_REGISTRY);

const CashierPanel = lazy(() => import('./pages/CashierPanel'));
const Settings = lazy(() => import('./pages/Settings'));
const Audit = lazy(() => import('./pages/Audit'));
const Scheduler = lazy(() => import('./pages/Scheduler'));
const Appointments = lazy(() => import('./pages/Appointments'));
const RegistrarPanel = lazy(() => import('./pages/RegistrarPanel'));
const DoctorPanel = lazy(() => import('./pages/DoctorPanel'));
const CardiologistPanelUnified = lazy(() => import('./pages/CardiologistPanelUnified'));
const DermatologistPanelUnified = lazy(() => import('./pages/DermatologistPanelUnified'));
const DentistPanelUnified = lazy(() => import('./pages/DentistPanelUnified'));
const LabPanel = lazy(() => import('./pages/LabPanel'));
const UserSelect = lazy(() => import('./pages/UserSelect'));
const Search = lazy(() => import('./pages/Search'));
const QueueJoin = lazy(() => import('./pages/QueueJoin'));
const ConfirmVisitPage = lazy(() => import('./pages/ConfirmVisitPage'));
const PatientPanel = lazy(() => import('./pages/PatientPanel'));
const DisplayBoardUnified = lazy(() => import('./pages/DisplayBoardUnified'));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage'));
const CSSTestPage = lazy(() => import('./pages/CSSTestPage'));
const PaymentSuccess = lazy(() => import('./pages/PaymentSuccess'));
const PaymentCancel = lazy(() => import('./pages/PaymentCancel'));
const PaymentTest = lazy(() => import('./pages/PaymentTest'));
const MacOSDemoPage = lazy(() => import('./pages/MacOSDemoPage'));
const ChangePasswordRequired = lazy(() => import('./pages/auth/ChangePasswordRequired'));
const PatientLoginPage = lazy(() => import('./pages/auth/PatientLoginPage'));
const VerifyEmailPage = lazy(() => import('./pages/auth/VerifyEmailPage'));
const PatientActivatePage = lazy(() => import('./pages/auth/PatientActivatePage'));
const PatientBookingPage = lazy(() => import('./pages/PatientBookingPage'));
const PatientPickupView = lazy(() => import('./pages/PatientPickupView'));
const UserProfile = lazy(() => import('./pages/UserProfile'));
const NurseTabletPage = lazy(() => import('./pages/nurse/NurseTabletPage'));
// SW-01 fix: removed ButtonShowcase (dead code, components/buttons/ deleted)
const TelegramManager = lazy(() => import('./components/TelegramManager'));
const TelegramMiniAppPatientShell = lazy(() => import('./pages/TelegramMiniAppPatientShell'));
const TelegramSettings = lazy(() => import('./components/admin/TelegramSettings'));
const AISettings = lazy(() => import('./components/admin/AISettings'));
const PhoneVerificationManager = lazy(() => import('./components/admin/PhoneVerificationManager'));
const ActivationSystem = lazy(() => import('./components/admin/ActivationSystem'));
const AdminDashboard = lazy(() => import('./components/admin/AdminDashboard'));
const ClinicManagement = lazy(() => import('./components/admin/ClinicManagement'));
const QueueCabinetManagement = lazy(() => import('./components/admin/QueueCabinetManagement'));
const AdminDoctors = lazy(() => import('./components/admin/AdminDoctors'));
const PublicSiteMediaManager = lazy(() => import('./components/admin/PublicSiteMediaManager'));
const PublicBookingRequestsManager = lazy(() => import('./components/admin/PublicBookingRequestsManager'));
const AdminPatients = lazy(() => import('./components/admin/AdminPatients'));
const AdminAppointments = lazy(() => import('./components/admin/AdminAppointments'));
const AdminServices = lazy(() => import('./components/admin/AdminServices'));
const AdminSetupDirections = lazy(() => import('./components/admin/AdminSetupDirections'));
const UnifiedFinance = lazy(() => import('./components/admin/UnifiedFinance'));
const UnifiedSettings = lazy(() => import('./components/admin/UnifiedSettings'));
const SystemManagement = lazy(() => import('./components/admin/SystemManagement'));
const CloudPrintingManager = lazy(() => import('./components/admin/CloudPrintingManager'));
const MedicalEquipmentManager = lazy(() => import('./components/admin/MedicalEquipmentManager'));
const WebhookManager = lazy(() => import('./components/admin/WebhookManager'));
const GraphQLExplorer = lazy(() => import('./components/admin/GraphQLExplorer'));
const UnifiedReports = lazy(() => import('./components/admin/UnifiedReports'));
const UnifiedNotifications = lazy(() => import('./components/admin/UnifiedNotifications'));
const UnifiedIntegrations = lazy(() => import('./components/admin/UnifiedIntegrations'));
const EmailSMSManager = lazy(() => import('./components/notifications/EmailSMSManager'));
const FileManager = lazy(() => import('./components/files/FileManager'));
const UnifiedUserManagement = lazy(() => import('./components/admin/UnifiedUserManagement'));
const AllFreeApproval = lazy(() => import('./components/admin/AllFreeApproval'));
const IntegrationDemo = lazy(() => import('./components/integration/IntegrationDemo'));

const ROUTE_COMPONENTS = {
  PublicSiteAppRoute,
  ResetPasswordPage,
  LoginFormStyled,
  ChangePasswordRequired,
  PatientLoginPage,
  VerifyEmailPage,
  PatientActivatePage,
  PatientBookingPage,
  Health,
  QueueJoin,
  ConfirmVisitPage,
  PaymentSuccess,
  PaymentCancel,
  DisplayBoardUnified,
  Setup,
  AnalyticsPage,
  Settings,
  Audit,
  TelegramManager,
  EmailSMSManager,
  UnifiedUserManagement,
  AllFreeApproval,
  FileManager,
  UserSelect,
  RegistrarPanel,
  DoctorPanel,
  CashierPanel,
  LabPanel,
  PatientPanel,
  CardiologistPanelUnified,
  DermatologistPanelUnified,
  DentistPanelUnified,
  Scheduler,
  Appointments,
  Search,
  UserProfile,
  NurseTabletPage,
  PatientPickupView,
  MacOSDemoPage,
  IntegrationDemo,
  PaymentTest,
  CSSTestPage,
  // SW-01: ButtonShowcase removed (dead code)
  TelegramMiniAppPatientShell,
  TelegramSettings,
  AISettings,
  PhoneVerificationManager,
  ActivationSystem,
  AdminDashboard,
  ClinicManagement,
  QueueCabinetManagement,
  AdminDoctors,
  PublicSiteMediaManager,
  PublicBookingRequestsManager,
  AdminPatients,
  AdminAppointments,
  AdminServices,
  AdminSetupDirections,
  UnifiedFinance,
  UnifiedSettings,
  SystemManagement,
  CloudPrintingManager,
  MedicalEquipmentManager,
  WebhookManager,
  GraphQLExplorer,
  UnifiedReports,
  UnifiedNotifications,
  UnifiedIntegrations,
  UnauthorizedPage,
  ForbiddenPage,
  NotFoundPage,
};

function LoadingScreen() {
  return (
    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh', fontSize: 'var(--mac-font-size-xl)' }}>
      Загрузка...
    </div>
  );
}

function AppShell({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  // PR 3351: guarded navigate — sidebar и Command Palette уходят с /lab
  // через dirty-guard при несохранённых черновиках.
  const navigate = useGuardedLabNavigate();
  const { theme } = useTheme();
  const { isMobile } = useBreakpoint();
  const [authState, setAuthState] = useState(() => auth.getState());
  const chrome = getRouteChromeState(location.pathname, location.search, authState.profile as unknown as RouteProfile) as unknown as Record<string, unknown> & {
    sidebarItems?: unknown[]; sidebarSections?: unknown[]; activeSidebarItem?: string;
    hideHeader?: boolean; hideSidebar?: boolean; route?: { id?: string; component?: string };
    sidebarPreset?: { navigation?: string; queryParam?: string };
  };
  const compactSidebar = isMobile && !chrome.hideSidebar;

  // P-018 fix: allow mobile users to expand the sidebar via a hamburger toggle.
  // Previously App.jsx:225 set collapsible={!compactSidebar} which hard-disabled
  // expand on mobile — leaving users to tap icons with no visible labels.
  // mobileSidebarExpanded now lets the user toggle the sidebar open/closed on
  // narrow viewports; auto-collapse on route change for predictability.
  const { t: translateChrome } = useTranslation();
  const [mobileSidebarExpanded, setMobileSidebarExpanded] = useState(false);

  // Auto-collapse the expanded mobile sidebar whenever the route changes,
  // so navigating to a new section doesn't leave the sidebar blocking content.
  useEffect(() => {
    setMobileSidebarExpanded(false);
  }, [location.pathname, location.search]);

  useEffect(() => auth.subscribe(setAuthState), []);

  const handleSidebarClick = (item: Record<string, unknown>) => {
    if (chrome.sidebarPreset?.navigation === 'query') {
      const params = new URLSearchParams(location.search);
      params.set(String(chrome.sidebarPreset.queryParam), String(item.id));
      // PR 3351 (review round 5, P1): replace — ТОЛЬКО для маршрута,
      // рендерящего LabPanel. Doctor-панели (doctor/cardiology/dermatology/
      // dentistry) делят этот query-код, но их контракт — PUSH (P-029,
      // useDoctorPanelState): browser Back ходит между вкладками панели, а
      // replace размонтировал бы панель целиком вместе с несохранёнными
      // visitData/bloodTestForm/emr. Для LabPanel replace сохраняет
      // sentinel-контракт «под вооружённым sentinel ровно одна настоящая
      // /lab-запись» (подтверждённый уход = navigate(-2), после Save —
      // один Back): внутренние /lab-переходы не создают history-записей.
      const replaceQueryEntry = chrome.route?.component === 'LabPanel';
      navigate({ pathname: location.pathname, search: `?${params.toString()}` }, { replace: replaceQueryEntry });
      // Collapse after navigation on mobile
      if (compactSidebar) setMobileSidebarExpanded(false);
      return;
    }

    if (item.to) {
      navigate(item.to);
      if (compactSidebar) setMobileSidebarExpanded(false);
    }
  };

  return (
    <div className="app-shell" style={macOSWrapStyle} data-route-id={chrome.route?.id || 'unknown'}>
      {/* PR-49: skip-to-content link for keyboard users — bypasses header + sidebar */}
      <a
        href="#main-content"
        className="skip-to-content-link"
        style={{
          position: 'absolute',
          top: '-100px',
          left: '8px',
          zIndex: 9999,
          padding: '8px 16px',
          backgroundColor: 'var(--mac-accent-blue, #007aff)',
          color: '#fff',
          borderRadius: 'var(--mac-radius-md)',
          textDecoration: 'none',
          fontSize: '14px',
          fontWeight: 600,
          transition: 'top 200ms ease',
        }}
        onFocus={(e: React.FocusEvent<HTMLElement>) => { e.currentTarget.style.top = '8px'; }}
        onBlur={(e: React.FocusEvent<HTMLElement>) => { e.currentTarget.style.top = '-100px'; }}
      >
        Перейти к содержимому
      </a>
      {!chrome.hideHeader && (
        <div style={{ padding: 'var(--mac-spacing-3)', backgroundColor: 'transparent', width: '100%', maxWidth: '100%' }}>
          <HeaderNew />
        </div>
      )}

      <div
        className="app-shell-grid"
        style={{
          display: 'grid',
          // P-018 fix: when mobile sidebar is expanded, give it the full
          // expanded width (220px) instead of the 72px compact column.
          gridTemplateColumns: chrome.hideSidebar ? '1fr' : (compactSidebar && !mobileSidebarExpanded) ? '72px minmax(0, 1fr)' : (compactSidebar && mobileSidebarExpanded) ? '220px minmax(0, 1fr)' : 'auto minmax(0, 1fr)',
          gap: compactSidebar ? '8px' : '16px',
          flex: 1,
          minHeight: 0,
          width: '100%',
          maxWidth: '100%',
          overflowX: 'hidden',
          overflowY: 'auto',
          padding: chrome.hideHeader ? '0' : '0 0 16px 0',
        }}
      >
        {!chrome.hideSidebar && (
          <div style={{ marginTop: '0', marginLeft: compactSidebar ? '4px' : '12px', minWidth: 0, position: 'relative' }}>
            {/* P-018 fix: hamburger toggle button visible only on mobile, lets
                the user expand the sidebar to see labels (previously impossible
                because collapsible was hard-disabled on compactSidebar). */}
            {compactSidebar && (
              <button
                type="button"
                onClick={() => setMobileSidebarExpanded((v) => !v)}
                aria-label={translateChrome(mobileSidebarExpanded ? 'misc.sidebar_collapse' : 'misc.sidebar_expand')}
                aria-expanded={mobileSidebarExpanded}
                title={translateChrome(mobileSidebarExpanded ? 'misc.sidebar_collapse' : 'misc.sidebar_expand')}
                style={{
                  position: 'absolute',
                  top: '8px',
                  right: '8px',
                  zIndex: 10,
                  width: '28px',
                  height: '28px',
                  borderRadius: 'var(--mac-radius-md)',
                  border: '1px solid var(--mac-border, rgba(0,0,0,0.1))',
                  backgroundColor: 'var(--mac-bg-secondary, rgba(0,0,0,0.04))',
                  color: 'var(--mac-text-primary)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  padding: 0,
                }}
              >
                {/* Inline hamburger / chevron icon (3 horizontal lines when collapsed, X when expanded) */}
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  {mobileSidebarExpanded ? (
                    <>
                      <line x1="3" y1="3" x2="11" y2="11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                      <line x1="11" y1="3" x2="3" y2="11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                    </>
                  ) : (
                    <>
                      <line x1="2" y1="4" x2="12" y2="4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                      <line x1="2" y1="7" x2="12" y2="7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                      <line x1="2" y1="10" x2="12" y2="10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                    </>
                  )}
                </svg>
              </button>
            )}
            <Sidebar
              items={chrome.sidebarItems as never}
              // P-010 fix: pass sectioned structure to Sidebar for grouped rendering.
              sections={chrome.sidebarSections as never}
              activeItem={chrome.activeSidebarItem}
              onItemClick={handleSidebarClick}
              // When mobile+expanded → show full sidebar (labels visible).
              // When mobile+collapsed → compact icons-only (default).
              // When desktop → defer to Sidebar's internal collapse logic.
              collapsed={compactSidebar ? !mobileSidebarExpanded : undefined}
              defaultCollapsed={compactSidebar ? !mobileSidebarExpanded : undefined}
              collapsible={!compactSidebar}
            />
          </div>
        )}

        {/* PR-49: mobile sidebar overlay — when sidebar is expanded on mobile,
            render a semi-transparent backdrop that closes the sidebar on click.
            Previously the sidebar pushed content right (no overlay), which is
            non-standard and makes it hard to dismiss on touch devices. */}
        {compactSidebar && mobileSidebarExpanded && (
          <div
            onClick={() => setMobileSidebarExpanded(false)}
            onKeyDown={(e: React.KeyboardEvent<HTMLElement>) => { if (e.key === 'Escape' || e.key === 'Enter') setMobileSidebarExpanded(false); }}
            aria-label="Закрыть меню"
            role="button"
            tabIndex={-1}
            style={{
              position: 'fixed',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: 'rgba(0, 0, 0, 0.4)',
              zIndex: 5,
              cursor: 'pointer',
            }}
          />
        )}

        <main
          id="main-content"
          className={`app-main${chrome.hideSidebar || chrome.fullscreen ? ' app-main--frameless' : ''}`}
          style={{
            ...macOSMainStyle,
            ...(theme === 'light' && { boxShadow: 'none' }),
            ...(chrome.hideSidebar && {
              background: 'transparent',
              border: 'none',
              borderRadius: 0,
              boxShadow: 'none',
              maxWidth: 'none',
              margin: 0,
              padding: 0,
            }),
            ...(chrome.fullscreen ? {
              maxWidth: 'none',
              margin: 0,
              border: 'none',
              borderRadius: 0,
              boxShadow: 'none',
              background: 'transparent',
              padding: 0,
            } : {}),
          }}
        >
          {children}
        </main>
      </div>
      {/* SW-05 fix: global command palette — Cmd+K / Ctrl+K to open */}
      <CommandPalette profile={authState.profile as unknown as CommandProfile} navigate={navigate} />
      {/* Global notification center — controlled by header bell via context */}
      <GlobalNotificationCenter />
    </div>
  );
}


function RouteRenderer({ route }: { route: { component: string; shell?: string; id: string; [key: string]: unknown } }) {
  const Component = ROUTE_COMPONENTS[route.component as keyof typeof ROUTE_COMPONENTS];

  if (!Component) {
    return <NotFoundPage />;
  }

  const RenderableComponent = Component as React.ComponentType<Record<string, unknown>>;
  let element = <RenderableComponent />;
  element = <RouteAccessBoundary route={route as never}>{element}</RouteAccessBoundary>;

  if (route.shell === 'app-shell') {
    element = <AppShell>{element}</AppShell>;
  }

  return element;
}


function AppContent() {
  const location = useLocation();
  const setupStatus = useSetupStatus();

  useEffect(() => {
    const path = location.pathname.replace(/\/$/, '') || '/';
    const selectionFlowPaths = new Set(['/booking', '/ru/booking', '/patient/login', '/patient/activate']);
    if (!selectionFlowPaths.has(path)) clearPendingPublicBookingSelection();
  }, [location.pathname]);

  if (setupStatus.isLoading && location.pathname !== '/health') {
    return <LoadingScreen />;
  }

  if (!setupStatus.error) {
    const redirectTarget = resolveSetupRedirect(location.pathname, setupStatus.initialized);
    if (redirectTarget && redirectTarget !== location.pathname) {
      return <Navigate to={redirectTarget} replace />;
    }
  }

  return (
    <>
      <Suspense fallback={<LoadingScreen />}>
        <Routes>
          {ROUTE_REGISTRY.map((route) => (
            <Route
              key={route.id}
              path={route.path}
              element={<RouteRenderer route={route} />}
            />
          ))}

          {ROUTE_REGISTRY.flatMap((route) =>
            (route.legacyRedirectFrom || []).map((legacyPath) => (
              <Route
                key={`${route.id}:${legacyPath}`}
                path={legacyPath}
                element={<LegacyRouteRedirect />}
              />
            ))
          )}

          <Route path="*" element={<Navigate to="/not-found" replace />} />
        </Routes>
      </Suspense>
    </>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AppProviders>
        {/* PR 3351 (review round 2, P1): dirty-guard реестр лаборатории на
            уровне App — route-level leave guard (Header/Profile/Command
            Palette/logout/browser Back) работает с теми же источниками и тем
            же диалогом, что и переходы внутри LabPanel. */}
        <LabDirtyGuardProvider>
          <AppContent />
        </LabDirtyGuardProvider>
        <ToastContainer
          position="bottom-right"
          autoClose={4000}
          newestOnTop
          closeOnClick
          pauseOnHover
          draggable
          theme="colored"
        />
        {import.meta.env.VITE_DISABLE_SPEED_INSIGHTS !== '1' && (
          <SpeedInsights {...{ beforeSend: beforeSendSpeedInsights } as Record<string, unknown>} />
        )}
      </AppProviders>
    </ThemeProvider>
  );
}

const macOSWrapStyle: CSSProperties = {
  fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif',
  background: 'transparent',
  minHeight: '100vh',
  color: 'var(--mac-text-primary)',
  width: '100%',
  margin: 0,
  padding: 0,
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
};

const macOSMainStyle: CSSProperties = {
  flex: 1,
  maxWidth: '100%',
  margin: 0,
  width: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
  overflow: 'var(--app-main-overflow, auto)',
  position: 'relative',
  isolation: 'isolate',
};

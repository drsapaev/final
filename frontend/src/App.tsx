import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import PanelSidebar from './components/layout/PanelSidebar';
import type { SidebarItemData } from './components/ui/macos/Sidebar';
import { useTranslation } from './i18n/useTranslation';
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
import { sidebarTabSearch } from './routing/panelTabs';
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
  const { t } = useTranslation();
  const chrome = getRouteChromeState(location.pathname, location.search, authState.profile as RouteProfile | null);
  const compactSidebar = isMobile && !chrome.hideSidebar;
  const main = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    if (!chrome.hideSidebar && main.current) main.current.scrollTop = 0;
  }, [location.pathname, chrome.hideSidebar]);

  useEffect(() => auth.subscribe(setAuthState), []);

  const handleSidebarClick = (item: SidebarItemData) => {
    if (chrome.sidebarPreset?.navigation === 'query' && chrome.sidebarPresetKey) {
      // replaceState retires a previous patient synchronously. React Router may
      // still render the old query for a frame after the manual selection.
      // Never copy that previous patient/visit into a fresh history entry.
      const currentQuery = window.location.pathname === location.pathname
        ? window.location.search
        : location.search;
      const search = sidebarTabSearch(chrome.sidebarPresetKey, currentQuery, String(item.id));
      // Test before entering the leave guard. Clicking the current visit
      // must not offer to discard its draft or push a duplicate history entry.
      if (search === null) return;
      navigate({ pathname: location.pathname, search: '?' + search }, {
        // Lab owns its Back sentinel. Doctor panels keep tab-to-tab history.
        replace: chrome.route?.component === 'LabPanel',
      });
    } else if (item.to && item.to !== location.pathname) {
      navigate(item.to);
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
          color: 'var(--mac-text-on-accent)',
          borderRadius: 'var(--mac-radius-md)',
          textDecoration: 'none',
          fontSize: '14px',
          fontWeight: 600,
          transition: 'top 200ms ease',
        }}
        onFocus={(e: React.FocusEvent<HTMLElement>) => { e.currentTarget.style.top = '8px'; }}
        onBlur={(e: React.FocusEvent<HTMLElement>) => { e.currentTarget.style.top = '-100px'; }}
      >
        {t('misc.skip_to_content')}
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
          gridTemplateColumns: chrome.hideSidebar ? '1fr' : compactSidebar ? '72px minmax(0, 1fr)' : 'auto minmax(0, 1fr)',
          gridTemplateRows: chrome.hideSidebar ? undefined : 'minmax(0, 1fr)',
          gap: compactSidebar ? '8px' : '16px',
          flex: 1,
          minHeight: 0,
          width: '100%',
          maxWidth: '100%',
          overflowX: 'hidden',
          overflowY: chrome.hideSidebar ? 'auto' : 'hidden',
          padding: chrome.hideHeader ? '0' : '0 0 16px 0',
        }}
      >
        {!chrome.hideSidebar && (
          <PanelSidebar
            compact={compactSidebar}
            items={chrome.sidebarItems}
            sections={chrome.sidebarSections}
            activeItem={chrome.activeSidebarItem ?? undefined}
            onItemClick={handleSidebarClick}
          />
        )}

        <main
          ref={main}
          id="main-content"
          className={`app-main${chrome.hideSidebar || chrome.fullscreen ? ' app-main--frameless' : ''}`}
          style={{
            ...macOSMainStyle,
            ...(!chrome.hideSidebar && { minHeight: 0, alignSelf: 'stretch' }),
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

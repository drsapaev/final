import { describe, expect, it } from 'vitest';
import { renderRouteDocsMarkdown } from '../routeDocsSnapshot';
import { resolveSetupRedirect } from '../routeGuards';
import { ROUTE_REGISTRY, SIDEBAR_PRESETS } from '../routeRegistry';
import {
  getPublicSitePath,
  PUBLIC_SITE_ROUTE_DEFINITIONS,
  resolvePublicSiteRoute,
} from '../publicSiteRouteEntries';
import {
  getCompatibilityRedirects,
  getAdminNavSections,
  getEffectiveRouteByPath,
  getInternalDemoRoutes,
  getLegacyRedirectTarget,
  getProtectedPatientFormsEntryPath,
  getProtectedPatientPaymentEntryPath,
  getProtectedPatientBookingEntryPath,
  getRoleHomeRoute,
  getRouteDocsSnapshot,
  getRouteChromeState,
  isInternalDemoEnabled,
  isRouteAccessibleToProfile,
} from '../routeSelectors';
import { getRouteForProfile, hasRouteAccess } from '../../constants/routes';

interface RouteHeadingContractEntry {
  path: string;
  pageTitle: string;
}

type RouteHeadingContract = Record<string, RouteHeadingContractEntry>;

const PRODUCTION_ROLE_HOMES = {
  admin: '/admin',
  registrar: '/registrar',
  lab: '/lab',
  doctor: '/doctor',
  cashier: '/cashier',
  cardio: '/doctor/cardiology',
  derma: '/doctor/dermatology',
  dentist: '/doctor/dentistry',
  patient: '/patient',
};

const AI_SIDEBAR_BADGE = 'Черновик · не медицинское заключение';
const AI_SIDEBAR_ACCESSIBLE_COPY = /черновик, не диагноз, не медицинское заключение/i;

// P-003 fix: 7 of the 8 previously orphaned admin-settings routes are now surfaced
// in the sidebar under the new domain-based sections. Only admin-user-select remains
// nav:false — it is an impersonation tool intended for contextual invocation, not
// sidebar discovery.
const ADMIN_CONTEXTUAL_ROUTE_IDS = [
  'admin-user-select',
];

// P-003 fix: the following routes used to be nav:false entry:'direct' on
// UnifiedSettings — they are now entry:'menu' with domain-based sections. The
// contract below tracks the remaining truly-hidden route only.
const ADMIN_CONTEXTUAL_SETTINGS_DIRECT_ROUTE_IDS = [
  // intentionally empty — all 7 settings routes now visible in the sidebar
];

const ADMIN_NAV_GROUPING_ROUTE_CONTRACT = {
  'admin-dashboard': { path: '/admin', owner: 'admin.operations', component: 'AdminDashboard', entry: 'menu', sectionKey: 'nav.overview' },
  'admin-analytics': { path: '/admin/analytics', owner: 'admin.analytics', component: 'AnalyticsPage', entry: 'menu', sectionKey: 'nav.overview' },
  'admin-reports': { path: '/admin/reports', owner: 'admin.reports', component: 'UnifiedReports', entry: 'direct', sectionKey: 'nav.overview' },
  'admin-system': { path: '/admin/system', owner: 'admin.system', component: 'SystemManagement', entry: 'direct', sectionKey: 'nav.system' },
  // IA PR-2: 5 integration routes demoted to nav:false (tabs inside UnifiedIntegrations hub)
  'admin-integrations': { path: '/admin/integrations', owner: 'admin.integrations', component: 'UnifiedIntegrations', entry: 'menu', sectionKey: 'nav.system' },
};

const ADMIN_ROUTE_CHROME_HEADING_CONTRACT = {
  'admin-system': { path: '/admin/system', pageTitle: 'Admin System' },
  'admin-cloud-printing': { path: '/admin/cloud-printing', pageTitle: 'Admin Cloud Printing' },
  'admin-medical-equipment': { path: '/admin/medical-equipment', pageTitle: 'Admin Medical Equipment' },
  'admin-webhooks': { path: '/admin/webhooks', pageTitle: 'Вебхуки' },
  'admin-graphql-explorer': { path: '/admin/graphql-explorer', pageTitle: 'Admin GraphQL Explorer' },
};

const ADMIN_MANAGEMENT_ROUTE_CHROME_HEADING_CONTRACT = {
  'admin-users': { path: '/admin/users', pageTitle: 'Admin Users' },
  'admin-doctors': { path: '/admin/doctors', pageTitle: 'Admin Doctors' },
  'admin-services': { path: '/admin/services', pageTitle: 'Admin Services' },
  'admin-queue-cabinet-management': { path: '/admin/queue-cabinet-management', pageTitle: 'Admin Queue Cabinets' },
  'admin-patients': { path: '/admin/patients', pageTitle: 'Admin Patients' },
  'admin-appointments': { path: '/admin/appointments', pageTitle: 'Admin Appointments' },
  'admin-all-free': { path: '/admin/all-free', pageTitle: 'Admin All Free' },
};

const ADMIN_STANDALONE_MANAGEMENT_COMPONENT_CONTRACT = {
  'admin-services': { path: '/admin/services', owner: 'admin.catalog', component: 'AdminServices', entry: 'direct' },
  'admin-all-free': { path: '/admin/all-free', owner: 'admin.operations', component: 'AllFreeApproval', entry: 'direct' },
};

const ADMIN_CONTEXTUAL_ROUTE_CHROME_HEADING_CONTRACT = {
  'admin-benefit-settings': { path: '/admin/benefit-settings', pageTitle: 'Admin Benefit Settings' },
  'admin-wizard-settings': { path: '/admin/wizard-settings', pageTitle: 'Admin Wizard Settings' },
  'admin-payment-providers': { path: '/admin/payment-providers', pageTitle: 'Admin Payment Providers' },
  'admin-clinic-settings': { path: '/admin/clinic-settings', pageTitle: 'Admin Clinic Settings' },
  'admin-queue-settings': { path: '/admin/queue-settings', pageTitle: 'Admin Queue Settings' },
  'admin-ai-settings': { path: '/admin/ai-settings', pageTitle: 'Admin AI Settings' },
  'admin-telegram-settings': { path: '/admin/telegram-settings', pageTitle: 'Admin Telegram Settings' },
  'admin-display-settings': { path: '/admin/display-settings', pageTitle: 'Admin Display Settings' },
  'admin-security': { path: '/admin/security', pageTitle: 'Admin Security' },
  'admin-user-select': { path: '/admin/user-select', pageTitle: 'Admin User Switcher' },
};

const CLINICAL_CONTEXTUAL_ROUTE_IDS = [
  'clinical-profile',
  'clinical-pickup',
];

function assertAiSidebarDisclaimer(item: { badge?: unknown; tooltip?: unknown; ariaLabel?: unknown }) {
  expect(item.badge).toBe(AI_SIDEBAR_BADGE);
  expect(item.tooltip).toMatch(AI_SIDEBAR_ACCESSIBLE_COPY);
  expect(item.ariaLabel).toMatch(AI_SIDEBAR_ACCESSIBLE_COPY);
}

function getRouteById(routeId: string) {
  return ROUTE_REGISTRY.find((route) => route.id === routeId);
}

function assertRouteSpecificChromeHeadings(routeHeadingContract: RouteHeadingContract) {
  const adminProfile = { role: 'Admin' };

  Object.entries(routeHeadingContract).forEach(([routeId, expected]) => {
    const route = getRouteById(routeId) as { id: string; title?: string; layout?: { pageTitle?: string; activeSidebarItem?: string } } | undefined;
    const chrome = getRouteChromeState(expected.path, '', adminProfile);

    expect(route).toBeTruthy();
    expect(route?.layout?.pageTitle).toBe(expected.pageTitle);
    expect(route?.title).toBeTruthy();
    expect(chrome.pageTitle).toBe(expected.pageTitle);
    expect(chrome.pageTitle).not.toBe('AdminPanel');
    expect(chrome.pageTitle).not.toBe('Admin');

    if (route?.layout?.activeSidebarItem) {
      expect(chrome.activeSidebarItem).toBe(route.layout.activeSidebarItem);
    }
  });
}

describe('route contract invariants', () => {
  it('registers public booking entry points in Russian and Uzbek without exposing selections in paths', () => {
    for (const [path, id] of [['/booking', 'public-booking-uz'], ['/ru/booking', 'public-booking-ru']] as const) {
      const route = getEffectiveRouteByPath(path);
      expect(route).toMatchObject({
        id,
        path,
        component: 'PatientBookingPage',
        group: 'public',
        auth: 'public',
        roles: [],
        shell: 'landing',
      });
    }
  });

  it('exposes separate Admin and Registrar booking-request worklists with staff-only access', () => {
    const adminPath = '/admin/public-booking-requests';
    const registrarPath = '/registrar/booking-requests';
    const adminRoute = getEffectiveRouteByPath(adminPath);
    const registrarRoute = getEffectiveRouteByPath(registrarPath);

    expect(adminRoute).toMatchObject({
      id: 'admin-public-booking-requests',
      component: 'PublicBookingRequestsManager',
      auth: 'role-scoped',
      roles: ['Admin'],
      shell: 'app-shell',
    });
    expect(registrarRoute).toMatchObject({
      id: 'registrar-booking-requests',
      component: 'PublicBookingRequestsManager',
      auth: 'role-scoped',
      roles: ['Admin', 'Registrar'],
      shell: 'app-shell',
    });
    expect(isRouteAccessibleToProfile(adminRoute as never, { role: 'Admin' })).toBe(true);
    expect(isRouteAccessibleToProfile(adminRoute as never, { role: 'Registrar' })).toBe(false);
    expect(isRouteAccessibleToProfile(registrarRoute as never, { role: 'Registrar' })).toBe(true);
    expect(isRouteAccessibleToProfile(registrarRoute as never, { role: 'Doctor' })).toBe(false);
    expect(getRouteChromeState(registrarPath, '', { role: 'Registrar' }).activeSidebarItem)
      .toBe('registrar-booking-requests');

    const adminItems = getAdminNavSections({ role: 'Admin' }).flatMap((section) => section.items);
    expect(adminItems.find((item) => item.id === 'admin-public-booking-requests')).toMatchObject({
      to: adminPath,
      labelKey: 'nav.public_booking_requests',
    });
    expect(SIDEBAR_PRESETS.registrar.items.find((item) => item.id === 'registrar-booking-requests'))
      .toMatchObject({ to: registrarPath, labelKey: 'nav.public_booking_requests' });
  });

  it('keeps the queue administration URLs Admin-owned and linked from the correct sidebar entries', () => {
    const adminProfile = { role: 'Admin' };
    const routeContracts = [
      {
        id: 'admin-setup-directions',
        path: '/admin/setup-directions',
        component: 'AdminSetupDirections',
        labelKey: 'nav.setup_directions',
        activeSidebarItem: 'admin-setup-directions',
      },
      {
        id: 'admin-queue-settings',
        path: '/admin/queue-settings',
        component: 'UnifiedSettings',
        labelKey: 'nav.queue_settings',
        activeSidebarItem: 'admin-queue-settings',
      },
      {
        id: 'admin-queue-cabinet-management',
        path: '/admin/queue-cabinet-management',
        component: 'QueueCabinetManagement',
        labelKey: 'nav.queue_today',
        activeSidebarItem: 'admin-queue-cabinet-management',
      },
      {
        id: 'admin-services',
        path: '/admin/services',
        component: 'AdminServices',
        labelKey: 'nav.services',
        activeSidebarItem: 'admin-services',
      },
    ];

    for (const expected of routeContracts) {
      const route = getRouteById(expected.id) as {
        auth?: string;
        roles?: string[];
        component?: string;
        nav?: { labelKey?: string };
        layout?: { activeSidebarItem?: string };
      } | undefined;
      const chrome = getRouteChromeState(expected.path, '', adminProfile);

      expect(getEffectiveRouteByPath(expected.path)?.id).toBe(expected.id);
      expect(route?.auth).toBe('role-scoped');
      expect(route?.roles).toEqual(['Admin']);
      expect(route?.component).toBe(expected.component);
      expect(route?.nav && typeof route.nav === 'object' ? route.nav.labelKey : undefined).toBe(expected.labelKey);
      expect(route?.layout?.activeSidebarItem).toBe(expected.activeSidebarItem);
      expect(chrome.activeSidebarItem).toBe(expected.activeSidebarItem);
      expect(isRouteAccessibleToProfile(route as never, adminProfile)).toBe(true);
    }

    const profileRoute = getEffectiveRouteByPath('/admin/services');
    expect(profileRoute?.id).toBe('admin-services');
    expect(getRouteChromeState('/admin/services', '?servicesTab=queue-profiles', adminProfile).activeSidebarItem)
      .toBe('admin-services');

    const queueNavigation = getAdminNavSections(adminProfile)
      .flatMap((section) => section.items)
      .filter((item) => [
        'admin-setup-directions',
        'admin-queue-cabinet-management',
        'admin-queue-settings',
      ].includes(item.id));
    const queueNavigationIds = queueNavigation.map((item) => item.id);
    expect(queueNavigationIds.indexOf('admin-setup-directions'))
      .toBeLessThan(queueNavigationIds.indexOf('admin-queue-cabinet-management'));
    expect(queueNavigationIds.indexOf('admin-queue-cabinet-management'))
      .toBeLessThan(queueNavigationIds.indexOf('admin-queue-settings'));
  });

  it('registers public-site pages in both locales and keeps their canonical URLs', () => {
    for (const definition of PUBLIC_SITE_ROUTE_DEFINITIONS) {
      const route = getRouteById(definition.id) as {
        path?: string;
        group?: string;
        auth?: string;
        owner?: string;
        component?: string;
      } | undefined;

      expect(route).toBeTruthy();
      expect(route?.path).toBe(definition.path);
      expect(route?.group).toBe('public');
      expect(route?.auth).toBe('public');
      expect(route?.owner).toMatch(/^public-site\./);
      expect(route?.component).toBe('PublicSiteAppRoute');
    }

    expect(resolvePublicSiteRoute('/')).toMatchObject({ kind: 'home', locale: 'uz-Latn' });
    expect(resolvePublicSiteRoute('/ru')).toMatchObject({ kind: 'home', locale: 'ru' });
    expect(resolvePublicSiteRoute('/ru/services/derma')).toMatchObject({
      kind: 'service',
      locale: 'ru',
      slug: 'derma',
    });
    expect(getPublicSitePath('doctor', 'ru', 'dermatolog')).toBe('/ru/doctors/dermatolog');
    expect(resolvePublicSiteRoute('/ru/services/derma/extra')).toBeNull();
  });

  it('keeps Clinic OS, queue, and visit-entry routes outside the public-site renderer', () => {
    const clinicRoutes = [
      { id: 'login', path: '/login', directPath: '/login' },
      { id: 'registrar-home', path: '/registrar', directPath: '/registrar' },
      { id: 'registrar-welcome', path: '/registrar/welcome', directPath: '/registrar/welcome' },
      { id: 'registrar-queue', path: '/registrar/queue', directPath: '/registrar/queue' },
      { id: 'queue-join', path: '/queue/join', directPath: '/queue/join' },
      { id: 'queue-join-direction', path: '/q/:publicCode', directPath: '/q/SYNTHETIC-CODE' },
      { id: 'confirm-visit', path: '/confirm-visit', directPath: '/confirm-visit' },
      { id: 'clinical-appointments', path: '/clinical/appointments', directPath: '/clinical/appointments' },
      { id: 'cashier-home', path: '/cashier', directPath: '/cashier' },
      { id: 'admin-dashboard', path: '/admin', directPath: '/admin' },
    ];

    for (const route of clinicRoutes) {
      expect(getRouteById(route.id)?.path, route.id).toBe(route.path);
      expect(resolvePublicSiteRoute(route.directPath), route.directPath).toBeNull();
    }
  });

  it('keeps the dermatologist sidebar focused on queue, visit, and patients', () => {
    expect(SIDEBAR_PRESETS.dermatology.items.map((item) => item.id)).toEqual([
      'queue',
      'visit',
      'patients',
    ]);
  });

  it('keeps the dentist navigation focused on queue, visit, patients, and protected photos', () => {
    expect(SIDEBAR_PRESETS.dentistry.items.map((item) => item.id)).toEqual([
      'queue', 'visit', 'patients', 'photos',
    ]);
  });

  it('hides the sidebar chrome on registrar routes while keeping the preset resolvable (REG-NS-1)', () => {
    // REG-NS-1: the registrar panel is self-sufficient (in-panel breadcrumb,
    // worklist Tabs, WelcomeView queue link, hotkeys), so the shell column is
    // hidden and the worklist gets the full width. The sidebar preset stays
    // declared on purpose: getRouteChromeState resolves sidebarItems from the
    // preset independently of hideSidebar, so chrome consumers (navI18n
    // contract) keep their contract while AppShell hides the column.
    const registrarPaths = ['/registrar', '/registrar/welcome', '/registrar/queue'];
    const registrarProfile = { role: 'registrar' };
    for (const path of registrarPaths) {
      const chrome = getRouteChromeState(path, '', registrarProfile);
      expect(chrome.hideSidebar).toBe(true);
      expect(chrome.sidebarItems.length).toBeGreaterThan(0);
      expect(chrome.sidebarPreset?.navigation).toBe('path');
    }
  });

  it.each([
    ['/cashier', 'Cashier', ''],
    ['/cashier', 'Admin', '?patientId=24'],
    ['/doctor', 'Doctor', '?tab=queue'],
    ['/doctor', 'Admin', '?tab=patients'],
  ])('uses only local navigation on %s for %s', (path, role, query) => {
    const chrome = getRouteChromeState(path, query, { role });
    expect(chrome.hideSidebar).toBe(true);
    expect(chrome.hideHeader).toBe(false);
    expect(chrome.sidebarItems.length).toBeGreaterThan(0);
    if (path === '/doctor') expect(chrome.activeSidebarItem).toBe(query.split('=')[1]);
  });

  it.each(['cardiology', 'dentistry', 'dermatology'])('retains the only menu for %s', specialty => {
    const chrome = getRouteChromeState('/doctor/' + specialty, '?tab=visit', { role: 'Admin' });
    expect(chrome.hideSidebar).toBe(false);
    expect(chrome.sidebarItems.map(item => item.id)).toContain('queue');
  });

  it('hides the shell sidebar on the lab route while keeping its navigation preset resolvable', () => {
    const chrome = getRouteChromeState('/lab', '', { role: 'Lab' });

    expect(chrome.hideSidebar).toBe(true);
    expect(chrome.sidebarItems.length).toBeGreaterThan(0);
    expect(chrome.sidebarPreset?.navigation).toBe('query');
  });

  it('keeps protected patient forms entry as query-route fallback', () => {
    const route = getRouteById('patient-forms-entry');

    expect(getProtectedPatientFormsEntryPath()).toBe('/patient?tab=forms');
    expect(route).toBeFalsy();
  });
});

describe('redirect and setup policies', () => {
  it('redirects legacy clinical urls to canonical destinations', () => {
    expect(getLegacyRedirectTarget('/registrar-panel')?.targetPath).toBe('/registrar');
    expect(getLegacyRedirectTarget('/settings')?.targetPath).toBe('/admin/settings');
    expect(getLegacyRedirectTarget('/payment/test')?.targetPath).toBe('/internal-demo/payment-test');
  });

  it('applies setup precedence without loops', () => {
    expect(resolveSetupRedirect('/admin', false)).toBe('/setup');
    expect(resolveSetupRedirect('/clinical/search', false)).toBe('/setup');
    expect(resolveSetupRedirect('/queue/join', false)).toBe(null);
    expect(resolveSetupRedirect('/setup', true)).toBe('/login');
    expect(resolveSetupRedirect('/login', true)).toBe(null);
  });
});

describe('docs snapshot', () => {
  it('publishes canonical routing documentation from the registry', () => {
    const snapshot = getRouteDocsSnapshot();
    const markdown = renderRouteDocsMarkdown(snapshot);

    expect(snapshot.groups.admin.some((route) => route.path === '/admin/settings')).toBe(true);
    expect(snapshot.groups.clinical.some((route) => route.path === '/clinical/profile')).toBe(true);
    expect(markdown).toContain('Compatibility Redirects');
    expect(markdown).toContain('/registrar');
    expect(markdown).toContain('/admin/settings');
  });
});

// NURSE-V2 N2-5: the canonical Nurse home is the tablet workspace
// /nurse (role-scoped, Nurse ONLY). N2-2 parked the landing on the
// authenticated profile screen until this surface shipped — the profile
// is no longer the Nurse home.
describe('NURSE-V2 N2-5 nurse tablet home', () => {
  it('routes a Nurse profile to /nurse — the role-scoped tablet workspace', () => {
    const nurse = { role: 'Nurse' };

    const target = getRoleHomeRoute(nurse);
    expect(target).toBe('/nurse');
    expect(target).not.toBe('/clinical/profile');
    expect(target).not.toBe('/clinical/search');
    expect(target).not.toBe('/forbidden');

    // The landing route must actually admit the Nurse profile...
    const route = getEffectiveRouteByPath(target);
    expect(route).toBeTruthy();
    expect(isRouteAccessibleToProfile(route, nurse)).toBe(true);

    // ...and the login surface computes the exact same destination.
    expect(getRouteForProfile(nurse)).toBe('/nurse');
  });

  it('keeps the Nurse privilege-zero on role-scoped surfaces (N2-2)', () => {
    const nurse = { role: 'Nurse' };

    // The old accidental landing must stay a deny.
    expect(hasRouteAccess(nurse, '/clinical/search')).toBe(false);
    // No clinical/admin/registrar surface is granted by the login fix.
    expect(hasRouteAccess(nurse, '/admin')).toBe(false);
    expect(hasRouteAccess(nurse, '/registrar')).toBe(false);
    expect(hasRouteAccess(nurse, '/doctor')).toBe(false);
    expect(hasRouteAccess(nurse, '/cashier')).toBe(false);
    expect(hasRouteAccess(nurse, '/lab')).toBe(false);
  });

  it('exposes public-site media management only to Admin through the admin shell', () => {
    const route = getEffectiveRouteByPath('/admin/public-site/media');
    expect(route).toMatchObject({
      id: 'admin-public-site-media',
      group: 'admin',
      component: 'PublicSiteMediaManager',
      auth: 'role-scoped',
      roles: ['Admin'],
      shell: 'app-shell',
    });
    expect(isRouteAccessibleToProfile(route, { role: 'Admin' })).toBe(true);
    expect(isRouteAccessibleToProfile(route, { role: 'Doctor' })).toBe(false);
    expect(isRouteAccessibleToProfile(route, { role: 'Registrar' })).toBe(false);
    const adminItems = getAdminNavSections({ role: 'Admin' }).flatMap((section) => section.items);
    expect(adminItems.find((item) => item.id === 'admin-public-site-media')).toMatchObject({
      to: '/admin/public-site/media',
      labelKey: 'nav.public_site_media',
    });
  });

  it('grants /nurse to Nurse and ONLY Nurse (N2-5 §2)', () => {
    // every other role — including Admin — is denied on the tablet.
    expect(hasRouteAccess({ role: 'Nurse' }, '/nurse')).toBe(true);
    expect(hasRouteAccess({ role: 'Doctor' }, '/nurse')).toBe(false);
    expect(hasRouteAccess({ role: 'Registrar' }, '/nurse')).toBe(false);
    expect(hasRouteAccess({ role: 'Cashier' }, '/nurse')).toBe(false);
    expect(hasRouteAccess({ role: 'Lab' }, '/nurse')).toBe(false);
    expect(hasRouteAccess({ role: 'Patient' }, '/nurse')).toBe(false);
    expect(hasRouteAccess({ role: 'Admin' }, '/nurse')).toBe(false);
  });

  it('renders /nurse as a frameless tablet surface (no clinical sidebar)', () => {
    const nurse = { role: 'Nurse' };
    const chrome = getRouteChromeState('/nurse', '', nurse);
    expect(chrome.hideSidebar).toBe(true);
  });
});

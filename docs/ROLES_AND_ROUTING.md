# Roles And Routing

This document reflects the frontend routing contract under `frontend/src/routing/`.
The code-first source of truth is:

- `frontend/src/routing/routeRegistry.ts`
- `frontend/src/routing/routeSelectors.ts`
- `frontend/src/routing/routeGuards.tsx`
- `frontend/src/routing/routeDocsSnapshot.ts`

## Route Groups

### Public
- `/`
- `/login`
- `/health`
- `/queue/join`
- `/queue/join/:token`
- `/queue-board`
- `/display-board`
- `/tv` — TV pairing and kiosk view. Build with `VITE_ENABLE_WS=1` for live calls. A TV browser needs cookies. Pairing needs shared Redis 6.2+ (WS_REDIS_URL, REDIS_URL, or ARQ_REDIS_URL). In `/admin/display-settings`, select a profile, enter the code within five minutes, name the monitor and choose rooms or all rooms. After it appears in the test selector, send a synthetic call and check the browser acknowledgement and audio separately. Change rooms by selecting the monitor in the configuration list. Existing devices without a selection keep the whole hall. Never sign in as staff on a TV.
- `/display-board/:role`
- `/payment/success`
- `/payment/cancel`
- `/unauthorized`
- `/forbidden`
- `/not-found`

### Onboarding
- `/setup`

### Clinical
Canonical role homes:
- `Admin` -> `/admin`
- `Registrar` -> `/registrar`
- `Doctor` -> `/doctor`
- `Cashier` -> `/cashier`
- `Lab` -> `/lab`
- `cardio` -> `/doctor/cardiology`
- `derma` -> `/doctor/dermatology`
- `dentist` -> `/doctor/dentistry`
- `Patient` -> `/patient`

Shared clinical workspaces:
- `/clinical/scheduler`
- `/clinical/appointments`
- `/clinical/search`
- `/clinical/profile`
- `/clinical/security`
- `/clinical/security/two-factor`
- `/clinical/visits/:id`
- `/clinical/pickup/:patientId`

### Admin
Canonical admin IA now lives under `/admin/*`.

Primary admin routes:
- `/admin`
- `/admin/analytics`
- `/admin/users`
- `/admin/settings`
- `/admin/security`
- `/admin/audit`
- `/admin/notifications`
- `/admin/integrations/telegram`
- `/admin/activation`
- `/admin/file-management`
- `/admin/advanced-users`
- `/admin/user-select`

Additional admin subsections remain under `/admin/*` and are tracked in the route registry.

Queue administration entry points:

- `/admin/setup-directions` — primary workspace for directions and queues.
- `/admin/queue-settings` — shared queue rules.
- `/admin/queue-cabinet-management` — today's queue cabinet assignments.
- `/admin/services?servicesTab=queue-profiles` — queue profile management inside the services workspace. The `/admin/services` route remains the service catalog entry; the query selects a tab and does not redirect the route.

These routes remain Admin-scoped in the route registry. Existing URLs stay valid and link directly to their corresponding capability.

### Internal Demo
Internal demo surfaces are no longer part of production IA.

Canonical internal-demo routes:
- `/internal-demo/medilab`
- `/internal-demo/macos`
- `/internal-demo/integration`
- `/internal-demo/payment-test`
- `/internal-demo/css-test`
- `/internal-demo/buttons`

Policy:
- never visible in production navigation
- never used for role-home routing
- treated as internal-only surfaces
- available only when internal demo routing is enabled

## Compatibility Redirects

Legacy URLs still work, but they redirect to canonical destinations.

Examples:
- `/registrar-panel` -> `/registrar`
- `/doctor-panel` -> `/doctor`
- `/cashier-panel` -> `/cashier`
- `/lab-panel` -> `/lab`
- `/cardiologist` -> `/doctor/cardiology`
- `/dermatologist` -> `/doctor/dermatology`
- `/dentist` -> `/doctor/dentistry`
- `/scheduler` -> `/clinical/scheduler`
- `/appointments` -> `/clinical/appointments`
- `/search` -> `/clinical/search`
- `/profile` -> `/clinical/profile`
- `/security` -> `/clinical/security`
- `/visits/:id` -> `/clinical/visits/:id`
- `/pickup/:patientId` -> `/clinical/pickup/:patientId`
- `/settings` -> `/admin/settings`
- `/analytics` -> `/admin/analytics`
- `/audit` -> `/admin/audit`
- `/notifications` -> `/admin/notifications`
- `/telegram-integration` -> `/admin/integrations/telegram`
- `/advanced-users` -> `/admin/advanced-users`
- `/file-management` -> `/admin/file-management`
- `/user-select` -> `/admin/user-select`
- `/payment/test` -> `/internal-demo/payment-test`
- `/css-test` -> `/internal-demo/css-test`
- `/buttons` -> `/internal-demo/buttons`
- `/medilab-demo` -> `/internal-demo/medilab`
- `/macos-demo` -> `/internal-demo/macos`
- `/integration-demo` -> `/internal-demo/integration`
- `/old-login` -> `/login`

## Setup Gating

Setup precedence is enforced by routing guards, not by page-local logic:

1. Public and callback routes remain reachable before initialization.
2. When the app is not initialized, `clinical` and `admin` routes redirect to `/setup`.
3. When the app is initialized, `/setup` redirects to `/login`.
4. `/login` and `/setup` must not loop.

## Auth And Role Policy

- `public`: no auth required
- `authenticated`: any signed-in user
- `role-scoped`: signed-in user plus explicit allowed roles from the route registry

Role normalization:
- `Receptionist` is NO LONGER treated as `registrar` — E-4 (Receptionist
  alias removal, UI_REMEDIATION_PLAN §4.1.27) decommissioned the legacy
  spelling on both layers; canonical `Registrar` is the front-desk role
  and a legacy 'Receptionist' profile is denied (REC-3 route parity +
  backend E-4 deny-contracts)
- `Nurse` is NO LONGER treated as `doctor` — N-3 (Nurse retirement,
  2026-09-05) removed the frontend alias; the role had 0 stored rows
  (production census) and never shipped as a product surface, so the
  spelling is denied on every layer (route parity + backend closure)

## Error Routes

Canonical system routes:
- `/unauthorized`
- `/forbidden`
- `/not-found`

## Notes

- This document is intentionally a contract summary, not a hand-maintained second route table.
- If route ownership, IA grouping, shell behavior, or compatibility rules change, update the routing registry first and then refresh this summary.

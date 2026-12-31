# FINALCLINIC: local rehearsal only (Draft)

This is an opt-in **API** profile, not a cutover command. It does not install,
provision or start PostgreSQL, Redis, a browser or the SPA. It never enables a
Windows service or changes the existing launcher. The database name identifies
the original trial snapshot; the code revision is separately pinned.

## Admission checklist — stop on any missing proof

1. Use a new, reviewed checkout on the trial Windows machine. Confirm clean
   tracked files, the full reviewed Git SHA, the matching dependency locks and
   sufficient memory for the API, PostgreSQL, Redis and browser. No concurrent
   builds. Do not use an existing production checkout or copy its environment.
2. Use only the dedicated PostgreSQL 17.9 loopback instance on port 55027,
   database clinic_test_final_d2ed4485f, one head 0181_cart_rls_visibility.
   Check the cluster identity against the approved inventory before startup.
   A DBA must separately review effective ACLs, RLS, triggers and owners.
   Use finalclinic_trial_runtime with LOGIN, no role memberships, ownership,
   elevated attributes or CREATE on public. Only approved grants for ordinary
   sign-in, MFA, session lifecycle, audit and registrar reads are permitted,
   including SELECT on public.alembic_version. No payment or clinical grants.
   Never substitute the cluster owner or reuse a production connection.
   This PR grants nothing. A missing privilege is a stop, not a reason to
   relax the policies. The Windows production role split is not changed.
3. Require a separately isolated Redis instance on 127.0.0.1:16327, no workers,
   and audited absence of active integrations in the trial data (check
   metadata only). Do not share storage, print queues, service accounts,
   cookies or browser profiles with the original installation.
4. **Before any import**, enforce external network isolation at OS level:
   permit only this trial's loopback sockets; forbid access to production,
   device integrations and other listeners. No physical or cloud printing.
   The Python audit hook is an additional check only, not a sandbox: native
   libraries may not emit audit events. Never attest isolation without verifying it.
5. Reserve 127.0.0.1:18027 for this API. Use a separate offline SPA served on
   http://127.0.0.1:5178 in a clean browser profile. Compile it with explicit
   VITE_API_BASE_URL=http://127.0.0.1:18027, no telemetry, push or public DSN.
   Check served artifact hashes, browser requests, redirects and worker state.
   Do not use localhost defaults (which can target 18000), a production bundle
   or the production release receipt. Cross-origin requests must carry the
   exact browser Origin. WebSockets and non-allowlisted routes are denied.

## Operator-only entry point

Only after reviewing the above and obtaining separate launch approval, use a
dedicated child process with a minimal environment, no dotenv files, no
TESTING, and no existing application credentials. Supply TRIAL_SOURCE_SHA,
TRIAL_DB_PASSWORD, TRIAL_SECRET_KEY and TRIAL_ENCRYPTION_KEY through approved
process-only bindings, never command arguments or logs. Keys must be for the
trial and compatible with its MFA data; if unavailable, stop. Set
TRIAL_ISOLATION_CONFIRMED=1 only after the controls above are in place.
This is an operator acknowledgement, not automated proof.
Leave ENV unset or exactly local. Omit TESTING entirely, even if its value
would be 0. Preserve the genuine Windows directory variables, including WINDIR.
Use the full 40-character lowercase Git SHA, a nonempty trial password and
at least 32 characters for each key. The reported revision reflects the
supplied value; it does not independently establish checkout identity.
Failed startup and loss of the listener both result in nonzero exit.

From the backend directory with its dedicated Windows x64 CPython 3.11
virtual environment and verified clinic-native profile (WINDOWS_BACKEND_NATIVE.md):
`python -I -B app/core/local_trial.py`. Do not run a generic app.main listener
instead. Resolve python to the absolute path of the reviewed virtual environment
interpreter before invoking it. The launcher replaces its own environment, checks the actual engine
on checkout, then mounts the normal app behind a narrow route allowlist.
Authentication, MFA, CSRF, audit and existing authorization still apply.
Login/session operations may write the isolated DB. The registrar surface is
limited to reading doctors, departments and services; this is not full cart
acceptance. If MFA enrollment is requested, stop. Only existing trial factors
are supported; do not disable MFA or enroll through another system.

Even health probes must come from 127.0.0.1, use an allowed /api/v1 path,
Host 127.0.0.1:18027 and Origin http://127.0.0.1:5178. Requests carrying
Idempotency-Key are rejected. An ordinary address-bar visit is not a valid
cross-origin application check.

## Evidence and shutdown

Compare the served revision to the independently verified checkout and SPA.
Status/health alone do not prove the migration. Confirm an authorized registrar
sign-in with the actual second factor where required, roster and catalog reads,
and that external delivery, printing, business writes and startup jobs are
absent. Confirm the original 18000/5432 pair and 25432 remain unchanged.
If any prerequisite fails, stop only processes started for this trial. Keep
the trial cluster and original data intact. No restore, downgrade, opening
firewall rules, production restart, or automatic deployment is part of this PR.

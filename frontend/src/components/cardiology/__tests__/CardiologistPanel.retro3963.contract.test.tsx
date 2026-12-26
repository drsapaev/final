/**
 * RETRO-3963-01 (post-merge review 3968, P1) — fail-first, panel source
 * contract.
 *
 * A late appointment navigation (row click / view_emr / complete) must not
 * steal a NEWER patient selection made through any other authoritative
 * entry path while the appointment lookup or EMR fetch is still pending:
 *
 *  - handlePatientSearchPick, handleDoctorQueueStartVisit, completion
 *    deselect, the explicit cancel and unmount are authoritative selection
 *    changes: each invalidates outstanding navigation tickets.
 *  - URL hydration rechecks its ticket after every await and bails when the
 *    live committed selection is a DIFFERENT patient than the deep link
 *    (independent re-review: a shared ticket let the URL merge produce a
 *    hybrid record over a newer human selection).
 *  - loadEMR rechecks its ticket after each await (including the catch
 *    block), so a late EMR payload cannot be displayed under a newer
 *    patient selection.
 *  - Appointment and queue actions cannot start an EMR load before the
 *    guard commits the selection. The selection effect owns the only load.
 *  - The synchronous URL-appointment sync never touches the epoch: a
 *    background status refresh must not cancel an in-flight human click.
 *
 * Repo-precedent source-contract pattern (see
 * CardiologistPanel.patientIdentity.contract.test.tsx and
 * CardiologistPanel.retro3941.contract.test.tsx).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../..');

const readSource = (relPath: string) =>
  fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');

const panel = readSource('pages/CardiologistPanelUnified.tsx');

describe('RETRO-3963-01: every authoritative selection invalidates or owns the navigation epoch', () => {
  it.each([
    'handlePatientSearchPick', 'handleDoctorQueueStartVisit',
    'handleDoctorQueueOpenVisit', 'handleAppointmentRowClick',
  ])('%s defers the selection and EMR fetch to the leave guard', handler => {
    const start = panel.indexOf(`const ${handler} =`);
    const fn = panel.slice(start, panel.indexOf('\n  };', start));
    expect(fn).toContain('requestPatientSelection({');
    expect(fn).not.toContain('setSelectedPatient(');
    expect(fn).not.toContain('loadEMR(');
    expect(fn).not.toContain('setEmr(');
  });

  it('guards delayed queue callbacks and defers state writes to the confirmed transition', () => {
    const fn = panel.slice(panel.indexOf('const requestPatientSelection'), panel.indexOf('const handleAppointmentRowClick'));
    const guard = fn.indexOf('if (currentLocation.current !== location) return;');
    expect(guard).toBeGreaterThan(-1);
    expect(fn.indexOf('goToTab(tab, () => commitManualSelection(patient), { clearPatientLink: true })')).toBeGreaterThan(guard);
  });

  it('invalidates both pending lookups and EMR requests before committing any manual selection', () => {
    const fn = panel.slice(panel.indexOf('const commitManualSelection'), panel.indexOf('const requestPatientSelection'));
    const selection = fn.indexOf('setSelectedPatient(patient)');
    for (const line of ['previousTarget.current = null', 'lookupEpochRef.current += 1', 'navigationEpochRef.current += 1', 'setEmr(null)']) {
      expect(fn.indexOf(line)).toBeGreaterThan(-1);
      expect(selection).toBeGreaterThan(fn.indexOf(line));
    }
  });

  it('loadEMR rechecks its ticket after every await — including the catch block — so a late EMR cannot land on a newer selection', () => {
    const fn = panel.slice(
      panel.indexOf('const loadEMR = async'),
      panel.indexOf('// Сохранение EMR'),
    );
    // the epoch is captured OUTSIDE the try so the catch block can recheck too
    const epochDecl = fn.indexOf('const epoch = navigationEpochRef.current');
    const tryIdx = fn.indexOf('try {');
    expect(epochDecl).toBeGreaterThan(-1);
    expect(tryIdx).toBeGreaterThan(epochDecl);
    // The client resolves only after decoding the response. Both success
    // and rejection must pass the epoch check before the first write.
    expect((fn.match(/epoch !== navigationEpochRef\.current/g) ?? []).length).toBe(2);
    const fetchIdx = fn.indexOf('await apiClient.get(');
    expect(fetchIdx).toBeGreaterThan(tryIdx);
    const firstGuard = fn.indexOf('epoch !== navigationEpochRef.current');
    expect(firstGuard).toBeGreaterThan(fetchIdx);
    expect(fn.indexOf('setEmr(emrData)')).toBeGreaterThan(firstGuard);
    // the catch block rechecks before toasting (stale failure ≠ user-visible)
    const catchIdx = fn.indexOf('} catch (error: unknown) {');
    const catchGuard = fn.indexOf('epoch !== navigationEpochRef.current', catchIdx);
    const catchNotify = fn.indexOf('notify.error(', catchIdx);
    expect(catchGuard).toBeGreaterThan(catchIdx);
    expect(fn.indexOf('setEmr(null)', catchIdx)).toBeGreaterThan(catchGuard);
    expect(catchNotify).toBeGreaterThan(catchGuard);
  });

  it('loads the audit badge only from the committed selection effect', () => {
    expect(panel.match(/^\s*(?:await )?loadEMR\(/gm)).toHaveLength(1);
    expect(panel).toMatch(/if \(visitId && selectedPatient\) \{\s*loadEMR\(visitId\);/);
  });

  it('URL hydration bails when a newer human selection exists — live-selection guard plus epoch (independent re-review)', () => {
    const fn = panel.slice(
      panel.indexOf('const hydratePatientFromUrl'),
      panel.indexOf('useEffect(() => {', panel.indexOf('const hydratePatientFromUrl')),
    );
    // the live-selection guard reads the committed selection via the ref
    expect(fn).toContain('const liveSelectionIsOtherPatient = (): boolean =>');
    expect(fn).toContain('selectedPatientRef.current');
    // RETRO-3969-02: the failure path owns the same guard — four call sites
    // (entry / post-patient / post-visit + the catch before its toast).
    expect((fn.match(/liveSelectionIsOtherPatient\(\)/g) ?? []).length).toBe(4);
    // RETRO-3969-01: the guard was widened to the visit dimension — the
    // patient check is now combined with liveSelectionContradictsVisit()
    // at every site; the patient-identity semantics are unchanged.
    const entryGuard = fn.indexOf(
      'if (liveSelectionIsOtherPatient() || liveSelectionContradictsVisit()) return;',
    );
    const fetchIdx = fn.indexOf('await apiClient.get(');
    expect(entryGuard).toBeGreaterThan(-1);
    expect(fetchIdx).toBeGreaterThan(entryGuard);
    // epoch guards stay (newer intent took a ticket while fetching) — three
    // now: post-patient, post-visit, and the RETRO-3969-02 catch
    expect(fn).toContain('const epoch = navigationEpochRef.current');
    expect((fn.match(/epoch !== navigationEpochRef\.current/g) ?? []).length).toBe(3);
    // both post-await guards precede the identity merge — the RETRO-3969-02
    // catch adds its own combined guard AFTER the merge (failure path), so
    // the ordering invariant is computed over the pre-catch (success-path)
    // scope only
    const visitIdx = fn.indexOf('await apiClient.get(`/v2/emr/');
    expect(visitIdx).toBeGreaterThan(fetchIdx);
    expect(fn.slice(fetchIdx, visitIdx)).toContain('if (epoch !== navigationEpochRef.current) return;');
    expect(fn.slice(fetchIdx, visitIdx)).toContain('liveSelectionContradictsVisit()) return;');
    const catchStart = fn.indexOf('} catch (error: unknown) {');
    const preCatchScope = catchStart > -1 ? fn.slice(0, catchStart) : fn;
    const lastLiveGuard = preCatchScope.lastIndexOf(
      'if (liveSelectionIsOtherPatient() || liveSelectionContradictsVisit()) return;',
    );
    const selectIdx = fn.indexOf('setSelectedPatient((prev');
    expect(lastLiveGuard).toBeGreaterThan(visitIdx);
    expect(selectIdx).toBeGreaterThan(lastLiveGuard);
  });

  it('URL-appointment sync stays pure and never bumps the epoch (independent re-review)', () => {
    const fn = panel.slice(
      panel.indexOf('const matchingAppointment'),
      panel.indexOf('}, [appointments, linkTarget, patientIdFromUrl, visitIdFromUrl, setSelectedPatient]);'),
    );
    // the updater must be PURE: no render-phase side effects, and no epoch
    // bump — a background status refresh must not cancel an in-flight
    // human click (the pre-review-fix bump did exactly that).
    expect(fn).not.toContain('navigationEpochRef.current += 1');
    expect(fn).not.toContain('navigationEpochRef');
    expect(fn).toContain('return didChange ? nextPatient : prev;');
  });

  it('completion deselect and the explicit visit cancel invalidate in-flight tickets', () => {
    const completion = panel.slice(
      panel.indexOf('notify.success(tI18n(\'cardio.visit_completed\'))'),
      panel.indexOf('Автоматически вызвать следующего пациента'),
    );
    expect(completion).toContain('commitManualSelection(null)');
    expect(completion).toContain('clearPatientLinkParams(completedTabParams)');

    const cancel = panel.slice(
      panel.indexOf('onCancel={() => {'),
      panel.indexOf('onComplete={handleCompleteVisitFromEMR}'),
    );
    expect(cancel).toContain('goToTab(\'queue\', () => commitManualSelection(null), { clearPatientLink: true })');
    expect(cancel).not.toContain('setSelectedPatient(');
  });

  it('unmount invalidates every in-flight navigation ticket', () => {
    const refIdx = panel.indexOf('const navigationEpochRef = useRef(0)');
    const effect = panel.slice(refIdx, refIdx + 600);
    expect(effect).toContain('useEffect(() => () => { navigationEpochRef.current += 1; }, []);');
  });
});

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
 *  - The panel never awaits a second, competing document request. The
 *    keyed editor owns the document load. Opening a queue entry is
 *    synchronous and invalidates older lookups, while URL hydration and
 *    the three appointment lookups still check their navigation tickets.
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
  it('handlePatientSearchPick invalidates pending tickets before selecting', () => {
    const fn = panel.slice(
      panel.indexOf('const handlePatientSearchPick'),
      panel.indexOf('const handleDoctorQueueStartVisit'),
    );
    const bumpIdx = fn.indexOf('navigationEpochRef.current += 1');
    const selectIdx = fn.indexOf('setSelectedPatient({');
    expect(bumpIdx).toBeGreaterThan(-1);
    expect(selectIdx).toBeGreaterThan(bumpIdx);
  });

  it('handleDoctorQueueStartVisit invalidates pending tickets before selecting', () => {
    const fn = panel.slice(
      panel.indexOf('const handleDoctorQueueStartVisit'),
      panel.indexOf('const handleDoctorQueueOpenVisit'),
    );
    const bumpIdx = fn.indexOf('navigationEpochRef.current += 1');
    const selectIdx = fn.indexOf('setSelectedPatient({');
    expect(bumpIdx).toBeGreaterThan(-1);
    expect(selectIdx).toBeGreaterThan(bumpIdx);
  });

  it('invalidates older tickets before opening a queue visit synchronously', () => {
    const fn = panel.slice(
      panel.indexOf('const handleDoctorQueueOpenVisit'),
      panel.indexOf('const [focusStudy'),
    );
    const bump = fn.indexOf('navigationEpochRef.current += 1');
    const select = fn.indexOf('setSelectedPatient({');
    expect(bump).toBeGreaterThan(-1);
    expect(select).toBeGreaterThan(bump);
    expect(fn.indexOf('goToTab(\'visit\')')).toBeGreaterThan(select);
    expect(fn).not.toMatch(/\bawait\b/);
  });

  it('keeps one document owner keyed to the selected visit', () => {
    const tab = readSource('components/cardiology/VisitTab.tsx');
    // URL hydration still verifies the patient/visit pair before selecting.
    // Only the editor may own a copy of the document or its draft.
    expect(panel.match(/\/v2\/emr\//g)).toHaveLength(1);
    expect(panel).toContain('String(visit?.data?.patient_id) !== String(patientIdFromUrl)');
    expect(panel).not.toContain('const loadEMR =');
    expect(panel).not.toContain('setEmr(');
    expect(tab).not.toContain('cardio-emr-audit-badge');
    expect(tab).toContain('key={selectedPatient?.visit_id ?? \'no-visit\'}');
    expect(tab).toContain('visitId={selectedPatient?.visit_id ?? \'\'}');
  });

  it.each(['const handleAppointmentRowClick', 'case \'view_emr\':', 'case \'complete\':'])(
    'keeps selection and tab switch together after the last checked lookup in %s', start => {
      const handler = panel.slice(panel.indexOf(start));
      const open = handler.indexOf('goToTab(\'visit\')');
      const branch = handler.slice(0, open);
      const lastAwait = branch.lastIndexOf('await ');
      const guard = branch.lastIndexOf('epoch !== navigationEpochRef.current');
      expect(open).toBeGreaterThan(0);
      expect(lastAwait).toBeGreaterThan(0);
      expect(guard).toBeGreaterThan(lastAwait);
      expect(branch.indexOf('setSelectedPatient(')).toBeGreaterThan(guard);
    },
  );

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
      panel.indexOf('}, [appointments, patientIdFromUrl, visitIdFromUrl, setSelectedPatient]);'),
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
    expect(completion).toContain('navigationEpochRef.current += 1');
    expect(completion.indexOf('navigationEpochRef.current += 1')).toBeLessThan(
      completion.indexOf('setSelectedPatient(null)'),
    );

    const cancel = panel.slice(
      panel.indexOf('onCancel={() => {'),
      panel.indexOf('onComplete={handleCompleteVisitFromEMR}'),
    );
    const transition = cancel.indexOf('goToTab(\'queue\', () => {');
    const bump = cancel.indexOf('navigationEpochRef.current += 1');
    const clear = cancel.indexOf('setSelectedPatient(null)');
    expect(transition).toBeGreaterThan(-1);
    expect(bump).toBeGreaterThan(transition);
    expect(clear).toBeGreaterThan(bump);
    expect(cancel).not.toContain('setActiveTab(\'queue\')');
  });

  it('unmount invalidates every in-flight navigation ticket', () => {
    const refIdx = panel.indexOf('const navigationEpochRef = useRef(0)');
    const effect = panel.slice(refIdx, refIdx + 600);
    expect(effect).toContain('useEffect(() => () => { navigationEpochRef.current += 1; }, []);');
  });
});

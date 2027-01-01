import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { NotificationCenterProvider, useNotificationCenter } from '../contexts/NotificationCenterContext';

import { normalizeSource } from '../test/contracts/source-contract-helper';

const ROOT = path.resolve(process.cwd(), 'src');

const NOTIFICATION_FILES = [
  'contexts/NotificationCenterContext.tsx',
  'contexts/NotificationWebSocketContext.tsx',
  'components/notifications/NotificationInbox.tsx',
  'components/notifications/RoleNotificationCenter.tsx',
  'components/chat/NotificationPrompt.tsx'
];

// Note: per-panel GlobalNotificationCenter rendering was removed in commit
// 6adf9284 — GlobalNotificationCenter now lives only in App.tsx. The per-panel
// PANEL_FILES list was deleted when the test was updated to reflect the
// centralized architecture.

function read(filePath: string) {
  return normalizeSource(fs.readFileSync(path.join(ROOT, filePath), 'utf8'));
}

describe('notification guardrails', () => {
  it('keeps notification surfaces on the shared adapter path', () => {
    for (const filePath of NOTIFICATION_FILES) {
      const content = read(filePath);
      expect(content).not.toMatch(/from ['"]react-toastify['"]/);
      expect(content).not.toContain('alert(');
    }

    const prompt = read('components/chat/NotificationPrompt.tsx');
    expect(prompt).toContain('notify.warning(');
    expect(prompt).toContain('notify.error(');

    // Contract (commit 6adf9284): GlobalNotificationCenter is rendered ONCE
    // in App.tsx as the single, global notification entry point. The header
    // bell (HeaderNew) toggles the inbox via NotificationCenterContext.
    // Per-panel GlobalNotificationCenter rendering was intentionally removed
    // — each panel no longer needs its own instance.
    const app = read('App.tsx');
    expect(app).toContain('GlobalNotificationCenter');

    // PR-UI-13-1: the registrar fetch-loop guards (in-flight ref + 429 cooldown
    // ref) moved verbatim from RegistrarPanel.tsx into the extracted worklist
    // data lifecycle hook (useRegistrarWorklistData.ts). The contract intent —
    // the registrar surface keeps its duplicate-fetch/notification-loop
    // guards — is pinned against the panel + hook tree.
    const registrar = read('pages/RegistrarPanel.tsx');
    const registrarWorklist = read('pages/registrar/useRegistrarWorklistData.ts');
    expect(registrar).toContain('useRegistrarWorklistData({');
    expect(registrarWorklist).toContain('loadAppointmentsInFlightRef');
    expect(registrarWorklist).toContain('autoRefreshCooldownUntilRef');
  });

  it('keeps notification center loaders stable to avoid fetch loops', () => {
    const context = read('contexts/NotificationCenterContext.tsx');
    const roleCenter = read('components/notifications/RoleNotificationCenter.tsx');

    expect(context).toContain('const inboxRef = useRef(inbox);');
    expect(context).toContain('const unreadSnapshotRef = useRef(unreadSnapshot);');
    expect(context).toContain('return unreadSnapshotRef.current;');
    expect(context).toContain('return inboxRef.current;');

    // The loader also depends on stable merge callbacks. Check its identity
    // after a real provider update, regardless of how helpers are factored.
    const { result } = renderHook(useNotificationCenter, { wrapper: NotificationCenterProvider });
    const { loadNotifications, syncNotifications, refreshUnreadCounts } = result.current;
    act(() => {
      result.current.replaceNotifications([{ delivery_id: 'test-id', role: 'cardiologist' }], {
        role: 'cardiologist', unreadSnapshot: { total: 1 }
      });
    });
    expect(result.current.inbox).toHaveLength(1);
    expect(result.current.getUnreadCount('doctor')).toBe(1);
    expect(result.current.loadNotifications).toBe(loadNotifications);
    expect(result.current.syncNotifications).toBe(syncNotifications);
    expect(result.current.refreshUnreadCounts).toBe(refreshUnreadCounts);
    expect(context).not.toContain('[inbox, refreshUnreadCounts]');
    expect(context).not.toContain('[unreadSnapshot]');

    expect(roleCenter).toContain('useEffect(() => {');
    expect(roleCenter).toContain('[runLoadNotifications, userRole]');
  });

  it('keeps registrar table action visibility on backend-provided actions', () => {
    // PR-UI-09e-2: the EAT actions column moved verbatim to
    // appointmentsTableColumns.tsx — read-list follows the moved code.
    const table = read('components/tables/appointmentsTableColumns.tsx');

    expect(table).toContain('getBackendActionAvailability');
    expect(table).toContain('can_mark_paid');
    expect(table).toContain('can_start_visit');
    expect(table).toContain('can_print_ticket');
    expect(table).toContain('can_complete');
    expect(table).toContain('available_actions');
    expect(table).toContain('{canPay ? (');
    expect(table).not.toContain('{!isDoctorView && (() => {');
    const quote = String.fromCharCode(39);
    expect(table).not.toContain(
      'status === ' + quote + 'queued' + quote + ' && paymentStatus !== ' + quote + 'paid' + quote
    );
  });
});

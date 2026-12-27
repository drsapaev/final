import { describe, expect, it } from 'vitest';
import { getRouteChromeState } from '../routeSelectors';
import { sidebarTabSearch } from '../panelTabs';

describe('panel sidebar deep links', () => {
  it.each([
    ['/doctor', '?patientId=23', 'patients'],
    ['/doctor/cardiology', '?patientId=23&visitId=44', 'visit'],
    ['/doctor/cardiology', '?tab=bogus', 'queue'],
    ['/doctor/cardiology', '?tab=history', 'patients'],
    ['/doctor/dentistry', '?visit_id=44', 'visit'],
    ['/doctor/dentistry', '?tab=photos&patientId=23', 'photos'],
    ['/doctor/dentistry', '?tab=appointments', 'patients'],
    ['/doctor/dentistry', '?patientId=23&visitId=0', 'queue'],
    ['/doctor/dermatology', '?tab=appointments&visitId=44', 'visit'],
  ])('resolves %s%s to %s', (path, search, expected) => {
    expect(getRouteChromeState(path, search, { role: 'Doctor' }).activeSidebarItem).toBe(expected);
  });
});

describe('role-aware sidebar sections', () => {
  it('groups all admin routes once and uses distinct icons', () => {
    const chrome = getRouteChromeState('/admin', '', { role: 'Admin' });
    expect(chrome.sidebarSections).toHaveLength(6);
    expect(chrome.sidebarSections?.every(group => group.titleKey?.startsWith('nav.'))).toBe(true);
    expect(chrome.sidebarSections?.flatMap(group => group.items)).toEqual(chrome.sidebarItems);
    expect(new Set(chrome.sidebarItems.map(item => item.icon)).size).toBe(chrome.sidebarItems.length);
  });

  it('does not render an empty admin menu for a doctor', () => {
    const chrome = getRouteChromeState('/admin/file-management', '', { role: 'Doctor' });
    expect(chrome.hideSidebar).toBe(true);
    expect(chrome.activeSidebarItem).toBeNull();
    expect(chrome.sidebarItems).toHaveLength(0);
  });

  it.each([
    ['/admin/file-management', 'admin-integrations'],
    ['/admin/webhooks', 'admin-integrations'],
    ['/admin/cloud-printing', 'admin-integrations'],
    ['/admin/graphql-explorer', 'admin-integrations'],
    ['/admin/medical-equipment', 'admin-integrations'],
    ['/admin/integrations/telegram', 'admin-telegram-settings'],
    ['/admin/user-select', 'admin-users'],
    ['/clinical/pickup/12', null],
  ])('does not expose a hidden menu entry for %s', (path, parent) => {
    const chrome = getRouteChromeState(path, '', { role: 'Admin' });
    expect(chrome.activeSidebarItem).toBe(parent);
    expect(chrome.sidebarItems.some(item => item.to === path)).toBe(false);
    if (parent) expect(chrome.sidebarItems.some(item => item.id === parent)).toBe(true);
  });
});

describe('sidebar transition intent', () => {
  it('consumes the general doctor modal link but keeps unrelated filters', () => {
    expect(sidebarTabSearch('doctor', '?patientId=45&view=day', 'queue')).toBe('view=day&tab=queue');
  });
  it('does not attempt to leave a visit already selected by a link', () => {
    expect(sidebarTabSearch('cardiology', '?patientId=45&visitId=46', 'visit')).toBeNull();
  });
  it('keeps a specialist visit pair together and drops a malformed pair together', () => {
    expect(sidebarTabSearch('dentistry', '?patientId=45&visit_id=46', 'photos'))
      .toBe('patientId=45&visit_id=46&tab=photos');
    expect(sidebarTabSearch('dentistry', '?patientId=45&visitId=invalid', 'photos')).toBe('tab=photos');
  });
});

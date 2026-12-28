import { describe, expect, it } from 'vitest';
import { getRouteChromeState } from '../../../routing/routeSelectors';

describe('Admin overview and analytics share the shell menu', () => {
  it.each([
    ['/admin', 'admin-dashboard'],
    ['/admin/analytics', 'admin-analytics'],
  ])('keeps both destinations available on %s and marks the current one', (path, id) => {
    const chrome = getRouteChromeState(path, '', { role: 'Admin' });
    expect(chrome.hideSidebar).toBe(false);
    expect(chrome.activeSidebarItem).toBe(id);
    for (const target of ['/admin', '/admin/analytics']) {
      expect(chrome.sidebarItems.filter(item => item.to === target)).toHaveLength(1);
    }
  });
});

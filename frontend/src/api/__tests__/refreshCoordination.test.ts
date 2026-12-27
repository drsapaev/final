import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeRefreshGeneration, withRefreshTurn } from '../refreshCoordination';
import { tokenManager } from '../../utils/tokenManager';

describe('duplicate tab refresh coordination', () => {
  beforeEach(() => {
    let tail = Promise.resolve<unknown>(null);
    const request = vi.fn((_name: string, run: () => Promise<unknown>) => {
      tail = tail.then(run);
      return tail;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    tokenManager.setRefreshToken('SYNTHETIC-original');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
    localStorage.clear();
  });

  it('serializes two copies and never shares credentials with the losing tab', async () => {
    const previous = sessionStorage.getItem('clinic.rotation.id')!;
    const perform = vi.fn(async (rotated: () => void) => {
      rotated();
      tokenManager.setRefreshToken('SYNTHETIC-next');
      return 'success';
    });
    const attempt = () => withRefreshTurn(perform, () => 'spent');
    expect(await Promise.all([attempt(), attempt()])).toEqual(['success', 'spent']);
    expect(perform).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(localStorage)).not.toContain('SYNTHETIC');
    // A user may resume an old duplicate after the original tab closes.
    const current = sessionStorage.getItem('clinic.rotation.id')!;
    sessionStorage.setItem('clinic.rotation.id', previous);
    expect(await attempt()).toBe('spent');
    sessionStorage.setItem('clinic.rotation.id', current);
    expect(await attempt()).toBe('success');
  });

  it('does not consume the turn on transient failure or affect a later login', async () => {
    const spent = () => 'spent';
    expect(await withRefreshTurn(async () => 'failed', spent)).toBe('failed');
    const rotate = async (done: () => void) => { done(); return 'ok'; };
    expect(await withRefreshTurn(rotate, spent)).toBe('ok');
    expect(await withRefreshTurn(rotate, spent)).toBe('spent');
    tokenManager.clearAll();
    tokenManager.setRefreshToken('SYNTHETIC-replacement');
    expect(await withRefreshTurn(rotate, spent)).toBe('ok');
  });

  it('supports old sessions and missing Web Locks without retrying a successful rotation', async () => {
    vi.stubGlobal('navigator', {});
    const rotate = async (done: () => void) => { done(); return 'ok'; };
    const attempt = () => withRefreshTurn(rotate, () => 'spent');
    expect(await attempt()).toBe('ok');
    expect(await attempt()).toBe('spent');
    changeRefreshGeneration(false);
    expect(await attempt()).toBe('ok');
  });
});

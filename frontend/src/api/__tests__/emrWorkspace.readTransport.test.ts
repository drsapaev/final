import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getEMRWorkspace, getWorkspaceHistoryDocument } from '../emrWorkspace';

const { get, getUri, getAuthSessionGeneration } = vi.hoisted(() => ({
  get: vi.fn(),
  getUri: vi.fn(),
  getAuthSessionGeneration: vi.fn(),
}));

vi.mock('../client', () => ({
  apiClient: { get, getUri },
  getAuthSessionGeneration,
}));

const workspace = { visit: { id: 101 }, patient: { id: 201 }, history: [] };
const signed = { visit_id: 100, version: 2, recommendations: 'SYNTHETIC history' };

describe('workspace and signed history read transport', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getAuthSessionGeneration.mockReturnValue(37);
  });

  it.each(['same-origin', 'split-origin', 'unresolvable'] as const)(
    'uses the current session and no-store for both read endpoints (%s)',
    async mode => {
      const base = mode === 'same-origin' ? window.location.origin + '/api/v1'
        : mode === 'split-origin' ? 'https://synthetic-api.invalid/api/v1'
          : '/api/v1';
      getUri.mockImplementation(({ url }: { url: string }) => base + url);
      get.mockResolvedValueOnce({ data: workspace }).mockResolvedValueOnce({ data: signed });
      const signal = new AbortController().signal;
      expect(await getEMRWorkspace(101, 201, signal, 20)).toEqual(workspace);
      getAuthSessionGeneration.mockReturnValue(38);
      expect(await getWorkspaceHistoryDocument(101, 201, 100, 2)).toEqual(signed);

      const path = '/v2/emr/101/workspace';
      expect(getUri.mock.calls).toEqual([[{ url: path }], [{ url: path + '/history/100/2' }]]);
      expect(get).toHaveBeenCalledTimes(2);
      const [workspacePath, workspaceConfig] = get.mock.calls[0];
      const [signedPath, signedConfig] = get.mock.calls[1];
      expect(workspacePath).toBe(path);
      expect(signedPath).toBe(path + '/history/100/2');
      expect(workspaceConfig).toMatchObject({
        adapter: 'fetch', fetchOptions: { cache: 'no-store' },
        expectedAuthSessionGeneration: 37, params: { patient_id: 201, offset: 20 }, signal, silent: true,
      });
      expect(signedConfig).toMatchObject({
        adapter: 'fetch', fetchOptions: { cache: 'no-store' },
        expectedAuthSessionGeneration: 38, params: { patient_id: 201 }, silent: true,
      });
      for (const config of [workspaceConfig, signedConfig]) {
        if (mode === 'same-origin') expect(config.headers).toEqual({ 'Cache-Control': 'no-store' });
        else expect(config.headers).toBeUndefined();
        // Unlike record lookup, a missing workspace/source is a refusal,
        // not an empty read. Preserve the ordinary Axios status contract.
        for (const status of [200, 204, 299]) expect(config.validateStatus(status)).toBe(true);
        for (const status of [304, 401, 403, 404, 409, 500]) expect(config.validateStatus(status)).toBe(false);
      }
    },
  );

  it.each([
    { ...workspace, patient: { id: 202 } },
    { ...workspace, visit: { id: 102 } },
  ])('classifies a successful-HTTP workspace identity mismatch', async mismatched => {
    getUri.mockImplementation(({ url }: { url: string }) => window.location.origin + '/api/v1' + url);
    get.mockResolvedValueOnce({ data: mismatched });
    await expect(getEMRWorkspace(101, 201)).rejects.toMatchObject({ code: 'EMR_WORKSPACE_CONTEXT_MISMATCH' });
  });

  it.each([401, 403, 404, 409, 500])('preserves rejected HTTP %s for both reads', async status => {
    const failure = { response: { status, data: { detail: { code: 'SYNTHETIC' } } } };
    getUri.mockImplementation(({ url }: { url: string }) => window.location.origin + '/api/v1' + url);
    get.mockRejectedValue(failure);
    await expect(getEMRWorkspace(101, 201)).rejects.toBe(failure);
    await expect(getWorkspaceHistoryDocument(101, 201, 100, 2)).rejects.toBe(failure);
    expect(get).toHaveBeenCalledTimes(2);
  });
});

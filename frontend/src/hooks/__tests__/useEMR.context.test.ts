/**
 * Fail-first regression suite: EMR v2 context/cache ownership and structured
 * diagnosis wiring (audit 3886, round 18).
 *
 * - EMRCTX-FE-001   — switching the visit on a mounted hook hard-resets the
 *   clinical state and drops late resolutions of the previous visit.
 * - EMRCACHE-FE-001 — the module-global cache is scoped to the authenticated
 *   principal and cleared on a principal swap; anonymous state bypasses it.
 * - EMRCACHE-FE-002 — successful save/sign/amend refresh the cache, and a
 *   404 placeholder draft is never cached, so a remount after a save shows
 *   the saved canonical record instead of an empty draft.
 * - EMRDIAG-FE-001/002 — editing the visible main diagnosis text updates
 *   diagnosis.main (preserving icd10_code/secondary) and the visible ICD-10
 *   field reads/writes the canonical nested code, mirrored to the flat field.
 *
 * Red-first: on the pre-fix source every assertion below fails — the state
 * of the previous visit survived a visit switch, a late A-GET overwrote B,
 * the cache survived principal swaps, a 404 draft was cached and re-served
 * after a successful save, and the diagnosis callbacks replaced the whole
 * structured diagnosis object / edited only the flat ICD code.
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({ profile: { id: 1 } as { id: number } | null, generation: 1 }));

vi.mock('../../api/client', () => ({
    apiClient: { get: vi.fn(), post: vi.fn(), getUri: vi.fn() },
    setSessionInvalidationListener: vi.fn(),
    getAuthSessionGeneration: () => authState.generation,
}));

vi.mock('../../stores/auth', () => ({
    getState: () => ({ profile: authState.profile }),
}));

import { apiClient } from '../../api/client';
import { invalidateEMRCache, useEMR } from '../useEMR';

const apiClientMock = vi.mocked(apiClient);

const serverEmr = (visitId: number, overrides: Record<string, unknown> = {}) => ({
    id: 1,
    patient_id: 2,
    visit_id: visitId,
    version: 2,
    row_version: 5,
    status: 'in_progress',
    data: { complaints: `visit-${visitId} text`, specialty: 'therapy' },
    ...overrides,
});

async function renderLoadedHook(visitId: number, patientId?: string | number) {
    apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId) });
    const utils = renderHook((props: { visitId: number }) => useEMR(props.visitId, { specialty: 'therapy', patientId }), {
        initialProps: { visitId },
    });
    await waitFor(() => {
        expect(utils.result.current.emr).not.toBeNull();
    });
    return utils;
}

describe('stored patient context changes', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        authState.profile = { id: 1 };
    });

    it.each(['load', 'save', 'sign', 'amend'] as const)('blocks clinical actions after a %s denial', async (operation) => {
        const visitId = 820 + ['load', 'save', 'sign', 'amend'].indexOf(operation);
        const utils = await renderLoadedHook(visitId);
        const mismatch = { response: { status: 409, data: { detail: { code: 'PATIENT_CONTEXT_CHANGED' } } } };
        const request = operation === 'load' ? apiClientMock.get : apiClientMock.post;
        request.mockRejectedValueOnce(mismatch);

        await act(async () => {
            const hook = utils.result.current;
            const attempt = {
                load: () => hook.reloadFromServer(), save: () => hook.saveEMR(),
                sign: () => hook.signEMR(), amend: () => hook.amendEMR('Synthetic amendment'),
            }[operation];
            expect(await attempt()).toMatchObject({ accessDenied: true, status: 409 });
        });

        expect(utils.result.current).toMatchObject({
            accessDenied: true, patientContextChanged: true, emr: null, data: {}, conflict: null,
        });
        const postCalls = apiClientMock.post.mock.calls.length;
        await act(async () => {
            const hook = utils.result.current;
            expect(await hook.saveEMR()).toMatchObject({ accessDenied: true });
            expect(await hook.signEMR()).toMatchObject({ accessDenied: true });
            expect(await hook.amendEMR('Synthetic amendment')).toMatchObject({ accessDenied: true });
        });
        expect(apiClientMock.post).toHaveBeenCalledTimes(postCalls);

        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId) });
        await act(async () => { await utils.result.current.reloadFromServer(); });
        expect(utils.result.current).toMatchObject({
            accessDenied: false, patientContextChanged: false, emr: { visit_id: visitId },
        });
    });

    it.each(['template', 'section_template'])('undoes only the latest treatment insertion with its %s provenance', async source => {
        const { result } = await renderLoadedHook(source === 'template' ? 850 : 851);
        const original = { list: [{ id: 1 }], text: '  SYNTHETIC-ORIGINAL\n ' };
        act(() => result.current.setField('medications', original));
        const before = result.current.data;
        const insert = () => result.current.setField('medications', { ...original, text: 'SYNTHETIC-INSERT' },
            { source, templateId: 'synthetic-1', templateRevision: 3 });
        act(insert);
        expect(result.current.canUndoTreatmentInsertion).toBe(true);
        expect(result.current.data.content_sources).toEqual([expect.objectContaining({
            source, field: 'medications', template_id: 'synthetic-1', template_revision: 3,
        })]);
        act(() => result.current.undo());
        expect(result.current.canUndoTreatmentInsertion).toBe(false);
        expect(result.current.data).toEqual(before);
        act(insert);
        act(() => result.current.setField('notes', 'SYNTHETIC-LATER'));
        expect(result.current.canUndoTreatmentInsertion).toBe(false);
        act(() => result.current.setField('notes', 'SYNTHETIC-OTHER', { source, templateId: 'synthetic-2' }));
        expect(result.current.canUndoTreatmentInsertion).toBe(false);
    });

    it('ignores an earlier write response after a patient context denial', async () => {
        const visitId = 831;
        const utils = await renderLoadedHook(visitId);
        let respond!: (reply: { data: ReturnType<typeof serverEmr> }) => void;
        apiClientMock.post.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
        const sign = utils.result.current.signEMR;
        let pendingSign: ReturnType<typeof sign>;
        act(() => { pendingSign = sign(); });

        apiClientMock.get.mockRejectedValueOnce({
            response: { status: 409, data: { detail: { code: 'PATIENT_CONTEXT_CHANGED' } } },
        });
        await act(async () => { await utils.result.current.reloadFromServer(); });
        await act(async () => {
            respond({ data: serverEmr(visitId, { status: 'signed' }) });
            expect(await pendingSign).toBeNull();
        });
        expect(utils.result.current).toMatchObject({ patientContextChanged: true, emr: null });
        apiClientMock.get.mockResolvedValueOnce({ status: 404 });
        await act(async () => { await utils.result.current.reloadFromServer(); });
        expect(utils.result.current).toMatchObject({ patientContextChanged: true, emr: null });
    });

    it('identifies the selected patient in the canonical save request', async () => {
        const visitId = 832;
        const utils = await renderLoadedHook(visitId, '2');
        apiClientMock.post.mockResolvedValueOnce({ data: serverEmr(visitId) });
        await act(async () => { await utils.result.current.saveEMR(); });
        expect(apiClientMock.post).toHaveBeenCalledWith(`/v2/emr/${visitId}`, {
            data: expect.objectContaining({ complaints: `visit-${visitId} text` }),
            row_version: 5, client_session_id: expect.any(String), is_draft: true, expected_patient_id: 2,
        }, { expectedAuthSessionGeneration: authState.generation });
    });
});

describe('EMRCTX-FE-001: visit switch hard-resets and drops late resolutions', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        authState.profile = { id: 1 };
    });

    it('clears the previous visit data/dirty state when the visit changes', async () => {
        const utils = await renderLoadedHook(10);
        act(() => {
            utils.result.current.setField('complaints', 'dirty A edit');
        });
        expect(utils.result.current.isDirty).toBe(true);

        // Switch the same mounted hook to visit B with a deferred GET
        let resolveB!: (v: { status: number; data: unknown }) => void;
        apiClientMock.get.mockImplementationOnce(
            () => new Promise((resolve) => { resolveB = resolve; }),
        );
        act(() => {
            utils.rerender({ visitId: 11 });
        });

        // Previous visit's clinical text must not remain under visit B
        expect(utils.result.current.data.complaints).toBeUndefined();
        expect(utils.result.current.isDirty).toBe(false);

        await act(async () => {
            resolveB({ status: 200, data: serverEmr(11) });
            await new Promise<void>((r) => setTimeout(r, 0));
        });
        expect(utils.result.current.data.complaints).toBe('visit-11 text');
    });

    it('drops a late resolution of the previous visit that arrives after the new visit loaded', async () => {
        // NOTE: the emrCache is module-global and survives across tests —
        // always use fresh visit ids so earlier tests can never serve a
        // cache hit here.
        const utils = await renderLoadedHook(40);

        // Old visit's pending refresh resolves AFTER the switch
        let resolveOldA!: (v: { status: number; data: unknown }) => void;
        apiClientMock.get.mockImplementationOnce(
            () => new Promise((resolve) => { resolveOldA = resolve; }),
        );
        await act(async () => {
            // not awaited to completion: the deferred GET stays pending
            void utils.result.current.loadEMR(true);
        });
        expect(typeof resolveOldA).toBe('function');

        // Switch to B (B loads fast)
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(41) });
        act(() => {
            utils.rerender({ visitId: 41 });
        });
        await waitFor(() => {
            expect(utils.result.current.data.complaints).toBe('visit-41 text');
        });

        // The late A resolution must NOT overwrite B
        await act(async () => {
            resolveOldA({ status: 200, data: serverEmr(40) });
            await new Promise<void>((r) => setTimeout(r, 0));
        });
        expect(utils.result.current.data.complaints).toBe('visit-41 text');
    });
});

describe('M13: reopening a visit while its previous read is still pending', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        authState.profile = { id: 1 };
    });

    it.each([500, 403, 409])('attributes a joined pending GET refusal (%s) to the reopened editor', async status => {
        const visitId = 860 + status;
        let rejectRead!: (error: unknown) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }));
        const original = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledTimes(1));
        original.unmount();

        // Opening the same visit again while its original read is in flight
        // joins the cache promise, as the real keyed EMR editor does.
        const reopened = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        expect(apiClientMock.get).toHaveBeenCalledTimes(1);
        expect(reopened.result.current.emr).toBeNull();
        const pendingRead = reopened.result.current.loadEMR(true);
        const failure = { message: 'Synthetic read failure', response: {
            status, data: { detail: status === 409 ? { code: 'PATIENT_CONTEXT_CHANGED' } : 'synthetic refusal' },
        } };
        // Attach a rejection handler before releasing the deferred request.
        const outcome = pendingRead.catch(error => error);
        await act(async () => {
            rejectRead(failure);
            const result = await outcome;
            if (status === 500) expect(result).toEqual(failure);
            else expect(result).toMatchObject({ accessDenied: true, status });
        });

        expect(apiClientMock.get).toHaveBeenCalledTimes(1); // no implicit retry
        expect(reopened.result.current.emr).toBeNull();
        expect(reopened.result.current.data.complaints).toBeUndefined();
        if (status === 500) {
            // Neither an eternal skeleton nor a fictional empty draft.
            expect(reopened.result.current.error).toBe('Synthetic read failure');
            expect(reopened.result.current.accessDenied).toBe(false);
        } else {
            expect(reopened.result.current.accessDenied).toBe(true);
            expect(await reopened.result.current.saveEMR()).toMatchObject({ accessDenied: true });
            expect(reopened.result.current.patientContextChanged).toBe(status === 409);
        }
        expect(apiClientMock.post).not.toHaveBeenCalled();

        // Only the doctor's explicit retry reads the authoritative record.
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, {
            data: { complaints: 'SYNTHETIC saved draft from this visit', specialty: 'therapy' },
        }) });
        await act(async () => { await reopened.result.current.reloadFromServer(); });
        expect(apiClientMock.get).toHaveBeenCalledTimes(2);
        expect(reopened.result.current).toMatchObject({
            accessDenied: false, patientContextChanged: false, isDirty: false,
            emr: { patient_id: 2, visit_id: visitId },
            data: { complaints: 'SYNTHETIC saved draft from this visit' },
        });
        expect(reopened.result.current.error).toBeFalsy();
        expect(apiClientMock.post).not.toHaveBeenCalled();
    });

    it.each([200, 404, 403])('quarantines newer cached data after an earlier GET denies access, rechecks (%s)', async status => {
        const visitId = 2000 + status;
        const editor = await renderLoadedHook(visitId, 2);
        let rejectOld!: (error: unknown) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
        const old = editor.result.current.loadEMR(true);
        // EchoForm invalidates this cache after saving; another refresh can
        // therefore start before the older GET finishes.
        invalidateEMRCache(visitId);
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, {
            row_version: 6, data: { complaints: 'SYNTHETIC newer saved draft', specialty: 'therapy' },
        }) });
        await act(async () => { await editor.result.current.loadEMR(true); });
        expect(editor.result.current.rowVersion).toBe(6);
        expect(editor.result.current.data.complaints).toBe('SYNTHETIC newer saved draft');

        // Assert cache preservation separately from UI authorization.
        // Instrument only the exact module-cache key during the old denial;
        // never read or display the private cache through a new public API.
        const cacheKey = `1:${visitId}:2:therapy`;
        const cacheSet = vi.spyOn(Map.prototype, 'set');
        const cacheDelete = vi.spyOn(Map.prototype, 'delete');
        try {
            await act(async () => {
                rejectOld({ response: { status: 403, data: { detail: 'synthetic denial' } } });
                expect(await old).toMatchObject({ accessDenied: true, status: 403 });
            });
            expect(cacheDelete).not.toHaveBeenCalledWith(cacheKey);
            expect(cacheSet).toHaveBeenCalledWith(cacheKey, expect.objectContaining({
                requiresRevalidation: true,
                data: expect.objectContaining({ row_version: 6, visit_id: visitId, patient_id: 2 }),
            }));
        } finally {
            cacheDelete.mockRestore();
            cacheSet.mockRestore();
        }
        // Keeping a cache entry is NOT granting access; an ambiguously
        // ordered denial must still lock the existing editor.
        expect(editor.result.current.accessDenied).toBe(true);
        expect(await editor.result.current.saveEMR()).toMatchObject({ accessDenied: true });
        expect(apiClientMock.post).not.toHaveBeenCalled();
        expect(apiClientMock.get).toHaveBeenCalledTimes(3);
        editor.unmount();

        // Even the explicit non-forced cache path cannot reveal the
        // quarantined version. It must wait for fresh permission evidence.
        const reopened = renderHook(() => useEMR(visitId, {
            specialty: 'therapy', patientId: 2, autoLoad: false,
        }));
        let finish!: () => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise((resolve, reject) => {
            finish = status === 403
                ? () => reject({ response: { status, data: { detail: 'synthetic still denied' } } })
                : () => resolve({ status, data: serverEmr(visitId, {
                    row_version: 7, data: { complaints: 'SYNTHETIC reauthorized draft', specialty: 'therapy' },
                }) });
        }));
        const read = reopened.result.current.loadEMR();
        expect(apiClientMock.get).toHaveBeenCalledTimes(4);
        expect(reopened.result.current.emr).toBeNull();
        expect(reopened.result.current.data.complaints).toBeUndefined();
        await act(async () => {
            finish();
            await read;
        });
        if (status === 200) {
            expect(reopened.result.current.rowVersion).toBe(7);
            expect(reopened.result.current.data.complaints).toBe('SYNTHETIC reauthorized draft');
            expect(reopened.result.current.accessDenied).toBe(false);
        } else {
            expect(reopened.result.current.data.complaints).not.toBe('SYNTHETIC newer saved draft');
            // A 404 after a denial cannot distinguish absent EMR from
            // missing visit, so only a canonical authorized 200 may unlock.
            expect(reopened.result.current.accessDenied).toBe(true);
        }
        expect(apiClientMock.post).not.toHaveBeenCalled();
        reopened.unmount();

        // A denied or 404 recheck must not restore the old saved snapshot
        // in the cache via the pending-entry finally block.
        if (status !== 200) {
            apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, {
                row_version: 8, data: { complaints: 'SYNTHETIC next authorized draft', specialty: 'therapy' },
            }) });
            const next = renderHook(() => useEMR(visitId, {
                specialty: 'therapy', patientId: 2, autoLoad: false,
            }));
            await act(async () => { await next.result.current.loadEMR(); });
            expect(apiClientMock.get).toHaveBeenCalledTimes(5);
            expect(next.result.current.rowVersion).toBe(8);
            expect(next.result.current.data.complaints).toBe('SYNTHETIC next authorized draft');
            expect(apiClientMock.post).not.toHaveBeenCalled();
        }
    });

    it.each([200, 404])('a GET started before denial cannot restore access on late %s', async status => {
        const visitId = 3000 + status;
        const editor = await renderLoadedHook(visitId, 2);
        let rejectOlder!: (error: unknown) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise((_, reject) => { rejectOlder = reject; }));
        const older = editor.result.current.loadEMR(true);
        invalidateEMRCache(visitId);
        let resolvePending!: (value: { status: number; data: ReturnType<typeof serverEmr> }) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise(resolve => { resolvePending = resolve; }));
        const pending = editor.result.current.loadEMR(true);
        expect(apiClientMock.get).toHaveBeenCalledTimes(3);
        await act(async () => {
            rejectOlder({ response: { status: 403, data: { detail: 'synthetic denied' } } });
            expect(await older).toMatchObject({ accessDenied: true, status: 403 });
        });
        expect(editor.result.current.accessDenied).toBe(true);
        await act(async () => {
            resolvePending({ status, data: serverEmr(visitId, { row_version: 6,
                data: { complaints: 'SYNTHETIC pre-denial read', specialty: 'therapy' },
            }) });
            expect(await pending).toMatchObject({ accessDenied: true, status: 403 });
        });
        expect(editor.result.current.accessDenied).toBe(true);
        expect(editor.result.current.rowVersion).toBe(5);
        expect(editor.result.current.data.complaints).toBe(`visit-${visitId} text`);
        expect(await editor.result.current.saveEMR()).toMatchObject({ accessDenied: true });
        expect(apiClientMock.post).not.toHaveBeenCalled();

        // A new GET is not an unlock by itself: 404 remains blocked.
        apiClientMock.get.mockResolvedValueOnce({ status: 404, data: { detail: 'Visit not found' } });
        await act(async () => {
            expect(await editor.result.current.reloadFromServer()).toMatchObject({ accessDenied: true, status: 403 });
        });
        expect(editor.result.current.accessDenied).toBe(true);
        expect(editor.result.current.data.complaints).toBe(`visit-${visitId} text`);
        // Only a newly authorized canonical record reestablishes this context.
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, { row_version: 7 }) });
        await act(async () => { await editor.result.current.reloadFromServer(); });
        expect(editor.result.current.accessDenied).toBe(false);
        expect(editor.result.current.rowVersion).toBe(7);
        expect(apiClientMock.get).toHaveBeenCalledTimes(5);
        expect(apiClientMock.post).not.toHaveBeenCalled();
    });

    it.each(['save', 'sign', 'amend'] as const)('late %s ACK cannot erase the visit access denial or populate reusable cache', async operation => {
        const visitId = 3500 + ['save', 'sign', 'amend'].indexOf(operation);
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, {
            status: operation === 'amend' ? 'signed' : 'in_progress',
        }) });
        const editor = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await waitFor(() => expect(editor.result.current.emr).not.toBeNull());
        if (operation !== 'amend') {
            act(() => editor.result.current.setField('complaints', 'SYNTHETIC dirty draft'));
        }
        let rejectRead!: (error: unknown) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }));
        const refresh = editor.result.current.loadEMR(true);
        let ack!: (value: { data: ReturnType<typeof serverEmr> }) => void;
        apiClientMock.post.mockImplementationOnce(() => new Promise(resolve => { ack = resolve; }));
        let write!: Promise<unknown>;
        await act(async () => {
            const hook = editor.result.current;
            write = operation === 'save' ? hook.saveEMR()
                : operation === 'sign' ? hook.signEMR()
                : hook.amendEMR('Synthetic amendment', { data: { complaints: 'SYNTHETIC amendment' } });
        });
        expect(apiClientMock.post).toHaveBeenCalledTimes(1);
        await act(async () => {
            rejectRead({ response: { status: 403, data: { detail: 'synthetic denied' } } });
            expect(await refresh).toMatchObject({ accessDenied: true });
        });
        expect(editor.result.current.accessDenied).toBe(true);
        await act(async () => {
            ack({ data: serverEmr(visitId, { row_version: 6,
                status: operation === 'sign' ? 'signed' : operation === 'amend' ? 'amended' : 'in_progress',
                data: { complaints: 'SYNTHETIC late acknowledgement', specialty: 'therapy' },
            }) });
            expect(await write).toBeNull();
        });
        expect(editor.result.current.accessDenied).toBe(true);
        expect(editor.result.current.rowVersion).toBe(5);
        if (operation !== 'amend') {
            expect(editor.result.current.data.complaints).toBe('SYNTHETIC dirty draft');
            expect(editor.result.current.isDirty).toBe(true);
        }
        expect(editor.result.current.data.complaints).not.toBe('SYNTHETIC late acknowledgement');
        expect(await editor.result.current.saveEMR()).toMatchObject({ accessDenied: true });
        expect(apiClientMock.post).toHaveBeenCalledTimes(1);
        editor.unmount();

        // No non-forced cache read can use the old write's acknowledgment.
        const reopened = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2, autoLoad: false }));
        apiClientMock.get.mockResolvedValueOnce({ status: 404, data: { detail: 'Visit not found' } });
        await act(async () => {
            expect(await reopened.result.current.loadEMR()).toMatchObject({ accessDenied: true });
        });
        expect(reopened.result.current.accessDenied).toBe(true);
        expect(reopened.result.current.emr).toBeNull();
        expect(apiClientMock.get).toHaveBeenCalledTimes(3);
        expect(apiClientMock.post).toHaveBeenCalledTimes(1);
        // The server may actually have committed the POST. Explicit authorized
        // readback, not a repeat mutation, resolves the recorded state.
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, { row_version: 6,
            status: operation === 'sign' ? 'signed' : operation === 'amend' ? 'amended' : 'in_progress',
            data: { complaints: 'SYNTHETIC canonical readback', specialty: 'therapy' },
        }) });
        await act(async () => { await reopened.result.current.reloadFromServer(); });
        expect(reopened.result.current.accessDenied).toBe(false);
        expect(reopened.result.current.rowVersion).toBe(6);
        expect(reopened.result.current.data.complaints).toBe('SYNTHETIC canonical readback');
        expect(apiClientMock.get).toHaveBeenCalledTimes(4);
        expect(apiClientMock.post).toHaveBeenCalledTimes(1);
    });

    it('ordinary first 404 for another visit still allows creating a new draft', async () => {
        const visitId = 3600;
        apiClientMock.get.mockResolvedValueOnce({ status: 404, data: { detail: 'EMR not found' } });
        const editor = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await waitFor(() => expect(editor.result.current.emr).not.toBeNull());
        expect(editor.result.current.accessDenied).toBe(false);
        act(() => editor.result.current.setField('complaints', 'SYNTHETIC new draft'));
        apiClientMock.post.mockResolvedValueOnce({ data: serverEmr(visitId, {
            row_version: 1, status: 'draft', data: { complaints: 'SYNTHETIC new draft', specialty: 'therapy' },
        }) });
        await act(async () => { await editor.result.current.saveEMR(); });
        expect(apiClientMock.post).toHaveBeenCalledExactlyOnceWith(`/v2/emr/${visitId}`, expect.objectContaining({
            expected_patient_id: 2, row_version: 0, is_draft: true,
            data: expect.objectContaining({ complaints: 'SYNTHETIC new draft' }),
        }), { expectedAuthSessionGeneration: authState.generation });
        expect(editor.result.current.rowVersion).toBe(1);
        expect(editor.result.current.isDirty).toBe(false);
    });

    it('reopening joins a successful in-flight read and displays the correct stored draft', async () => {
        const visitId = 1450;
        let resolveRead!: (value: { status: number; data: ReturnType<typeof serverEmr> }) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
        const original = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledTimes(1));
        original.unmount();
        const reopened = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await act(async () => {
            resolveRead({ status: 200, data: serverEmr(visitId, {
                data: { complaints: 'SYNTHETIC canonical draft', specialty: 'therapy' },
            }) });
        });
        await waitFor(() => expect(reopened.result.current.emr).toMatchObject({
            visit_id: visitId, patient_id: 2,
        }));
        expect(reopened.result.current.data.complaints).toBe('SYNTHETIC canonical draft');
        expect(reopened.result.current.isDirty).toBe(false);
        expect(apiClientMock.get).toHaveBeenCalledTimes(1);
        expect(apiClientMock.post).not.toHaveBeenCalled();
    });
});

describe('EMRCACHE-FE-002: writes refresh the cache; 404 placeholders are not cached', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        authState.profile = { id: 1 };
    });

    it('a remount after a successful save shows the saved record, not the 404 draft', async () => {
        // First mount: 404 -> empty draft (must NOT be cached)
        apiClientMock.get.mockResolvedValueOnce({ status: 404, data: { detail: 'not found' } });
        const first = renderHook(() => useEMR(20, { specialty: 'therapy' }));
        await waitFor(() => {
            expect(first.result.current.emr).not.toBeNull();
        });
        expect(first.result.current.rowVersion).toBe(0);

        // Doctor types and saves successfully
        apiClientMock.post.mockResolvedValueOnce({
            status: 200,
            data: serverEmr(20, { row_version: 1, data: { complaints: 'saved clinical text', specialty: 'therapy' } }),
        });
        act(() => {
            first.result.current.setField('complaints', 'saved clinical text');
        });
        await act(async () => {
            await first.result.current.saveEMR({ isDraft: false });
        });
        first.unmount();

        // An explicit cache read still sees the successful save.
        const second = renderHook(() => useEMR(20, { specialty: 'therapy', autoLoad: false }));
        await act(async () => { await second.result.current.loadEMR(); });
        await waitFor(() => {
            expect(second.result.current.emr).not.toBeNull();
        });
        expect(second.result.current.data.complaints).toBe('saved clinical text');
        expect(second.result.current.rowVersion).toBe(1);
        expect(apiClientMock.get).toHaveBeenCalledTimes(1); // only the original 404 GET
        second.unmount();

        // Reopening from the queue must not return that snapshot if another
        // tab has since saved a new version. Never show stale text while waiting.
        let finish!: (response: { status: number; data: unknown }) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const reopened = renderHook(() => useEMR(20, { specialty: 'therapy' }));
        expect(reopened.result.current.emr).toBeNull();
        expect(apiClientMock.get).toHaveBeenCalledTimes(2);
        await act(async () => {
            finish({ status: 200, data: serverEmr(20, {
                row_version: 2, data: { complaints: 'DEV-DEMO newer', specialty: 'therapy' },
            }) });
        });
        expect(reopened.result.current.data.complaints).toBe('DEV-DEMO newer');
        expect(reopened.result.current.rowVersion).toBe(2);
    });

    it('a 404-only session never serves a cached empty draft on remount', async () => {
        apiClientMock.get.mockResolvedValueOnce({ status: 404, data: { detail: 'not found' } });
        const first = renderHook(() => useEMR(21, { specialty: 'therapy' }));
        await waitFor(() => {
            expect(first.result.current.emr).not.toBeNull();
        });
        first.unmount();

        // Remount without any save: the hook must re-query the server
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(21) });
        const second = renderHook(() => useEMR(21, { specialty: 'therapy' }));
        await waitFor(() => {
            expect(second.result.current.emr).not.toBeNull();
        });
        expect(apiClientMock.get).toHaveBeenCalledTimes(2);
        expect(second.result.current.data.complaints).toBe('visit-21 text');
    });
});

describe('M13.10: save and reopen an explicitly transferred previous-visit field', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        authState.profile = { id: 1 };
        authState.generation = 20;
    });

    it('preserves mocked canonical source provenance in the new visit without posting to the signed source or promoting history into the current plan', async () => {
        const sourceVisit = 4400;
        const targetVisit = 4401;
        const patientId = 2;
        const source = serverEmr(sourceVisit, {
            id: 901, version: 3, row_version: 7, status: 'signed',
            data: { specialty: 'therapy', recommendations: 'SYNTHETIC signed prior plan' },
        });
        const readConfig = expect.objectContaining({
            adapter: 'fetch', fetchOptions: { cache: 'no-store' }, expectedAuthSessionGeneration: 20,
        });

        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: source });
        const previous = renderHook(() => useEMR(sourceVisit, { specialty: 'therapy', patientId }));
        await waitFor(() => expect(previous.result.current.rowVersion).toBe(7));
        expect(previous.result.current.isSigned).toBe(true);
        expect(previous.result.current.data.recommendations).toBe('SYNTHETIC signed prior plan');
        previous.unmount();

        apiClientMock.get.mockResolvedValueOnce({ status: 404, data: { detail: 'EMR not found' } });
        const editor = renderHook(() => useEMR(targetVisit, { specialty: 'therapy', patientId }));
        await waitFor(() => expect(editor.result.current.emr).not.toBeNull());
        expect(editor.result.current.rowVersion).toBe(0);
        expect(editor.result.current.data.recommendations).not.toBe('SYNTHETIC signed prior plan');
        expect(editor.result.current.isSigned).toBe(false);
        // Same field shape emitted by WorkspaceSidePanel after explicit selection;
        // the actual selection/confirmation interaction is covered in VisitTypeControls.
        const selected = {
            field: 'recommendations', source_visit_id: sourceVisit,
            source_version: 3, source_document_id: 901, source_patient_id: patientId,
            // Deliberately different preview metadata to distinguish a
            // submitted selection from the canonical ACK, not a UI defect.
            source_visit_date: '1999-01-01', text: 'SYNTHETIC client preview',
            confirmed_current: false,
        };
        const input = { mode: 'follow_up', transferred_fields: [selected] };
        act(() => {
            editor.result.current.setField('recommendations', 'SYNTHETIC current plan');
            editor.result.current.setField('follow_up', input);
        });
        expect(editor.result.current.isDirty).toBe(true);
        expect(apiClientMock.post).not.toHaveBeenCalled();

        // Model the server's canonical TransferredField response (actual
        // server validation is exercised separately in test_emr_workspace.py).
        const canonical = { ...input, transferred_fields: [{
            ...selected, source_visit_date: '2026-12-01', text: 'SYNTHETIC signed prior plan',
            transferred_by: 1, transferred_at: '2026-12-03T10:00:00Z',
        }] };
        const saved = serverEmr(targetVisit, {
            id: 902, version: 1, row_version: 1, status: 'draft',
            data: { specialty: 'therapy', recommendations: 'SYNTHETIC current plan', follow_up: canonical },
        });
        apiClientMock.post.mockResolvedValueOnce({ status: 200, data: saved });
        await act(async () => { expect(await editor.result.current.saveEMR()).toMatchObject({
            id: 902, visit_id: targetVisit, patient_id: patientId, status: 'draft', row_version: 1,
        }); });
        expect(apiClientMock.post).toHaveBeenCalledExactlyOnceWith(`/v2/emr/${targetVisit}`, expect.objectContaining({
            data: expect.objectContaining({ recommendations: 'SYNTHETIC current plan', follow_up: input }),
            expected_patient_id: patientId, row_version: 0, is_draft: true, client_session_id: expect.any(String),
        }), { expectedAuthSessionGeneration: 20 });
        expect(editor.result.current.data.follow_up).toEqual(canonical);
        expect(editor.result.current.data.recommendations).toBe('SYNTHETIC current plan');
        expect(editor.result.current.rowVersion).toBe(1);
        expect(editor.result.current.isDirty).toBe(false);
        editor.unmount();

        // Reopening the signed source must read that visit, not the new draft.
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: source });
        const reopenedSource = renderHook(() => useEMR(sourceVisit, { specialty: 'therapy', patientId }));
        await waitFor(() => expect(reopenedSource.result.current.rowVersion).toBe(7));
        expect(reopenedSource.result.current.emr).toMatchObject({ id: 901, visit_id: sourceVisit, patient_id: patientId });
        expect(reopenedSource.result.current.isSigned).toBe(true);
        expect(reopenedSource.result.current.data.recommendations).toBe('SYNTHETIC signed prior plan');
        expect(reopenedSource.result.current.data.follow_up).toBeUndefined();
        reopenedSource.unmount();

        // A queue reopen of the target reads the server again, not just its save ACK cache.
        let readTarget!: (value: { status: number; data: typeof saved }) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise(resolve => { readTarget = resolve; }));
        const reopenedTarget = renderHook(() => useEMR(targetVisit, { specialty: 'therapy', patientId }));
        expect(reopenedTarget.result.current.emr).toBeNull();
        expect(reopenedTarget.result.current.data.follow_up).toBeUndefined();
        expect(apiClientMock.get).toHaveBeenCalledTimes(4);
        expect(apiClientMock.get).toHaveBeenNthCalledWith(1, `/v2/emr/${sourceVisit}`, readConfig);
        expect(apiClientMock.get).toHaveBeenNthCalledWith(2, `/v2/emr/${targetVisit}`, readConfig);
        expect(apiClientMock.get).toHaveBeenNthCalledWith(3, `/v2/emr/${sourceVisit}`, readConfig);
        expect(apiClientMock.get).toHaveBeenNthCalledWith(4, `/v2/emr/${targetVisit}`, readConfig);
        await act(async () => { readTarget({ status: 200, data: saved }); });
        expect(reopenedTarget.result.current.emr).toMatchObject({
            id: 902, visit_id: targetVisit, patient_id: patientId, status: 'draft', row_version: 1,
        });
        expect(reopenedTarget.result.current.data.follow_up).toEqual(canonical);
        expect(reopenedTarget.result.current.data.recommendations).toBe('SYNTHETIC current plan');
        expect(reopenedTarget.result.current.rowVersion).toBe(1);
        expect(reopenedTarget.result.current.isDirty).toBe(false);
        expect(reopenedTarget.result.current.isSigned).toBe(false);
        expect(apiClientMock.post).toHaveBeenCalledTimes(1);
    });
});

describe('EMRCACHE-FE-001: principal-scoped cache', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('clears the cache and re-queries the server when the principal changes', async () => {
        authState.profile = { id: 1 };
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(30) });
        const first = renderHook(() => useEMR(30, { specialty: 'therapy' }));
        await waitFor(() => {
            expect(first.result.current.emr).not.toBeNull();
        });
        first.unmount();

        // Principal swap (logout + login as another user, no page reload)
        authState.profile = { id: 2 };
        apiClientMock.get.mockRejectedValueOnce({ response: { status: 403, data: { detail: 'forbidden' } } });
        const second = renderHook(() => useEMR(30, { specialty: 'therapy' }));
        await waitFor(() => {
            expect(apiClientMock.get).toHaveBeenCalledTimes(2);
        });

        // The second principal must never see principal 1's cached record:
        // the server is queried and its 403 stands; no cached PHI leaks.
        await waitFor(() => {
            expect(second.result.current.accessDenied).toBe(true);
        });
        expect(second.result.current.data.complaints).toBeUndefined();
    });

    it('bypasses the cache entirely for anonymous state', async () => {
        authState.profile = null;
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(31) });
        const utils = renderHook(() => useEMR(31, { specialty: 'therapy' }));
        await waitFor(() => {
            expect(utils.result.current.emr).not.toBeNull();
        });
        expect(utils.result.current.data.complaints).toBe('visit-31 text');
    });
});

describe('M13: network-only EMR GET bound to the current login', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        authState.profile = { id: 1 };
        authState.generation = 10;
    });

    const freshConfig = (generation: number) => expect.objectContaining({
        adapter: 'fetch', fetchOptions: { cache: 'no-store' },
        expectedAuthSessionGeneration: generation,
        validateStatus: expect.any(Function),
    });

    it.each(['same-origin', 'cross-port', 'cross-scheme', 'unresolved'] as const)(
        'uses the explicit worker no-store directive only for a resolved same-origin EMR GET (%s)',
        async originCase => {
            const visitId = 4350 + ['same-origin', 'cross-port', 'cross-scheme', 'unresolved'].indexOf(originCase);
            const path = `/v2/emr/${visitId}`;
            const resolved = new URL(`/api/v1${path}`, window.location.origin);
            if (originCase === 'cross-port') resolved.port = resolved.port === '5999' ? '6000' : '5999';
            if (originCase === 'cross-scheme') resolved.protocol = resolved.protocol === 'https:' ? 'http:' : 'https:';
            apiClientMock.getUri.mockReturnValueOnce(originCase === 'unresolved' ? 'invalid relative URI' : resolved.href);
            await renderLoadedHook(visitId, 2);
            expect(apiClientMock.getUri).toHaveBeenCalledExactlyOnceWith({ url: path });
            expect(apiClientMock.get).toHaveBeenCalledExactlyOnceWith(path, freshConfig(10));
            const config = apiClientMock.get.mock.calls[0]?.[1];
            if (originCase === 'same-origin') {
                expect(config?.headers).toEqual({ 'Cache-Control': 'no-store' });
            } else {
                expect(config).not.toHaveProperty('headers');
            }
            expect(config?.validateStatus?.(200)).toBe(true);
            expect(config?.validateStatus?.(404)).toBe(true);
            expect(config?.validateStatus?.(403)).toBe(false);
            expect(config?.validateStatus?.(503)).toBe(false);
            expect(apiClientMock.post).not.toHaveBeenCalled();
        },
    );

    it.each([200, 403])('same-principal relogin never joins a prior session GET (%s)', async status => {
        const visitId = 4000 + status;
        let completeOld!: () => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise((resolve, reject) => {
            completeOld = status === 200
                ? () => resolve({ status, data: serverEmr(visitId, { data: { complaints: 'SYNTHETIC old login' } }) })
                : () => reject({ response: { status, data: { detail: 'synthetic old login denial' } } });
        }));
        const old = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledTimes(1));
        expect(apiClientMock.get).toHaveBeenNthCalledWith(1, `/v2/emr/${visitId}`, freshConfig(10));
        old.unmount();

        authState.generation = 11; // same profile ID, distinct login
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, {
            row_version: 7, data: { complaints: 'SYNTHETIC current login', specialty: 'therapy' },
        }) });
        const current = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await waitFor(() => expect(current.result.current.data.complaints).toBe('SYNTHETIC current login'));
        expect(apiClientMock.get).toHaveBeenCalledTimes(2);
        expect(apiClientMock.get).toHaveBeenNthCalledWith(2, `/v2/emr/${visitId}`, freshConfig(11));
        await act(async () => { completeOld(); });
        expect(current.result.current.rowVersion).toBe(7);
        expect(current.result.current.data.complaints).toBe('SYNTHETIC current login');
        expect(current.result.current.accessDenied).toBe(false);
        expect(apiClientMock.post).not.toHaveBeenCalled();

        current.unmount();
        const sameSession = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2, autoLoad: false }));
        await act(async () => { await sameSession.result.current.loadEMR(); });
        expect(apiClientMock.get).toHaveBeenCalledTimes(2);
        expect(sameSession.result.current.rowVersion).toBe(7);
        expect(sameSession.result.current.data.complaints).toBe('SYNTHETIC current login');
    });

    it('same mounted visit relogin clears prior draft and refuses an old save callback', async () => {
        const visitId = 4300;
        const editor = await renderLoadedHook(visitId, 2);
        act(() => editor.result.current.setField('complaints', 'SYNTHETIC prior-login draft'));
        expect(editor.result.current.isDirty).toBe(true);
        const oldSave = editor.result.current.saveEMR;
        const oldClientSession = editor.result.current.clientSessionId;
        authState.generation = 11;
        expect(await oldSave()).toBeNull();
        expect(apiClientMock.post).not.toHaveBeenCalled();

        let resolveRead!: (value: { status: number; data: ReturnType<typeof serverEmr> }) => void;
        apiClientMock.get.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
        act(() => editor.rerender({ visitId }));
        expect(editor.result.current.emr).toBeNull();
        expect(editor.result.current.data.complaints).toBeUndefined();
        expect(editor.result.current.isDirty).toBe(false);
        expect(editor.result.current.clientSessionId).not.toBe(oldClientSession);
        expect(apiClientMock.get).toHaveBeenNthCalledWith(2, `/v2/emr/${visitId}`, freshConfig(11));
        await act(async () => {
            resolveRead({ status: 200, data: serverEmr(visitId, {
                row_version: 8, data: { complaints: 'SYNTHETIC authorized new login', specialty: 'therapy' },
            }) });
        });
        expect(editor.result.current.data.complaints).toBe('SYNTHETIC authorized new login');
        expect(editor.result.current.rowVersion).toBe(8);
        expect(apiClientMock.post).not.toHaveBeenCalled();
    });

    it.each(['save', 'sign', 'amend'] as const)('binds queued %s to its original login before the async interceptor', async operation => {
        const visitId = 4310 + ['save', 'sign', 'amend'].indexOf(operation);
        const endpoint = `/v2/emr/${visitId}${operation === 'save' ? '' : '/' + operation}`;
        const status = operation === 'amend' ? 'signed' : 'in_progress';
        const resultStatus = operation === 'amend' ? 'amended' : operation === 'sign' ? 'signed' : 'in_progress';
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, { status }) });
        const editor = renderHook(() => useEMR(visitId, { specialty: 'therapy', patientId: 2 }));
        await waitFor(() => expect(editor.result.current.rowVersion).toBe(5));

        const submit = (text: string) => {
            const hook = editor.result.current;
            if (operation === 'amend') return hook.amendEMR('Synthetic amendment', { data: { complaints: text } });
            if (operation === 'sign') return hook.signEMR({ data: { complaints: text } });
            return hook.saveEMR();
        };
        if (operation !== 'amend') act(() => editor.result.current.setField('complaints', 'SYNTHETIC old draft'));

        // Model Axios' queued request interceptor without an actual transport:
        // an omitted generation would bind to the replacement login and send.
        let resumeInterceptor!: () => void;
        const transport = vi.fn();
        apiClientMock.post.mockImplementationOnce(async (url, body, config) => {
            await new Promise<void>(resolve => { resumeInterceptor = resolve; });
            const expected = (config as { expectedAuthSessionGeneration?: number } | undefined)?.expectedAuthSessionGeneration;
            if (expected !== undefined && expected !== authState.generation) {
                throw Object.assign(new Error('Request canceled because the authenticated session changed'), { code: 'ERR_CANCELED' });
            }
            transport(url, body, authState.generation);
            return { data: serverEmr(visitId, { row_version: 6, status: resultStatus }) };
        });
        let queuedWrite!: Promise<unknown>;
        act(() => { queuedWrite = submit('SYNTHETIC old draft'); });
        expect(apiClientMock.post).toHaveBeenCalledTimes(1);
        expect(transport).not.toHaveBeenCalled();

        // Same principal and visit: replace only the login, then get a fresh record.
        authState.generation = 11;
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, {
            status, row_version: 8, data: { complaints: 'SYNTHETIC new baseline', specialty: 'therapy' },
        }) });
        act(() => editor.rerender());
        await waitFor(() => expect(editor.result.current.rowVersion).toBe(8));
        await act(async () => {
            resumeInterceptor();
            expect(await queuedWrite).toBeNull();
        });
        expect(transport).not.toHaveBeenCalled();
        expect(apiClientMock.post).toHaveBeenNthCalledWith(1, endpoint, expect.objectContaining({
            data: expect.objectContaining({ complaints: 'SYNTHETIC old draft' }), row_version: 5,
        }), { expectedAuthSessionGeneration: 10 });
        expect(editor.result.current.data.complaints).toBe('SYNTHETIC new baseline');
        expect(editor.result.current.accessDenied).toBe(false);
        expect(editor.result.current.conflict).toBeNull();

        // Positive control: the fresh login can send its own ordinary operation once.
        if (operation !== 'amend') act(() => editor.result.current.setField('complaints', 'SYNTHETIC new draft'));
        apiClientMock.post.mockImplementationOnce(async (url, body, config) => {
            const expected = (config as { expectedAuthSessionGeneration?: number } | undefined)?.expectedAuthSessionGeneration;
            if (expected !== undefined && expected !== authState.generation) {
                throw Object.assign(new Error('Request canceled because the authenticated session changed'), { code: 'ERR_CANCELED' });
            }
            transport(url, body, authState.generation);
            return { data: serverEmr(visitId, { row_version: 9, status: resultStatus,
                data: { complaints: 'SYNTHETIC new draft', specialty: 'therapy' },
            }) };
        });
        await act(async () => { expect(await submit('SYNTHETIC new draft')).toMatchObject({ row_version: 9 }); });
        expect(apiClientMock.post).toHaveBeenCalledTimes(2);
        expect(apiClientMock.post).toHaveBeenNthCalledWith(2, endpoint, expect.objectContaining({
            data: expect.objectContaining({ complaints: 'SYNTHETIC new draft' }), row_version: 8,
        }), { expectedAuthSessionGeneration: 11 });
        expect(transport).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({
            data: expect.objectContaining({ complaints: 'SYNTHETIC new draft' }), row_version: 8,
        }), 11);
        expect(editor.result.current.rowVersion).toBe(9);
        expect(editor.result.current.data.complaints).toBe('SYNTHETIC new draft');
    });

    it('offline denial recheck stays blocked even when the old data remains in memory', async () => {
        const visitId = 4301;
        const editor = await renderLoadedHook(visitId, 2);
        apiClientMock.get.mockRejectedValueOnce({ response: { status: 403, data: { detail: 'synthetic denied' } } });
        await act(async () => { await editor.result.current.reloadFromServer(); });
        expect(editor.result.current.accessDenied).toBe(true);
        apiClientMock.get.mockRejectedValueOnce({ response: { status: 503, data: { detail: 'synthetic offline' } } });
        await act(async () => {
            expect(await editor.result.current.reloadFromServer()).toMatchObject({ accessDenied: true, status: 403 });
        });
        expect(editor.result.current.accessDenied).toBe(true);
        expect(apiClientMock.get).toHaveBeenCalledTimes(3);
        expect(apiClientMock.get).toHaveBeenNthCalledWith(3, `/v2/emr/${visitId}`, freshConfig(10));
        expect(await editor.result.current.saveEMR()).toMatchObject({ accessDenied: true });
        expect(apiClientMock.post).not.toHaveBeenCalled();
        apiClientMock.get.mockResolvedValueOnce({ status: 200, data: serverEmr(visitId, { row_version: 8 }) });
        await act(async () => { await editor.result.current.reloadFromServer(); });
        expect(apiClientMock.get).toHaveBeenNthCalledWith(4, `/v2/emr/${visitId}`, freshConfig(10));
        expect(editor.result.current.accessDenied).toBe(false);
        expect(editor.result.current.rowVersion).toBe(8);
        expect(apiClientMock.post).not.toHaveBeenCalled();
    });
});

describe('EMRDIAG-FE-001/002: structured diagnosis wiring (container contract)', () => {
    it('routes the diagnosis and ICD callbacks through the nested canonical fields', async () => {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const { fileURLToPath } = await import('node:url');
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const source = fs.readFileSync(
            path.join(__dirname, '../../components/emr-v2/EMRContainerV2.tsx'),
            'utf8',
        );

        // EMRDIAG-FE-001: main text edits diagnosis.main, not the whole object
        expect(source).toContain('onDiagnosisChange={handleNestedFieldChange(\'diagnosis.main\')}');
        expect(source).not.toContain('onDiagnosisChange={handleFieldChange(\'diagnosis\')}');

        // EMRDIAG-FE-002: the visible ICD field is canonical (nested-first read,
        // nested write mirrored to the flat field)
        expect(source).toContain('icd10Code={canonicalIcd10Code}');
        expect(source).toContain('onIcd10Change={handleCanonicalIcd10Change}');
        expect(source).toContain('setNestedField(\'diagnosis.icd10_code\', value)');
        const visitTab = fs.readFileSync(
            path.join(__dirname, '../../components/cardiology/VisitTab.tsx'),
            'utf8',
        );
        // EMRCTX-FE-001 belt: the cardiology mount is keyed by visit identity
        expect(visitTab).toContain('key={selectedPatient?.visit_id ?? \'no-visit\'}');
    });
});

describe('EMRDIAG-FE-001: reducer-level structured diagnosis preservation', () => {
    it('SET_NESTED_FIELD on diagnosis.main preserves icd10_code and secondary', async () => {
        const { emrReducer, emrActions, initialState } = await import('../../reducers/emrReducer');
        const base = {
            ...initialState,
            data: {
                diagnosis: {
                    main: 'A',
                    icd10_code: 'I10',
                    secondary: [{ code: 'E11', description: 'T2DM' }],
                },
            },
        };
        const next = emrReducer(base, emrActions.setNestedField('diagnosis.main', 'B'));
        const diagnosis = next.data.diagnosis as Record<string, unknown>;
        expect(diagnosis.main).toBe('B');
        expect(diagnosis.icd10_code).toBe('I10');
        expect(diagnosis.secondary).toEqual([{ code: 'E11', description: 'T2DM' }]);
    });
});

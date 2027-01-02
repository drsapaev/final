/**
 * Build the EMR read config used by the real authenticated client. Native
 * Request.cache alone is insufficient for some already-installed service
 * workers: keep it and send an explicit no-store directive on same-origin
 * requests. The clinic worker does not intercept other origins; do not add
 * a Cache-Control preflight header to a split-origin API.
 *
 * Resolve using Axios' actual configured URL, not the relative hook path.
 * An unresolvable URL never opts into the extra cross-origin header.
 */
export function buildEMRReadRequestConfig(
    generation: number,
    resolveRequestUrl: () => string,
    pageOrigin: string | undefined,
) {
    let sameOrigin = false;
    try {
        sameOrigin = Boolean(pageOrigin) && new URL(resolveRequestUrl()).origin === pageOrigin;
    } catch {
        // Keep the native no-store and session checks in every case.
    }
    return {
        adapter: 'fetch' as const,
        fetchOptions: { cache: 'no-store' as const },
        expectedAuthSessionGeneration: generation,
        silent: true,
        validateStatus: (status: number) => status === 404 || (status >= 200 && status < 300),
        ...(sameOrigin ? { headers: { 'Cache-Control': 'no-store' } } : {}),
    };
}

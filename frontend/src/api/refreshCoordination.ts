// A duplicated tab inherits sessionStorage, including a single-use refresh.
// Coordinate only its random generation ID. Credentials stay tab-local.
const generationKey = 'clinic.rotation.id';
const consumedPrefix = 'clinic.rotation.used.';
const retentionMs = 7 * 24 * 60 * 60 * 1000;

export function changeRefreshGeneration(hasRefresh: boolean) {
  try {
    sessionStorage.removeItem(generationKey);
    if (hasRefresh && typeof globalThis.crypto?.randomUUID === 'function') {
      sessionStorage.setItem(generationKey, crypto.randomUUID());
    }
  } catch { /* Storage may be unavailable. Keep the original tab-local behavior. */ }
}

function consumed(key: string): boolean {
  try {
    return localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

function markConsumed(key: string) {
  try {
    const now = Date.now();
    localStorage.setItem(key, String(now));
    for (const name of Object.keys(localStorage)) {
      if (name.startsWith(consumedPrefix) && Number(localStorage.getItem(name)) < now - retentionMs) {
        localStorage.removeItem(name);
      }
    }
  } catch { /* Never retry an already completed network operation. */ }
}

export async function withRefreshTurn<T>(
  perform: (rotated: () => void) => Promise<T>,
  alreadyRotated: () => T,
): Promise<T> {
  let id: string | null = null;
  try { id = sessionStorage.getItem(generationKey); } catch { /* No shared state. */ }
  if (!id || !/^[a-f\d-]{36}$/i.test(id)) return perform(() => {});
  const key = consumedPrefix + id;
  const run = () => consumed(key) ? alreadyRotated() : perform(() => markConsumed(key));
  // A late tab may resume long after the original tab has closed. Re-check
  // the marker inside the lock before issuing any network request.
  if (!globalThis.navigator?.locks?.request) return run();
  return navigator.locks.request(key, run);
}

// A redirect unmounts the editor. Retain no patient, URL or draft information.
export let sessionEnded = false;
export function setSessionEnded(value: boolean) {
  sessionEnded = value;
}

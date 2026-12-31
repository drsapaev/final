import { isAxiosError } from 'axios';

export type PriceSnapshot = { id: unknown; price?: unknown; currency?: unknown; price_revision?: unknown };

export function isPriceRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export function servicePriceId(value: unknown): string | null {
  const id = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return /^[1-9]\d*$/.test(id) ? id : null;
}

function comparablePrice(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

export function isPriceSnapshot(value: PriceSnapshot | null | undefined): value is PriceSnapshot & { price_revision: number } {
  return Boolean(value && servicePriceId(value.id) && isPriceRevision(value.price_revision) &&
    Object.hasOwn(value, 'price') && comparablePrice(value.price) !== undefined &&
    Object.hasOwn(value, 'currency') && (value.currency === null || typeof value.currency === 'string'));
}

export function sameServicePrice(a: unknown, b: unknown): boolean {
  const left = comparablePrice(a);
  return left !== undefined && left === comparablePrice(b);
}

export function hasPriceChangeKeys(updates: Record<string, unknown>): boolean {
  return Object.hasOwn(updates, 'price') || Object.hasOwn(updates, 'currency');
}

export function priceRevisionMap(services: PriceSnapshot[]): Record<string, number> | null {
  const entries: Array<[string, number]> = [];
  const seen = new Set<string>();
  for (const service of services) {
    const id = servicePriceId(service.id);
    if (!id || seen.has(id) || !isPriceSnapshot(service)) return null;
    seen.add(id);
    entries.push([id, service.price_revision]);
  }
  return entries.length ? Object.fromEntries(entries) : null;
}

export function isPriceRevisionConflict(error: unknown): boolean {
  if (!isAxiosError(error) || error.response?.status !== 409) return false;
  const code = error.response.data?.detail?.code;
  return code === 'service_price_revision_conflict' || code === 'service_price_revision_required';
}

export function isUnknownTransportOutcome(error: unknown): boolean {
  return isAxiosError(error) && !error.response &&
    (Boolean(error.request) || ['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'].includes(error.code ?? ''));
}

export function verifiesPriceMutation(
  before: PriceSnapshot,
  updates: Record<string, unknown>,
  after: PriceSnapshot | null | undefined
): boolean {
  if (!isPriceSnapshot(before) || !isPriceSnapshot(after) ||
      servicePriceId(before.id) !== servicePriceId(after.id)) return false;
  const priceChanged = Object.hasOwn(updates, 'price') && !sameServicePrice(updates.price, before.price);
  const currencyChanged = Object.hasOwn(updates, 'currency') && updates.currency !== before.currency;
  if (after.price_revision < before.price_revision + (priceChanged || currencyChanged ? 1 : 0)) return false;
  return (!Object.hasOwn(updates, 'price') || sameServicePrice(updates.price, after.price)) &&
    (!Object.hasOwn(updates, 'currency') || updates.currency === after.currency);
}

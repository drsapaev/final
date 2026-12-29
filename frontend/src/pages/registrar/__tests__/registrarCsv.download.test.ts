/**
 * REGCSV-FE-001 regression: the shared Registrar CSV helper created one
 * Blob object URL per download and never revoked it, so a long-lived
 * registrar tab retained a Blob URL per export until unload.
 *
 * The fix revokes every URL, including when the synthetic anchor click
 * throws, and always detaches the temporary anchor.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { downloadCSV, generateCSV } from '../registrarCsv';

let createObjectURL: Mock;
let revokeObjectURL: Mock;
let nextUrl: number;

beforeEach(() => {
  nextUrl = 0;
  createObjectURL = vi.fn(() => `blob:registrar-csv-${++nextUrl}`);
  revokeObjectURL = vi.fn();
  window.URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  window.URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('registrar downloadCSV Blob URL lifecycle', () => {
  it('revokes every Blob URL after repeated downloads', () => {
    downloadCSV('a,b\n1,2', 'first.csv');
    downloadCSV('a,b\n3,4', 'second.csv');

    expect(createObjectURL).toHaveBeenCalledTimes(2);
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(revokeObjectURL.mock.calls.map(([url]) => url)).toEqual([
      'blob:registrar-csv-1',
      'blob:registrar-csv-2',
    ]);
    expect(document.body.querySelector('a[download]')).toBeNull();
  });

  it('revokes the Blob URL and removes the anchor when the click throws', () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {
        throw new Error('synthetic click failure');
      });

    expect(() => downloadCSV('a,b', 'broken.csv')).toThrow('synthetic click failure');

    expect(revokeObjectURL).toHaveBeenCalledWith('blob:registrar-csv-1');
    expect(document.body.querySelector('a[download="broken.csv"]')).toBeNull();
    click.mockRestore();
  });
});

describe('registrar CSV issued ticket values', () => {
  it('exports only issued tickets and leaves an unassigned row blank', () => {
    const csv = generateCSV([
      { patient_fio: 'SYNTHETIC WITH TICKET', queue_number: 12, queue_numbers: [{ number: 12 }] },
      { patient_fio: 'SYNTHETIC WITHOUT TICKET', queue_number: null, queue_numbers: [{ number: null }] },
      { patient_fio: 'SYNTHETIC ZERO SENTINEL', queue_number: 0, queue_numbers: [{ number: 0 }] },
    ], { includeQueueNumber: true });

    expect(csv.startsWith('№ строки,№ талона')).toBe(true);
    expect(csv).toContain('"1","12","SYNTHETIC WITH TICKET"');
    expect(csv).toContain('"2","","SYNTHETIC WITHOUT TICKET"');
    expect(csv).toContain('"3","","SYNTHETIC ZERO SENTINEL"');
  });
});

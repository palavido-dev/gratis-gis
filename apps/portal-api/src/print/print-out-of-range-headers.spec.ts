// SPDX-License-Identifier: AGPL-3.0-or-later
import { setIncompleteHeaders } from './print-render.service.js';

function headersOf(notes: Parameters<typeof setIncompleteHeaders>[1]) {
  const out: Record<string, string> = {};
  setIncompleteHeaders({ setHeader: (n, v) => void (out[n] = v) }, notes);
  return out;
}

describe('print: layers left off for their zoom range', () => {
  it('names them without calling the print incomplete', () => {
    const h = headersOf({ outOfRangeLayers: ['Trees', 'Hydrants'] });
    expect(h['x-print-out-of-range-count']).toBe('2');
    expect(JSON.parse(decodeURIComponent(h['x-print-out-of-range-layers']!))).toEqual([
      'Trees',
      'Hydrants',
    ]);
    expect(h['x-print-incomplete-count']).toBeUndefined();
  });

  it('carries both reports when a layer also failed', () => {
    const h = headersOf({ outOfRangeLayers: ['Trees'], incompleteLayers: ['Wells'] });
    expect(h['x-print-out-of-range-count']).toBe('1');
    expect(h['x-print-incomplete-count']).toBe('1');
  });

  it('cuts the list on whole names and keeps the full count', () => {
    const many = Array.from(
      { length: 200 },
      (_, i) => `A layer with a fairly long title number ${i}`,
    );
    const h = headersOf({ outOfRangeLayers: many });
    const names = JSON.parse(decodeURIComponent(h['x-print-out-of-range-layers']!)) as string[];
    expect(h['x-print-out-of-range-count']).toBe('200');
    expect(names.length).toBeLessThan(200);
    expect(names.every((n) => many.includes(n))).toBe(true);
  });

  it('adds nothing when no layer was left off', () => {
    expect(headersOf({})).toEqual({});
  });
});

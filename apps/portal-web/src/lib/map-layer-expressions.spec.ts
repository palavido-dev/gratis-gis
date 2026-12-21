// SPDX-License-Identifier: AGPL-3.0-or-later
import { clauseToExpr, combineFilter, timeBinsColorExpression } from './map-layer-expressions';

describe('map layer expressions', () => {
  it('adds the attribute filter to the geometry filter', () => {
    const geom = ['==', ['geometry-type'], 'Point'];
    expect(combineFilter(geom, null)).toEqual(geom);
    expect(
      combineFilter(geom, {
        combinator: 'all',
        clauses: [{ field: 'status', op: '==', value: 'Active' }],
      } as never),
    ).toEqual([
      'all',
      geom,
      [
        'all',
        ['all', ['!=', ['get', 'status'], null], ['==', ['to-string', ['get', 'status']], 'Active']],
      ],
    ]);
  });

  // Review 64-1: a cross-filter click beside an author's "match any"
  // filter is its own operand, so the OR survives.
  it('compares equals-loose with a collator that ignores case and accents', () => {
    expect(clauseToExpr({ field: 'name', op: 'equals-loose', value: 'S\u00e3o Jo\u00e3o' } as never)).toEqual([
      'all',
      ['!=', ['get', 'name'], null],
      [
        '==',
        ['to-string', ['get', 'name']],
        'S\u00e3o Jo\u00e3o',
        ['collator', { 'case-sensitive': false, 'diacritic-sensitive': false }],
      ],
    ]);
  });

  it('ANDs a carried selection beside an "any" filter', () => {
    const geom = ['==', ['geometry-type'], 'Point'];
    const out = combineFilter(geom, {
      combinator: 'any',
      clauses: [
        { field: 'status', op: '==', value: 'open' },
        { field: 'status', op: '==', value: 'pending' },
      ],
      and: {
        combinator: 'all',
        clauses: [{ field: 'county', op: '==', value: 'Marion' }],
      },
    }) as unknown as unknown[];
    expect(out[0]).toBe('all');
    expect(out[1]).toEqual(geom);
    expect((out[2] as unknown[])[0]).toBe('any');
    expect((out[2] as unknown[]).length).toBe(3);
    expect((out[3] as unknown[])[0]).toBe('all');
    expect((out[3] as unknown[]).length).toBe(2);
  });

  it('turns an id list into a MapLibre in expression', () => {
    const geom = ['==', ['geometry-type'], 'Point'];
    const out = combineFilter(geom, {
      combinator: 'all',
      clauses: [{ field: '_global_id', op: 'in', value: 'a,b' }],
    }) as unknown as unknown[];
    expect(out[2]).toEqual([
      'all',
      [
        'all',
        ['!=', ['get', '_global_id'], null],
        ['in', ['to-string', ['get', '_global_id']], ['literal', ['a', 'b']]],
      ],
    ]);
  });

  it('builds time bins as a case chain, never a string step', () => {
    const expr = timeBinsColorExpression({
      kind: 'time-bins',
      field: 'inspected',
      boundaries: ['2026-01-01', '2026-06-01'],
      bins: [{ color: '#111' }, { color: '#222' }, { color: '#333' }],
      defaultColor: '#999',
    } as never);
    expect(expr?.[0]).toBe('case');
    expect(JSON.stringify(expr)).not.toContain('"step"');
    expect(expr?.[expr.length - 1]).toBe('#333');
  });

  it('returns null for a half-built time-bins renderer', () => {
    expect(
      timeBinsColorExpression({
        kind: 'time-bins',
        field: 'inspected',
        boundaries: ['2026-01-01'],
        bins: [{ color: '#111' }],
        defaultColor: '#999',
      } as never),
    ).toBeNull();
  });

  // #852: a clause written against a calendar day compares the first
  // ten characters of the stored text, only where that text starts
  // like a day, so a timestamp on the last day is still on that day.
  it('compares a date clause by calendar day', () => {
    const e = clauseToExpr({ field: 'opened', op: '<=', value: '2000-12-31' }) as unknown[];
    expect(e[0]).toBe('all');
    expect(e).toContainEqual(['<=', ['slice', ['to-string', ['get', 'opened']], 0, 10], '2000-12-31']);
    expect(e).toContainEqual(['==', ['slice', ['to-string', ['get', 'opened']], 4, 5], '-']);
    // The other characters of the day must be digits (#950).
    expect(e).toContainEqual(['in', ['slice', ['to-string', ['get', 'opened']], 0, 1], '0123456789']);
    expect(e).toContainEqual(['in', ['slice', ['to-string', ['get', 'opened']], 9, 10], '0123456789']);
  });

  it('keeps a numeric clause numeric, and drops one that is neither', () => {
    expect(clauseToExpr({ field: 'income', op: '>', value: '15000' })).toEqual([
      '>',
      ['get', 'income'],
      15000,
    ]);
    expect(clauseToExpr({ field: 'income', op: '>', value: 'soon' })).toBeNull();
  });
});

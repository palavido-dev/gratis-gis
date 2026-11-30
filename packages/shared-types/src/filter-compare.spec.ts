// SPDX-License-Identifier: AGPL-3.0-or-later
import { compareKindOf, compareOpsFor, compileCompare, parseTypedNumber, parseTypedYear } from './filter-compare';
import { filterDateDay, storedDay } from './filter-date';
import { matchesFilter } from './filter-match';
import { resolveSourceScope } from './source-scope';
import type { AppDataSource, CrossFilterSelection } from './custom-app';

const num = (op: Parameters<typeof compileCompare>[0]['op'], a: string, b?: string) =>
  compileCompare({ field: 'income', kind: 'number', op, a, ...(b !== undefined ? { b } : {}) });
const date = (op: Parameters<typeof compileCompare>[0]['op'], a: string, b?: string) =>
  compileCompare({ field: 'opened', kind: 'date', op, a, ...(b !== undefined ? { b } : {}) });

describe('filter compare compiler (#852)', () => {
  it('maps a field type to a kind and its offered comparisons', () => {
    expect(compareKindOf('number')).toBe('number');
    expect(compareKindOf('date')).toBe('date');
    expect(compareKindOf('string')).toBe('text');
    expect(compareKindOf(undefined)).toBe('text');
    expect(compareOpsFor('text')).toEqual(['eq', 'ne', 'contains']);
    expect(compareOpsFor('number')).toContain('between');
    expect(compareOpsFor('number')).not.toContain('ne');
    expect(compareOpsFor('date')).toEqual(expect.arrayContaining(['year-in', 'year-from']));
    expect(compareOpsFor('date')).not.toContain('ne');
  });

  it('compiles number comparisons to one clause', () => {
    expect(num('gt', '15000')?.clauses).toEqual([{ field: 'income', op: '>', value: '15000' }]);
    expect(num('gte', ' 15000 ')?.clauses).toEqual([{ field: 'income', op: '>=', value: '15000' }]);
    expect(num('lt', '1.5')?.clauses).toEqual([{ field: 'income', op: '<', value: '1.5' }]);
    expect(num('lte', '-3')?.clauses).toEqual([{ field: 'income', op: '<=', value: '-3' }]);
  });

  it('compiles number equals to both ends so 5 and 5.0 are the same', () => {
    expect(num('eq', '5.0')?.clauses).toEqual([
      { field: 'income', op: '>=', value: '5' },
      { field: 'income', op: '<=', value: '5' },
    ]);
  });

  it('compiles between to two clauses and puts a swapped range in order', () => {
    const r = num('between', '20000', '10000');
    expect(r?.clauses).toEqual([
      { field: 'income', op: '>=', value: '10000' },
      { field: 'income', op: '<=', value: '20000' },
    ]);
    expect([r?.a, r?.b]).toEqual(['10000', '20000']);
    expect(num('between', '10', '')).toBeNull();
  });

  it('treats an empty or unusable value as no filter', () => {
    expect(num('gt', '')).toBeNull();
    expect(num('gt', '   ')).toBeNull();
    expect(num('gt', '12abc')).toBeNull();
    expect(num('gt', '1,000')).toBeNull();
    expect(date('gte', '')).toBeNull();
    expect(date('gte', 'soon')).toBeNull();
    expect(date('gte', '2024-02-30')).toBeNull();
    expect(date('year-in', '20')).toBeNull();
    expect(compileCompare({ field: 'name', kind: 'text', op: 'contains', a: '  ' })).toBeNull();
    expect(compileCompare({ field: '', kind: 'number', op: 'gt', a: '1' })).toBeNull();
    // A comparison the kind does not offer is refused, not guessed.
    expect(compileCompare({ field: 'name', kind: 'text', op: 'gt', a: '1' })).toBeNull();
    expect(date('ne', '2000-01-01')).toBeNull();
    expect(num('ne', '5')).toBeNull();
  });

  it('compiles the date year shortcuts to the days of the year', () => {
    expect(date('year-in', '2000')?.clauses).toEqual([
      { field: 'opened', op: '>=', value: '2000-01-01' },
      { field: 'opened', op: '<=', value: '2000-12-31' },
    ]);
    expect(date('year-from', '2000')?.clauses).toEqual([
      { field: 'opened', op: '>=', value: '2000-01-01' },
    ]);
    expect(date('year-in', '0999')?.clauses[0]?.value).toBe('0999-01-01');
  });

  it('compiles date comparisons by calendar day', () => {
    expect(date('gte', '2000-05-01')?.clauses).toEqual([
      { field: 'opened', op: '>=', value: '2000-05-01' },
    ]);
    expect(date('eq', '2000-05-01')?.clauses).toEqual([
      { field: 'opened', op: '>=', value: '2000-05-01' },
      { field: 'opened', op: '<=', value: '2000-05-01' },
    ]);
    const r = date('between', '2001-01-01', '2000-01-01');
    expect([r?.a, r?.b]).toEqual(['2000-01-01', '2001-01-01']);
  });

  it('compiles text equals, not equal and contains', () => {
    const f = (op: Parameters<typeof compileCompare>[0]['op']) =>
      compileCompare({ field: 'name', kind: 'text', op, a: ' Elm ' })?.clauses;
    expect(f('eq')).toEqual([{ field: 'name', op: '==', value: 'Elm' }]);
    expect(f('ne')).toEqual([{ field: 'name', op: '!=', value: 'Elm' }]);
    expect(f('contains')).toEqual([{ field: 'name', op: 'contains', value: 'Elm' }]);
  });

  it('parses typed numbers and years strictly', () => {
    expect(parseTypedNumber('')).toBeNull();
    expect(parseTypedNumber('0')).toBe(0);
    expect(parseTypedNumber('1e3')).toBe(1000);
    expect(parseTypedYear('2000')).toBe(2000);
    expect(parseTypedYear('20000')).toBeNull();
    expect(parseTypedYear('0000')).toBeNull();
  });
});

describe('what the compiled clauses mean against rows (#852)', () => {
  const rows = [
    { name: 'a', income: 10000, opened: '1999-12-31' },
    { name: 'b', income: 15000, opened: '2000-01-01T00:00:00Z' },
    { name: 'c', income: '20000', opened: '2000-12-31T23:30:00-08:00' },
    { name: 'd', income: 'n/a', opened: '2001-06-15' },
    { name: 'e', income: null, opened: null },
    { name: 'f', income: 5000, opened: 'not a date' },
  ];
  const names = (clauses: ReturnType<typeof num>) =>
    rows
      .filter((r) => matchesFilter(r, { combinator: 'all', clauses: clauses!.clauses }))
      .map((r) => r.name);

  it('compares numbers, skipping rows that are not numbers', () => {
    expect(names(num('gt', '15000'))).toEqual(['c']);
    expect(names(num('gte', '15000'))).toEqual(['b', 'c']);
    expect(names(num('between', '10000', '15000'))).toEqual(['a', 'b']);
    expect(names(num('eq', '15000.0'))).toEqual(['b']);
  });

  it('compares dates by calendar day, including a timestamp on the last day', () => {
    expect(names(date('year-in', '2000'))).toEqual(['b', 'c']);
    expect(names(date('year-from', '2000'))).toEqual(['b', 'c', 'd']);
    expect(names(date('lt', '2000-01-01'))).toEqual(['a']);
    expect(names(date('eq', '2000-12-31'))).toEqual(['c']);
    expect(names(date('between', '2000-01-01', '2001-12-31'))).toEqual(['b', 'c', 'd']);
  });

  it('recognises a calendar day and rejects an impossible one', () => {
    expect(filterDateDay('2000-05-01')).toBe('2000-05-01');
    expect(filterDateDay('2000-05-01T09:30:00Z')).toBe('2000-05-01');
    expect(filterDateDay('2024-02-30')).toBeNull();
    expect(filterDateDay('15000')).toBeNull();
    expect(filterDateDay(5)).toBeNull();
  });

  it('keeps years 1 to 99 as themselves, not 19xx (#950)', () => {
    expect(filterDateDay('0050-01-01')).toBe('0050-01-01');
    expect(date('year-in', '0050')?.clauses).toEqual([
      { field: 'opened', op: '>=', value: '0050-01-01' },
      { field: 'opened', op: '<=', value: '0050-12-31' },
    ]);
  });
});

describe('stored day shape across evaluators (#950)', () => {
  // Clause value is a real day; stored text is shape-only. The four
  // evaluators must agree on these malformed stored values.
  it('accepts a day-shaped impossible date and rejects a leading space or letter day', () => {
    expect(storedDay('2024-02-30')).toBe('2024-02-30');
    expect(storedDay('2024-05-01T09:00:00Z')).toBe('2024-05-01');
    expect(storedDay(' 2024-05-01')).toBeNull();
    expect(storedDay('abcd-ef-gh')).toBeNull();
  });

  it('matches a stored impossible day the same way SQL would', () => {
    const clauses = date('gte', '2024-01-01')!.clauses;
    expect(
      matchesFilter({ opened: '2024-02-30' }, { combinator: 'all', clauses }),
    ).toBe(true);
    expect(
      matchesFilter({ opened: ' 2024-05-01' }, { combinator: 'all', clauses }),
    ).toBe(false);
    expect(
      matchesFilter({ opened: 'abcd-ef-gh' }, { combinator: 'all', clauses }),
    ).toBe(false);
  });
});

describe('filters stack with AND (#852)', () => {
  const src = (id: string, dataLayerId = 'L'): AppDataSource =>
    ({ id, layer: { dataLayerId, layerKey: 'k' } }) as unknown as AppDataSource;
  const cat: CrossFilterSelection = {
    widgetId: 'w1',
    sourceId: 's1',
    field: 'kind',
    value: 'School',
    label: 'Kind: School',
    stack: true,
  };
  const thr: CrossFilterSelection = {
    widgetId: 'w2',
    sourceId: 's1',
    field: 'income',
    value: 'compare',
    label: 'Income > 15000',
    clauses: [{ field: 'income', op: '>', value: '15000' }],
    stack: true,
  };

  it('applies both a category pick and a numeric threshold', () => {
    const scope = resolveSourceScope({ source: src('s1'), selections: [cat, thr] });
    expect(scope.where?.clauses).toEqual([
      { field: 'kind', op: '==', value: 'School' },
      { field: 'income', op: '>', value: '15000' },
    ]);
    expect(scope.note).toBe('Kind: School, Income > 15000');
  });

  it('ignores inherited Object keys on selectionSourceLayers (#950)', () => {
    const scope = resolveSourceScope({
      source: src('s2', 'OTHER'),
      selections: [{ ...cat, sourceId: 'constructor' }],
      selectionSourceLayers: { s1: { dataLayerId: 'L', layerKey: 'k' } as never },
    });
    expect(scope.where).toBeUndefined();
  });

  it('truncates a long stacked note (#950)', () => {
    const long: CrossFilterSelection = {
      ...thr,
      label: 'A'.repeat(80),
    };
    const long2: CrossFilterSelection = {
      ...cat,
      label: 'B'.repeat(80),
    };
    const scope = resolveSourceScope({ source: src('s1'), selections: [long, long2] });
    expect(scope.note!.length).toBeLessThanOrEqual(120);
    expect(scope.note!.endsWith('…')).toBe(true);
  });

  it('leaves a widget’s own selection out of its own scope, and keeps the others', () => {
    const scope = resolveSourceScope({
      source: src('s1'),
      selections: [cat, thr],
      ignoreSelectionFrom: 'w2',
    });
    expect(scope.where?.clauses).toEqual([{ field: 'kind', op: '==', value: 'School' }]);
  });

  it('does not narrow a source on a different layer', () => {
    const scope = resolveSourceScope({
      source: src('s2', 'OTHER'),
      selections: [cat, thr],
      selectionSourceLayers: { s1: { dataLayerId: 'L', layerKey: 'k' } as never },
    });
    expect(scope.where).toBeUndefined();
  });

  it('narrows a source over the same layer as a selection’s source', () => {
    const scope = resolveSourceScope({
      source: src('s2'),
      selections: [thr],
      selectionSourceLayers: { s1: { dataLayerId: 'L', layerKey: 'k' } as never },
    });
    expect(scope.where?.clauses).toEqual([{ field: 'income', op: '>', value: '15000' }]);
  });

  it('keeps the single selection argument working', () => {
    const scope = resolveSourceScope({ source: src('s1'), selection: cat });
    expect(scope.where?.clauses).toEqual([{ field: 'kind', op: '==', value: 'School' }]);
  });
});

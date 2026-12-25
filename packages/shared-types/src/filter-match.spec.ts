// SPDX-License-Identifier: AGPL-3.0-or-later
import { LOOSE_FROM, LOOSE_FROM_BASIC, LOOSE_TO, LOOSE_TO_BASIC, looseSqlExpr, looseText, matchesFilter } from './filter-match.js';
import type { MapLayerFilter } from './map.js';

/**
 * These cases exist to pin the JS evaluator to what the SQL and the
 * MapLibre expression already do, since a filter now has three
 * implementations and only one of them can be checked against a
 * database. Where a case looks surprising, the comment says which of
 * the other two it is agreeing with.
 */

const f = (
  clauses: MapLayerFilter['clauses'],
  combinator: 'all' | 'any' = 'all',
): MapLayerFilter => ({ combinator, clauses });

describe('matchesFilter: absent filter', () => {
  it('matches everything when the filter is missing or empty', () => {
    expect(matchesFilter({ a: 1 }, null)).toBe(true);
    expect(matchesFilter({ a: 1 }, undefined)).toBe(true);
    expect(matchesFilter({ a: 1 }, f([]))).toBe(true);
  });
});

describe('matchesFilter: equality', () => {
  it('compares on the text form, so 5 and "5" are one value', () => {
    // The engine reads attrs->>field, which is text. A filter authored
    // against a JSON number has to keep matching a layer that stored
    // the same value as a string.
    const filter = f([{ field: 'n', op: '==', value: '5' }]);
    expect(matchesFilter({ n: 5 }, filter)).toBe(true);
    expect(matchesFilter({ n: '5' }, filter)).toBe(true);
    expect(matchesFilter({ n: 6 }, filter)).toBe(false);
  });

  it('a missing value equals nothing', () => {
    const filter = f([{ field: 'status', op: '==', value: 'open' }]);
    expect(matchesFilter({}, filter)).toBe(false);
    expect(matchesFilter({ status: null }, filter)).toBe(false);
  });

  it('!= is TRUE for a missing value', () => {
    // SQL says this with IS DISTINCT FROM; a plain <> against NULL is
    // NULL and would drop the row. A reader asking for "not closed"
    // means to include the rows with nothing recorded.
    const filter = f([{ field: 'status', op: '!=', value: 'closed' }]);
    expect(matchesFilter({}, filter)).toBe(true);
    expect(matchesFilter({ status: null }, filter)).toBe(true);
    expect(matchesFilter({ status: 'open' }, filter)).toBe(true);
    expect(matchesFilter({ status: 'closed' }, filter)).toBe(false);
  });
});

describe('matchesFilter: numeric comparison', () => {
  const over = f([{ field: 'iron', op: '>=', value: '0.3' }]);

  it('compares numerically, not as text', () => {
    // "10" < "9" as strings; the whole point of these ops is that it
    // does not here.
    expect(matchesFilter({ iron: 10 }, over)).toBe(true);
    expect(matchesFilter({ iron: '10' }, over)).toBe(true);
    expect(matchesFilter({ iron: 0.29 }, over)).toBe(false);
  });

  it('is FALSE for a non-numeric value rather than coercing', () => {
    // pg_input_is_valid guards the SQL side; "n/a" >= 0.3 must not be
    // true just because the string sorts high.
    expect(matchesFilter({ iron: 'n/a' }, over)).toBe(false);
    expect(matchesFilter({ iron: '' }, over)).toBe(false);
    expect(matchesFilter({}, over)).toBe(false);
    expect(matchesFilter({ iron: null }, over)).toBe(false);
  });

  it('is FALSE when the CLAUSE value is not numeric', () => {
    const bad = f([{ field: 'iron', op: '>', value: 'lots' }]);
    expect(matchesFilter({ iron: 99 }, bad)).toBe(false);
  });

  it('handles the full set of orderings at the boundary', () => {
    const at = { v: 5 };
    expect(matchesFilter(at, f([{ field: 'v', op: '>', value: '5' }]))).toBe(
      false,
    );
    expect(matchesFilter(at, f([{ field: 'v', op: '>=', value: '5' }]))).toBe(
      true,
    );
    expect(matchesFilter(at, f([{ field: 'v', op: '<', value: '5' }]))).toBe(
      false,
    );
    expect(matchesFilter(at, f([{ field: 'v', op: '<=', value: '5' }]))).toBe(
      true,
    );
  });
});

describe('matchesFilter: contains and null tests', () => {
  it('contains is a plain substring test on the text form', () => {
    const filter = f([{ field: 'list', op: 'contains', value: 'Iron' }]);
    expect(matchesFilter({ list: 'Iron; Manganese' }, filter)).toBe(true);
    expect(matchesFilter({ list: 'Manganese' }, filter)).toBe(false);
    expect(matchesFilter({}, filter)).toBe(false);
  });

  it('not-contains is the opposite, and keeps rows with nothing recorded', () => {
    const filter = f([{ field: 'list', op: 'not-contains', value: 'iron' }]);
    expect(matchesFilter({ list: 'Iron; Manganese' }, filter)).toBe(false);
    expect(matchesFilter({ list: 'Manganese' }, filter)).toBe(true);
    expect(matchesFilter({}, filter)).toBe(true);
  });

  it('does not treat the value as a pattern', () => {
    // The SQL side escapes LIKE metacharacters for exactly this.
    const filter = f([{ field: 'code', op: 'contains', value: '%' }]);
    expect(matchesFilter({ code: 'a%b' }, filter)).toBe(true);
    expect(matchesFilter({ code: 'ab' }, filter)).toBe(false);
  });

  it('is-null and is-not-null treat absent and null alike', () => {
    const isNull = f([{ field: 'x', op: 'is-null', value: '' }]);
    const notNull = f([{ field: 'x', op: 'is-not-null', value: '' }]);
    expect(matchesFilter({}, isNull)).toBe(true);
    expect(matchesFilter({ x: null }, isNull)).toBe(true);
    expect(matchesFilter({ x: '' }, isNull)).toBe(false);
    expect(matchesFilter({ x: 0 }, notNull)).toBe(true);
    expect(matchesFilter({}, notNull)).toBe(false);
  });

  it('an empty string is a value, not a null', () => {
    expect(
      matchesFilter({ x: '' }, f([{ field: 'x', op: '==', value: '' }])),
    ).toBe(true);
  });

  it('false and 0 are values, not absences', () => {
    expect(
      matchesFilter({ x: false }, f([{ field: 'x', op: '==', value: 'false' }])),
    ).toBe(true);
    expect(
      matchesFilter({ x: 0 }, f([{ field: 'x', op: 'is-not-null', value: '' }])),
    ).toBe(true);
  });
});

describe('matchesFilter: combinators', () => {
  const clauses: MapLayerFilter['clauses'] = [
    { field: 'a', op: '==', value: '1' },
    { field: 'b', op: '==', value: '2' },
  ];

  it('all means AND', () => {
    expect(matchesFilter({ a: 1, b: 2 }, f(clauses, 'all'))).toBe(true);
    expect(matchesFilter({ a: 1, b: 9 }, f(clauses, 'all'))).toBe(false);
  });

  it('any means OR', () => {
    expect(matchesFilter({ a: 1, b: 9 }, f(clauses, 'any'))).toBe(true);
    expect(matchesFilter({ a: 9, b: 9 }, f(clauses, 'any'))).toBe(false);
  });
});

describe('matchesFilter: degenerate clauses', () => {
  it('a clause with no field is ignored, not treated as no match', () => {
    // The filter editor writes an empty row the moment the user adds a
    // clause. Dropping every feature while they pick a field would
    // make the map go blank mid-edit.
    expect(matchesFilter({ a: 1 }, f([{ field: '', op: '==', value: 'x' }]))).toBe(
      true,
    );
  });

  it('an operator this build does not know reads as absent', () => {
    const filter = {
      combinator: 'all',
      clauses: [{ field: 'a', op: 'sounds-like', value: 'x' }],
    } as unknown as MapLayerFilter;
    // Better to show a row the author meant to hide than to blank the
    // table after an older client saves a newer operator.
    expect(matchesFilter({ a: 1 }, filter)).toBe(true);
  });
});

describe('matchesFilter agrees with the map and SQL', () => {
  it('skips an incomplete clause instead of matching every row under any', () => {
    const f = {
      combinator: 'any' as const,
      clauses: [
        { field: '', op: '==' as const, value: '' },
        { field: 'status', op: '==' as const, value: 'open' },
      ],
    };
    expect(matchesFilter({ status: 'closed' }, f)).toBe(false);
    expect(matchesFilter({ status: 'open' }, f)).toBe(true);
  });

  it('contains ignores case, and is-null covers JSON null', () => {
    const c = { combinator: 'all' as const, clauses: [{ field: 'name', op: 'contains' as const, value: 'park' }] };
    expect(matchesFilter({ name: 'Central Park' }, c)).toBe(true);
    const n = { combinator: 'all' as const, clauses: [{ field: 'status', op: 'is-null' as const, value: '' }] };
    expect(matchesFilter({ status: null }, n)).toBe(true);
    expect(matchesFilter({}, n)).toBe(true);
  });
});

describe('matchesFilter: equals-loose', () => {
  it('ignores case and accents', () => {
    const filter = f([{ field: 'name', op: 'equals-loose', value: 'Carrefour' }]);
    expect(matchesFilter({ name: 'CARREFOUR' }, filter)).toBe(true);
    expect(matchesFilter({ name: 'carrefour' }, filter)).toBe(true);
    expect(matchesFilter({ name: 'Carrefour Express' }, filter)).toBe(false);
    const accents = f([{ field: 'n', op: 'equals-loose', value: 'S\u00e3o Jo\u00e3o' }]);
    expect(matchesFilter({ n: 'SAO JOAO' }, accents)).toBe(true);
    expect(matchesFilter({}, accents)).toBe(false);
  });

  it('folds the letters the map collator folds (#1931)', () => {
    const cases: Array<[string, string]> = [
      ['\u0141ukasz', 'Lukasz'],
      ['Sm\u00f8rrebr\u00f8d', 'Smorrebrod'],
      ['Gy\u0151r', 'Gyor'],
      ['\u00dd', 'y'],
      ['\u0160koda', 'Skoda'],
      ['\u00c6ther', 'aether'],
      ['Cafe\u0301', 'cafe'],
    ];
    for (const [a, b] of cases) {
      const filter = f([{ field: 'n', op: 'equals-loose', value: b }]);
      expect(matchesFilter({ n: a }, filter)).toBe(true);
    }
    expect(looseText('\u0142')).toBe('l');
  });
});

describe('looseSqlExpr', () => {
  it('spells out the ae ligature on a database that is not UTF8 too', () => {
    const sql = looseSqlExpr('col', { utf8: false });
    expect(sql).toContain("'\u00c6', 'AE'");
    expect(sql).toContain("'\u00e6', 'ae'");
    // The letters that need UTF8 stay out of the shorter list.
    expect(sql).not.toContain('\u0142');
  });
});

describe('loose lists cover the letters of single-byte encodings', () => {
  const bytes = Array.from({ length: 128 }, (_, i) => 0x80 + i);
  // The WHATWG 'iso-8859-1' label means windows-1252, so LATIN1 is its own code points.
  const latin1 = bytes.map((b) => String.fromCharCode(b));
  const win1252 = bytes.map((b) => new TextDecoder('windows-1252').decode(Uint8Array.of(b)));
  const folds = (c: string): string | null => {
    const base = c.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (c === '\u00d8') return 'O';
    if (c === '\u00f8') return 'o';
    return base !== c && /^[A-Za-z]$/.test(base) ? base : null;
  };

  it('the full list folds every accented letter that LATIN1 or WIN1252 can hold', () => {
    const missing = [...new Set([...latin1, ...win1252])].filter((c) => {
      const to = folds(c);
      if (!to) return false;
      const i = LOOSE_FROM.indexOf(c);
      return i === -1 || LOOSE_TO[i] !== to;
    });
    expect(missing).toEqual([]);
  });

  it('the shorter list folds every such letter that both encodings hold', () => {
    const both = latin1.filter((c) => win1252.includes(c));
    const missing = both.filter((c) => {
      const to = folds(c);
      if (!to) return false;
      const i = LOOSE_FROM_BASIC.indexOf(c);
      return i === -1 || LOOSE_TO_BASIC[i] !== to;
    });
    expect(missing).toEqual([]);
  });

  it('the shorter list holds only letters both encodings have', () => {
    for (const c of LOOSE_FROM_BASIC) {
      expect(latin1).toContain(c);
      expect(win1252).toContain(c);
    }
    expect(LOOSE_FROM_BASIC.length).toBe(LOOSE_TO_BASIC.length);
  });

  it('folds Soren with the o-slash on a server that is not UTF8', () => {
    expect(LOOSE_FROM_BASIC).toContain('\u00f8');
    expect(looseSqlExpr('c', { utf8: false })).toContain('\u00f8');
  });
});

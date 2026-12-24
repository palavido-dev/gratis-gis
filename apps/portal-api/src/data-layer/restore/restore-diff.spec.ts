// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkFilters, diffSql, isUuid, type RestoreFilters } from './restore-diff.js';

const base = (over: Partial<RestoreFilters> = {}): RestoreFilters => ({
  from: new Date('2026-12-16T10:30:00Z'),
  to: new Date('2026-12-16T11:00:00Z'),
  ...over,
});

describe('restore diff filters', () => {
  it('accepts a plain period', () => {
    expect(() => checkFilters(base())).not.toThrow();
  });
  it('refuses a period that ends before it starts', () => {
    expect(() => checkFilters(base({ to: new Date('2026-12-16T10:00:00Z') }))).toThrow(/end after/);
  });
  it('refuses an unparseable date and a non-uuid editor', () => {
    expect(() => checkFilters(base({ from: new Date('nope') }))).toThrow(/timestamps/);
    expect(() => checkFilters(base({ editor: 'sam' }))).toThrow(/user id/);
  });
  it('refuses a period longer than 31 days', () => {
    expect(() =>
      checkFilters(
        base({ from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z') }),
      ),
    ).toThrow(/31 days/);
  });
  it('refuses a bad bbox and a non-polygon area', () => {
    expect(() => checkFilters(base({ bbox: [10, 5, 5, 20] as never }))).not.toThrow();
    expect(() => checkFilters(base({ bbox: [-200, 0, 5, 20] }))).toThrow(/bbox/);
    expect(() => checkFilters(base({ area: { type: 'Point', coordinates: [0, 0] } }))).toThrow(
      /Polygon/,
    );
  });
  it('refuses a malformed area with a plain message, not a database error', () => {
    const poly = (ring: unknown) => ({ type: 'Polygon', coordinates: [ring] }) as never;
    const ok = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 0],
    ];
    expect(() => checkFilters(base({ area: poly(ok) }))).not.toThrow();
    for (const bad of [
      [
        [0, 0],
        [1, 1],
      ],
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      [
        [0, 0],
        [1, 0],
        [Number.NaN, 1],
        [0, 0],
      ],
      [
        [0, 0],
        [1, 0],
        [400, 1],
        [0, 0],
      ],
      [
        [0, 0],
        [1, 0],
        ['1', 1],
        [0, 0],
      ],
    ]) {
      expect(() => checkFilters(base({ area: poly(bad) }))).toThrow(/could not be read/);
    }
    expect(() =>
      checkFilters(base({ area: { type: 'MultiPolygon', coordinates: [] } as never })),
    ).toThrow(/could not be read/);
  });
  it('recognises uuids', () => {
    expect(isUuid('26000000-0000-4000-8000-000000000002')).toBe(true);
    expect(isUuid('system')).toBe(false);
  });
  it('builds a statement that carries the values as parameters, never in the text', () => {
    const sql = diffSql(
      'data_layer:i:l',
      base({ editor: '26000000-0000-4000-8000-000000000002', field: "x'; DROP TABLE y;--" }),
    );
    expect(sql.sql).not.toContain('DROP TABLE');
    expect(sql.values).toContain("x'; DROP TABLE y;--");
    expect(sql.values).toContain('data_layer:i:l');
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  filterBody,
  filterQuery,
  fromLocalInput,
  periodAround,
  quickPeriods,
  representativePoint,
  reviewSelection,
  spanKm,
  toLocalInput,
  editedAfterChip,
  type Change,
} from './restore-flow';

const ana = { id: 'a', name: 'Ana K.' };
const sam = { id: 's', name: 'Sam R.' };
const jo = { id: 'j', name: 'Jo T.' };

const change = (o: Partial<Change> = {}): Change => ({
  id: 'x',
  kind: 'changed',
  changedFields: ['condition'],
  geometryChanged: false,
  firstEditAt: '2026-12-16T10:00:00Z',
  lastEditAt: '2026-12-16T10:05:00Z',
  editCount: 1,
  editors: [sam],
  alsoEditedBy: [],
  editedAfter: false,
  editedAfterBy: null,
  editedAfterVia: null,
  location: { type: 'Point', coordinates: [-117.1, 32.7] },
  previousLocation: null,
  ...o,
});

describe('periods', () => {
  it('round-trips a local date-time input', () => {
    const d = new Date(2026, 11, 16, 10, 30);
    expect(toLocalInput(d)).toBe('2026-12-16T10:30');
    expect(fromLocalInput('2026-12-16T10:30')!.getTime()).toBe(d.getTime());
    expect(fromLocalInput('')).toBeNull();
    expect(fromLocalInput('soon')).toBeNull();
  });

  it('offers quick periods that end now or at midnight, in order', () => {
    const now = new Date(2026, 11, 16, 15, 20);
    const q = Object.fromEntries(quickPeriods(now).map((p) => [p.key, p]));
    expect(q.hour!.to.getTime()).toBe(now.getTime());
    expect(now.getTime() - q.hour!.from.getTime()).toBe(3_600_000);
    expect(q.today!.from.getHours()).toBe(0);
    expect(q.yesterday!.to.getTime()).toBe(q.today!.from.getTime());
    expect(q.yesterday!.from.getDate()).toBe(15);
    expect(q.week!.from.getDate()).toBe(9);
  });

  it('pads a busy stretch by a minute each side', () => {
    const p = periodAround({ from: '2026-12-16T10:42:00Z', to: '2026-12-16T10:44:00Z' });
    expect(p.from.toISOString()).toBe('2026-12-16T10:41:00.000Z');
    expect(p.to.toISOString()).toBe('2026-12-16T10:45:00.000Z');
  });
});

describe('geometry helpers', () => {
  it('finds a point in any geometry', () => {
    expect(representativePoint({ type: 'Point', coordinates: [1, 2] })).toEqual([1, 2]);
    expect(
      representativePoint({
        type: 'Polygon',
        coordinates: [
          [
            [3, 4],
            [5, 6],
            [3, 4],
          ],
        ],
      }),
    ).toEqual([3, 4]);
    expect(
      representativePoint({
        type: 'GeometryCollection',
        geometries: [{ type: 'Point', coordinates: [7, 8] }],
      }),
    ).toEqual([7, 8]);
    expect(representativePoint(null)).toBeNull();
    expect(representativePoint({ type: 'Point' })).toBeNull();
  });

  it('measures how far apart points are', () => {
    expect(spanKm([])).toBe(0);
    expect(spanKm([[0, 0]])).toBe(0);
    // About 111 km per degree of latitude.
    const d = spanKm([
      [0, 0],
      [0, 1],
    ]);
    expect(d).toBeGreaterThan(110);
    expect(d).toBeLessThan(112);
  });
});

describe('reviewSelection', () => {
  const opts = { removeAdded: false, includeEditedAfter: false };

  it('is clean for one person in one place', () => {
    const r = reviewSelection([change({ id: '1' }), change({ id: '2' })], opts);
    expect(r.count).toBe(2);
    expect(r.warnings).toEqual([]);
    expect(r.needsTypedCount).toBe(false);
    expect(r.people).toEqual([{ name: 'Sam R.', records: 2 }]);
  });

  it('warns about several people and asks for the count only when it is also large', () => {
    const few = reviewSelection([change({ editors: [sam] }), change({ editors: [jo] })], opts);
    expect(few.warnings.join(' ')).toMatch(/2 people/);
    expect(few.needsTypedCount).toBe(false);
    const many = reviewSelection(
      Array.from({ length: 101 }, (_, i) => change({ id: String(i), editors: [i % 2 ? sam : jo] })),
      opts,
    );
    expect(many.needsTypedCount).toBe(true);
    const one = reviewSelection(
      Array.from({ length: 300 }, (_, i) => change({ id: String(i) })),
      opts,
    );
    expect(one.needsTypedCount).toBe(false);
  });

  it('warns when the records are more than 25 km apart', () => {
    const r = reviewSelection(
      [
        change({ location: { type: 'Point', coordinates: [-117.1, 32.7] } }),
        change({ location: { type: 'Point', coordinates: [-117.1, 33.2] } }),
      ],
      opts,
    );
    expect(r.spanKm).toBeGreaterThan(50);
    expect(r.warnings.join(' ')).toMatch(/spread over about \d+ km/);
    const near = reviewSelection(
      [
        change({ location: { type: 'Point', coordinates: [-117.1, 32.7] } }),
        change({ location: { type: 'Point', coordinates: [-117.11, 32.71] } }),
      ],
      opts,
    );
    expect(near.warnings).toEqual([]);
  });

  it('says what happens to records edited after, added ones and ones with no history', () => {
    const rows = [
      change({ editedAfter: true, editedAfterBy: ana, editedAfterVia: 'person' }),
      change({ kind: 'added' }),
      change({ kind: 'unknown_before' }),
    ];
    const r = reviewSelection(rows, opts);
    expect(r.warnings.join('\n')).toMatch(/edited again after the period and will be left alone/);
    expect(r.warnings.join('\n')).toMatch(/added record will be left in place/);
    expect(r.warnings.join('\n')).toMatch(/cannot be restored/);
    const ticked = reviewSelection(rows, { removeAdded: true, includeEditedAfter: true });
    expect(ticked.warnings.join('\n')).toMatch(
      /Only the fields that still hold the mistaken value/,
    );
    expect(ticked.warnings.join('\n')).not.toMatch(/left in place/);
  });

  it('counts records with no location and refuses more than one request restores', () => {
    const r = reviewSelection([change({ location: null })], opts);
    expect(r.withoutLocation).toBe(1);
    expect(
      reviewSelection(
        Array.from({ length: 501 }, (_, i) => change({ id: String(i) })),
        opts,
      ).tooMany,
    ).toBe(true);
    expect(
      reviewSelection(
        Array.from({ length: 500 }, (_, i) => change({ id: String(i) })),
        opts,
      ).tooMany,
    ).toBe(false);
  });
});

describe('chips and filters', () => {
  it('names a newer version by who or what wrote it', () => {
    expect(editedAfterChip(change())).toBeNull();
    expect(
      editedAfterChip(change({ editedAfter: true, editedAfterBy: ana, editedAfterVia: 'person' })),
    ).toBe('Ana K. edited it after');
    expect(
      editedAfterChip(change({ editedAfter: true, editedAfterBy: sam, editedAfterVia: 'undo' })),
    ).toBe('Changed by an undo after');
    expect(
      editedAfterChip(change({ editedAfter: true, editedAfterBy: sam, editedAfterVia: 'restore' })),
    ).toBe('Restored after');
  });

  it('writes only the filters that are set', () => {
    expect(filterBody({})).toEqual({});
    expect(filterQuery({})).toBe('');
    const f = {
      kinds: ['deleted', 'moved'] as never,
      editor: 'e1',
      field: 'condition',
      includeNoLocation: true,
      bbox: [1, 2, 3, 4] as [number, number, number, number],
    };
    expect(filterBody(f)).toEqual({
      kinds: ['deleted', 'moved'],
      editor: 'e1',
      field: 'condition',
      includeNoLocation: true,
      bbox: [1, 2, 3, 4],
    });
    expect(filterQuery(f)).toBe(
      'kinds=deleted%2Cmoved&editor=e1&field=condition&includeNoLocation=true&bbox=1%2C2%2C3%2C4',
    );
  });
});

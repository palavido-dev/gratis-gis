// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_AREA_CORNERS,
  areaFromCorners,
  centerPoint,
  chooseRestoreLayer,
  resolveRestoreEntry,
  cornersOf,
  filterBody,
  filterQuery,
  formatDistance,
  fromLocalInput,
  leftAloneLines,
  periodZoneLabel,
  moveSummary,
  runIsActive,
  runProgress,
  wrapLongitude,
  showPlace,
  showValue,
  planLines,
  periodAround,
  quickPeriods,
  representativePoint,
  reviewSelection,
  spanKm,
  timeZoneLabel,
  utcOffset,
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

  it('counts only the records acted on and lists the rest as left alone', () => {
    const rows = [
      change({ id: 'a', kind: 'changed' }),
      change({ id: 'b', editedAfter: true, editedAfterBy: ana, editedAfterVia: 'person' }),
      change({ id: 'c', kind: 'added' }),
      change({ id: 'd', kind: 'unknown_before' }),
    ];
    const r = reviewSelection(rows, opts);
    expect(r.chosen).toBe(4);
    expect(r.count).toBe(1);
    expect(r.acted.map((c) => c.id)).toEqual(['a']);
    expect(r.leftAlone.map((l) => [l.change.id, l.why])).toEqual([
      ['b', 'edited_after'],
      ['c', 'added'],
      ['d', 'unknown_before'],
    ]);
    expect(planLines(r)).toEqual(['Put the old values back on 1 changed record.']);
    expect(leftAloneLines(r)).toHaveLength(3);
    const ticked = reviewSelection(rows, { removeAdded: true, includeEditedAfter: true });
    expect(ticked.count).toBe(3);
    expect(ticked.leftAlone.map((l) => l.why)).toEqual(['unknown_before']);
    expect(ticked.warnings.join('\n')).toMatch(
      /Only the fields that still hold the mistaken value/,
    );
    expect(planLines(ticked).join(' ')).toMatch(/Remove 1 added record/);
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

describe('units, time zone and geometry helpers', () => {
  it("shows distance in the person's units", () => {
    expect(formatDistance(50, 'metric')).toMatch(/50 km/);
    expect(formatDistance(50, 'imperial')).toMatch(/31 mi/);
  });

  it('finds the middle of a line or polygon', () => {
    expect(centerPoint({ type: 'Point', coordinates: [1, 2] })).toEqual([1, 2]);
    const mid = centerPoint({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [4, 2],
      ],
    });
    expect(mid).toEqual([2, 1]);
    expect(centerPoint(null)).toBeNull();
  });

  it('names a time zone', () => {
    expect(timeZoneLabel(new Date('2026-12-24T12:00:00Z'), 'en-US')).toMatch(/\S/);
  });
});

describe('limits, others and zones', () => {
  const opts = { removeAdded: false, includeEditedAfter: false };
  it('counts the 500 limit on the records acted on, not on those left alone', () => {
    const acted = Array.from({ length: 490 }, (_, i) => change({ id: `a${i}` }));
    const alone = Array.from({ length: 30 }, (_, i) =>
      change({ id: `b${i}`, kind: 'unknown_before' }),
    );
    const r = reviewSelection([...acted, ...alone], opts);
    expect(r.count).toBe(490);
    expect(r.tooMany).toBe(false);
  });

  it('leaves alone records others also edited, only when restoring whole records', () => {
    const rows = [change({ id: 'a', alsoEditedBy: [sam] }), change({ id: 'b' })];
    expect(reviewSelection(rows, { ...opts, mode: 'fields' }).count).toBe(2);
    const whole = reviewSelection(rows, { ...opts, mode: 'whole' });
    expect(whole.count).toBe(1);
    expect(whole.leftAlone[0]?.why).toBe('others_edited');
  });

  it('says the zone once, and both only when the clocks changed', () => {
    expect(utcOffset(new Date('2026-12-24T12:00:00Z'))).toMatch(/^UTC([+-]\d+(:\d\d)?)?$/);
    const one = periodZoneLabel(
      new Date('2026-12-01T12:00:00Z'),
      new Date('2026-12-02T12:00:00Z'),
      'en-US',
    );
    expect(one).toMatch(/^Times are in your time zone \(.+\)\.$/);
    expect(one).not.toMatch(/From|To as|UTC\+00:00/);
    expect(one.match(/UTC/g)).toHaveLength(1);
    // A period across a clock change (or any two offsets) names both.
    const spans = periodZoneLabel(
      new Date('2026-01-15T12:00:00Z'),
      new Date('2026-07-15T12:00:00Z'),
      'en-US',
    );
    const jan = utcOffset(new Date('2026-01-15T12:00:00Z'));
    const jul = utcOffset(new Date('2026-07-15T12:00:00Z'));
    expect(spans.match(/UTC/g)).toHaveLength(jan === jul ? 1 : 2);
  });

  it('describes a move by distance and direction', () => {
    const a = { type: 'Point', coordinates: [-117.0, 33.0] };
    const north = { type: 'Point', coordinates: [-117.0, 33.003] };
    expect(moveSummary(a, north, 'metric')).toBe('about 330 m north');
    expect(moveSummary(a, { type: 'Point', coordinates: [-116.9, 33.0] }, 'metric')).toMatch(
      /km east$/,
    );
    expect(moveSummary(a, a, 'metric')).toBeNull();
    expect(moveSummary(a, null, 'metric')).toBeNull();
  });
});

describe('background restores', () => {
  it('knows which runs are still going and how far they are', () => {
    const counts = { selected: 600, restored: 250, partly: 0, skipped: 10 };
    expect(runIsActive({ status: 'queued' })).toBe(true);
    expect(runIsActive({ status: 'undoing' })).toBe(true);
    expect(runIsActive({ status: 'applied' })).toBe(false);
    expect(runIsActive({ status: 'cancelled' })).toBe(false);
    expect(runProgress({ status: 'applying', counts, undoProgress: null })).toEqual({
      done: 260,
      total: 600,
    });
    expect(
      runProgress({ status: 'queued', counts: { selected: 600 }, undoProgress: null }),
    ).toEqual({
      done: 0,
      total: 600,
    });
    expect(
      runProgress({ status: 'undoing', counts, undoProgress: { done: 100, total: 590 } }),
    ).toEqual({ done: 100, total: 590 });
    expect(runProgress({ status: 'applied', counts, undoProgress: null })).toBeNull();
  });
});

describe('drawn areas and compare values', () => {
  it('brings corners from a repeated world copy back, and refuses a shape wider than half the world', () => {
    expect(wrapLongitude(190)).toBe(-170);
    expect(wrapLongitude(-190)).toBe(170);
    expect(wrapLongitude(45)).toBe(45);
    const copy = areaFromCorners([
      [-117 + 360, 33],
      [-116 + 360, 33],
      [-116.5 + 360, 34],
    ]);
    expect(copy?.coordinates[0]![0]).toEqual([-117, 33]);
    expect(
      areaFromCorners([
        [-170, 0],
        [170, 0],
        [0, 10],
      ]),
    ).toBeNull();
  });

  it('closes the corners into a polygon, rounds them and caps their number', () => {
    expect(
      areaFromCorners([
        [1, 2],
        [3, 4],
      ]),
    ).toBeNull();
    const a = areaFromCorners([
      [-117.123456789, 32.7],
      [-117.1, 32.7],
      [-117.1, 32.72],
    ])!;
    expect(a.coordinates[0]).toHaveLength(4);
    expect(a.coordinates[0]![0]).toEqual([-117.12346, 32.7]);
    expect(a.coordinates[0]![3]).toEqual(a.coordinates[0]![0]);
    expect(cornersOf(a)).toHaveLength(3);
    const many = Array.from({ length: 90 }, (_, i): [number, number] => [i / 100, (i % 7) / 10]);
    expect(cornersOf(areaFromCorners(many)!)).toHaveLength(MAX_AREA_CORNERS);
  });

  it('sends a drawn area instead of a map view, in the list body and the tile address', () => {
    const area = areaFromCorners([
      [0, 0],
      [1, 0],
      [1, 1],
    ])!;
    const both = { area, bbox: [0, 0, 1, 1] as [number, number, number, number] };
    expect(filterBody(both)).toEqual({ area });
    expect(filterBody(both)).not.toHaveProperty('bbox');
    expect(new URLSearchParams(filterQuery(both)).get('area')).toBe(JSON.stringify(area));
    expect(filterQuery(both)).not.toMatch(/bbox/);
  });

  it('writes values and places as short text', () => {
    expect(showValue(null)).toBe('empty');
    expect(showValue('')).toBe('empty');
    expect(showValue(4)).toBe('4');
    expect(showValue(false)).toBe('false');
    expect(showValue(['a', 'b'])).toBe('["a","b"]');
    expect(showPlace(null)).toBe('no location');
    expect(showPlace({ type: 'Point', coordinates: [-117.1, 32.7] })).toBe('32.70000, -117.10000');
  });
});

describe('chooseRestoreLayer', () => {
  it('opens the only layer of a one-layer item, named or not', () => {
    expect(chooseRestoreLayer(['a'], undefined)).toEqual({ kind: 'open', id: 'a' });
    expect(chooseRestoreLayer(['a'], 'gone')).toEqual({ kind: 'open', id: 'a' });
  });
  it('opens the named layer of a several-layer item', () => {
    expect(chooseRestoreLayer(['a', 'b'], 'b')).toEqual({ kind: 'open', id: 'b' });
  });
  it('asks the person to pick when a several-layer item has no layer, or an unknown one', () => {
    expect(chooseRestoreLayer(['a', 'b'], undefined)).toEqual({ kind: 'pick' });
    expect(chooseRestoreLayer(['a', 'b'], '')).toEqual({ kind: 'pick' });
    expect(chooseRestoreLayer(['a', 'b'], 'gone')).toEqual({ kind: 'pick' });
  });
  it('has nothing to open for an item with no layers', () => {
    expect(chooseRestoreLayer([], 'a')).toEqual({ kind: 'none' });
  });
});

describe('resolveRestoreEntry', () => {
  const yes = async () => ({ available: true, maxRecords: 20000, directRecords: 500 });
  const no = async () => ({ available: false });
  const denied = async () => null;
  const never = async () => false;

  it('shows no picker to someone who may not restore, or when the feature is off', async () => {
    expect(await resolveRestoreEntry(['a', 'b'], undefined, null, no, never)).toEqual({
      kind: 'notfound',
    });
    expect(await resolveRestoreEntry(['a', 'b'], undefined, null, denied, never)).toEqual({
      kind: 'notfound',
    });
    expect(await resolveRestoreEntry(['a', 'b'], 'zzz', null, denied, never)).toEqual({
      kind: 'notfound',
    });
  });
  it('shows the picker only after the check passes', async () => {
    const probed: string[] = [];
    const probe = async (id: string) => {
      probed.push(id);
      return yes();
    };
    expect(await resolveRestoreEntry(['a', 'b'], undefined, null, probe, never)).toEqual({
      kind: 'pick',
    });
    expect(probed).toEqual(['a']);
  });
  it('opens the named layer with its limits', async () => {
    expect(await resolveRestoreEntry(['a', 'b'], 'b', null, yes, never)).toEqual({
      kind: 'open',
      id: 'b',
      maxRecords: 20000,
      directRecords: 500,
    });
  });
  it('opens the layer of a run when the link has a run and no layer', async () => {
    const runLayer = async (id: string, rid: string) => id === 'b' && rid === 'r1';
    expect(await resolveRestoreEntry(['a', 'b'], undefined, 'r1', yes, runLayer)).toMatchObject({
      kind: 'open',
      id: 'b',
    });
    expect(await resolveRestoreEntry(['a', 'b'], undefined, 'other', yes, runLayer)).toEqual({
      kind: 'pick',
    });
  });
  it('does not look for a run once the access check fails', async () => {
    let looked = false;
    await resolveRestoreEntry(['a', 'b'], undefined, 'r1', no, async () => {
      looked = true;
      return true;
    });
    expect(looked).toBe(false);
  });
});

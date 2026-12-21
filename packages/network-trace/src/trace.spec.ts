// SPDX-License-Identifier: AGPL-3.0-or-later
import { prepare, runCheck, runTrace } from './index';
import type { GeoFeature } from './index';

const LON0 = -80.49;
const LAT0 = 43.45;
const M_LAT = 111320;
const M_LON = 111320 * Math.cos((LAT0 * Math.PI) / 180);
/** A spot `dx` metres east and `dy` metres north of the origin. */
const at = (dx: number, dy: number): [number, number] => [LON0 + dx / M_LON, LAT0 + dy / M_LAT];
const line = (id: string, ...pts: [number, number][]): GeoFeature => ({
  id,
  geometry: { type: 'LineString', coordinates: pts.map(([x, y]) => at(x, y)) },
  properties: {},
});
const point = (id: string, x: number, y: number, properties: Record<string, unknown> = {}): GeoFeature => ({
  id,
  geometry: { type: 'Point', coordinates: at(x, y) },
  properties,
});

describe('a water main in map coordinates', () => {
  const pipes = [line('p1', [0, 0], [100, 0]), line('p2', [100, 0], [200, 0]), line('p3', [200, 0], [300, 0])];
  const valves = [point('v1', 100, 0), point('v2', 200, 0)];
  const prepared = prepare({ kind: 'water' }, pipes, valves);

  it('isolates the pipe under a clicked spot and names the valves with positions', () => {
    const [lon, lat] = at(150, 2);
    const out = runTrace(prepared, { kind: 'isolate', at: { point: { lon, lat } } });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.result.start.pipeId).toBe('p2');
    expect(out.result.valvesToClose.map((v) => v.id)).toEqual(['v1', 'v2']);
    expect(out.result.lengthMetres).toBeGreaterThan(99);
    expect(out.result.lengthMetres).toBeLessThan(101);
    const v1 = out.result.valvesToClose[0] as { lon: number; lat: number };
    expect(v1.lon).toBeCloseTo(at(100, 0)[0], 9);
    // The highlight is the stretch between the valves, in map coordinates.
    const total = out.result.highlight.features.reduce((n, f) => n + f.geometry.coordinates.length, 0);
    expect(total).toBeGreaterThanOrEqual(2);
    const first = out.result.highlight.features[0]?.geometry.coordinates[0] as [number, number];
    expect(first[0]).toBeCloseTo(at(100, 0)[0], 6);
  });

  it('widens past a valve that will not turn', () => {
    const [lon, lat] = at(150, 0);
    const out = runTrace(prepared, { kind: 'isolate', at: { point: { lon, lat } }, brokenValves: ['v2'] });
    expect(out.ok && out.result.valvesToClose.map((v) => v.id)).toEqual(['v1']);
    expect(out.ok && out.result.widenedAcross.map((v) => v.id)).toEqual(['v2']);
  });

  it('says no pipe nearby for a spot far from any pipe', () => {
    const [lon, lat] = at(150, 500);
    expect(runTrace(prepared, { kind: 'isolate', at: { point: { lon, lat } } })).toEqual({ ok: false, reason: 'noPipeNearby' });
  });

  it('refuses up and downstream on water', () => {
    expect(runTrace(prepared, { kind: 'downstream', at: { pipeId: 'p1' } })).toEqual({ ok: false, reason: 'waterHasNoDirection' });
  });

  it('answers connected for the whole main', () => {
    const out = runTrace(prepared, { kind: 'connected', at: { pipeId: 'p1' } });
    expect(out.ok && out.result.pipeIds).toEqual(['p1', 'p2', 'p3']);
  });

  it('reads a shut valve from the mapped field and never lists it to close', () => {
    const shut = prepare({ kind: 'water', valveClosedField: 'status' }, pipes, [point('v1', 100, 0, { status: 'Closed' }), point('v2', 200, 0)]);
    const out = runTrace(shut, { kind: 'isolate', at: { pipeId: 'p2', position: 50 } });
    expect(out.ok && out.result.alreadyClosed.map((v) => v.id)).toEqual(['v1']);
    expect(out.ok && out.result.valvesToClose.map((v) => v.id)).toEqual(['v2']);
  });
});

describe('a storm sewer in map coordinates', () => {
  const pipes = [
    { ...line('a', [0, 0], [100, 0]), properties: {} },
    { ...line('b', [100, 0], [200, 0]), properties: {} },
    { ...line('c', [200, 0], [300, 0]), properties: { flip: true } },
  ];
  it('follows the drawn direction, and the reversed field when set', () => {
    const p = prepare({ kind: 'gravity' }, pipes.slice(0, 2), [], [point('m1', 100, 0)]);
    const down = runTrace(p, { kind: 'downstream', at: { pipeId: 'a', position: 20 } });
    expect(down.ok && down.result.pipeIds).toEqual(['a', 'b']);
    const up = runTrace(p, { kind: 'upstream', at: { pipeId: 'b', position: 50 } });
    expect(up.ok && up.result.pipeIds).toEqual(['a', 'b']);
    const flipped = prepare({ kind: 'gravity', reversedField: 'flip' }, pipes, [], [point('m1', 100, 0), point('m2', 200, 0)]);
    const d = runTrace(flipped, { kind: 'downstream', at: { pipeId: 'a', position: 20 } });
    expect(d.ok && d.result.pipeIds).toEqual(['a', 'b']); // c flows toward b, so it does not take flow from b
  });
});

describe('multi-part lines and unusable features', () => {
  it('gives the second part its own id and counts what it cannot use', () => {
    const multi: GeoFeature = {
      id: 'm',
      geometry: { type: 'MultiLineString', coordinates: [[at(0, 0), at(50, 0)], [at(50, 0), at(100, 0)]] },
    };
    const bad: GeoFeature = { id: 'x', geometry: null };
    const p = prepare({ kind: 'water' }, [multi, bad]);
    expect(p.net.pipes.map((n) => n.id)).toEqual(['m', 'm#1']);
    expect(p.skipped.pipes).toBe(1);
  });
});

describe('the checker in map coordinates', () => {
  it('puts a position on a near miss and keeps the link id in a stale-link finding', () => {
    const pipes = [line('a', [0, 0], [50, 0]), line('b', [51.3, 0], [100, 0])];
    const p = prepare({ kind: 'water' }, pipes);
    const out = runCheck(p);
    const gap = out.findings.find((f) => f.kind === 'nearMiss');
    expect(gap?.lon).toBeDefined();
    expect(gap && 'x' in gap).toBe(false);

    const [lon, lat] = at(900, 900);
    const stale = prepare(
      { kind: 'water', links: [{ id: 'L-1', from: { pipeId: 'b', end: 0, at: { lon, lat } }, to: { pipeId: 'a', end: 1, at: { lon, lat } } }] },
      pipes,
    );
    const f = runCheck(stale).findings.find((x) => x.kind === 'staleLink');
    expect(f).toMatchObject({ key: 'link:L-1', reason: 'moved' });
  });

  it('joins a link made at a spot and drops the gap finding', () => {
    const pipes = [line('a', [0, 0], [50, 0]), line('b', [51.3, 0], [100, 0])];
    const a = at(50, 0);
    const b = at(51.3, 0);
    const p = prepare(
      { kind: 'water', links: [{ id: 'L-2', from: { pipeId: 'b', end: 0, at: { lon: b[0], lat: b[1] } }, to: { pipeId: 'a', end: 1, at: { lon: a[0], lat: a[1] } } }] },
      pipes,
    );
    expect(p.net.report.linksApplied).toBe(1);
    expect(runCheck(p).findings.filter((f) => f.kind === 'nearMiss')).toHaveLength(0);
  });
});

describe('customers on a trace', () => {
  const pipes = [line('p1', [0, 0], [100, 0]), line('p2', [100, 0], [200, 0]), line('p3', [200, 0], [300, 0])];
  const valves = [point('v1', 100, 0), point('v2', 200, 0)];
  const customers = [
    point('c1', 50, 10, { use: 10, name: 'Mill St' }),
    point('c2', 120, -5, { use: 4, name: 'Oak Ave' }),
    point('c3', 180, 8, { use: '6' }),
    point('c4', 250, 3, { use: 2 }),
    point('far', 150, 400, { use: 99 }),
  ];
  const prepared = prepare({ kind: 'water', customerLabelField: 'name', customerSumFields: ['use'] }, pipes, valves, [], customers);

  it('counts the customers between the valves and adds up a column', () => {
    const [lon, lat] = at(150, 0);
    const out = runTrace(prepared, { kind: 'isolate', at: { point: { lon, lat } } });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.result.customers?.count).toBe(2);
    expect(out.result.customers?.list.map((c) => c.id).sort()).toEqual(['c2', 'c3']);
    expect(out.result.customers?.list.find((c) => c.id === 'c2')?.label).toBe('Oak Ave');
    expect(out.result.customers?.sums).toEqual({ use: 10 });
    expect(out.result.customers?.truncated).toBe(false);
    expect(out.result.customers?.uncounted).toBe(1);
  });

  it('leaves a customer with no pipe nearby out of every trace and reports it', () => {
    expect(prepared.customers?.unattached.map((c) => c.id)).toEqual(['far']);
    const [lon, lat] = at(150, 0);
    const all = runTrace(prepared, { kind: 'connected', at: { point: { lon, lat } } });
    expect(all.ok && all.result.customers?.count).toBe(4);
  });

  it('lists a customer with no pipe nearby as a finding that can be dismissed', () => {
    const found = runCheck(prepared).findings.filter((f) => f.kind === 'customerNoPipe');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ customerId: 'far', key: 'customerNoPipe:far' });
    expect(found[0]?.lon).toBeCloseTo(at(150, 400)[0], 9);
    expect(runCheck(prepared).summary.counts.customerNoPipe).toBe(1);
    const hidden = runCheck(prepared, { dismissed: ['customerNoPipe:far'] });
    expect(hidden.findings.some((f) => f.kind === 'customerNoPipe')).toBe(false);
  });

  it('widens to the customers beyond a valve that will not turn', () => {
    const [lon, lat] = at(150, 0);
    const out = runTrace(prepared, { kind: 'isolate', at: { point: { lon, lat } }, brokenValves: ['v2'] });
    expect(out.ok && out.result.customers?.count).toBe(3);
  });

  it('keeps the list short but counts everyone', () => {
    const many = Array.from({ length: 5 }, (_, i) => point(`m${i}`, 110 + i, 1, { use: 1 }));
    const p = prepare({ kind: 'water', customerSumFields: ['use'] }, pipes, valves, [], many);
    const [lon, lat] = at(150, 0);
    const out = runTrace(p, { kind: 'isolate', at: { point: { lon, lat } } });
    expect(out.ok && out.result.customers?.count).toBe(5);
    expect(p.customers?.affected([{ pipeId: 'p2', from: 0, to: 100 }], 2).truncated).toBe(true);
    const capped = runTrace(p, { kind: 'isolate', at: { point: { lon, lat } }, customerListCap: 3 });
    expect(capped.ok && capped.result.customers?.list).toHaveLength(3);
    expect(capped.ok && capped.result.customers?.count).toBe(5);
  });

  it('has no customers entry when the network has no customers layer', () => {
    const p = prepare({ kind: 'water' }, pipes, valves);
    const [lon, lat] = at(150, 0);
    const out = runTrace(p, { kind: 'isolate', at: { point: { lon, lat } } });
    expect(out.ok && out.result.customers).toBeUndefined();
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { call, type CallResult } from './index';

/** A small water grid: 4 x 4 nodes, 100 m apart, a valve on every pipe's middle. */
function grid() {
  const lon0 = -80.5;
  const lat0 = 43.45;
  const d = 0.001;
  const pipes: unknown[] = [];
  const valves: unknown[] = [];
  let n = 0;
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const x = lon0 + i * d;
      const y = lat0 + j * d;
      if (i < 3) {
        pipes.push({ id: `p${n++}`, geometry: { type: 'LineString', coordinates: [[x, y], [x + d, y]] }, properties: {} });
        valves.push({ id: `v${valves.length}`, geometry: { type: 'Point', coordinates: [x + d / 2, y] }, properties: {} });
      }
      if (j < 3) pipes.push({ id: `p${n++}`, geometry: { type: 'LineString', coordinates: [[x, y], [x, y + d]] }, properties: {} });
    }
  }
  return { pipes, valves, at: { lon: lon0 + 1.5 * d, lat: lat0 + d } };
}

function run(name: string, args: unknown): CallResult {
  return JSON.parse(call(name, JSON.stringify(args))) as CallResult;
}

describe('network.* surface', () => {
  const g = grid();

  it('refuses a trace before a network is loaded', () => {
    const r = run('network.trace', { key: 'none', request: { kind: 'connected', at: { point: g.at } } });
    expect(r.ok).toBe(false);
  });

  it('loads, traces, checks and unloads', () => {
    const loaded = run('network.load', { key: 'a', config: { kind: 'water' }, pipes: g.pipes, valves: g.valves });
    expect(loaded).toEqual({ ok: true, result: { skipped: { pipes: 0, valves: 0, structures: 0 } } });

    const iso = run('network.trace', { key: 'a', request: { kind: 'isolate', at: { point: g.at } } });
    expect(iso.ok).toBe(true);
    const out = (iso as { result: { ok: boolean; result: { valvesToClose: unknown[] } } }).result;
    expect(out.ok).toBe(true);
    expect(out.result.valvesToClose.length).toBeGreaterThan(0);

    const chk = run('network.check', { key: 'a' });
    expect(chk.ok).toBe(true);

    expect(run('network.unload', { key: 'a' })).toEqual({ ok: true, result: { removed: true } });
    expect(run('network.trace', { key: 'a', request: { kind: 'connected', at: { point: g.at } } }).ok).toBe(false);
  });

  it('keeps only the two most recently used networks', () => {
    for (const key of ['x', 'y', 'z']) run('network.load', { key, config: { kind: 'water' }, pipes: g.pipes });
    const req = { kind: 'connected', at: { point: g.at } };
    expect(run('network.trace', { key: 'x', request: req }).ok).toBe(false);
    expect(run('network.trace', { key: 'y', request: req }).ok).toBe(true);
    expect(run('network.trace', { key: 'z', request: req }).ok).toBe(true);
  });
});

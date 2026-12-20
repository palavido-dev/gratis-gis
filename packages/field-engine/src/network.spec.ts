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
    run('network.begin', { key: 'a', config: { kind: 'water' } });
    run('network.add', { key: 'a', layer: 'pipes', features: g.pipes.slice(0, 5) });
    run('network.add', { key: 'a', layer: 'pipes', features: g.pipes.slice(5) });
    run('network.add', { key: 'a', layer: 'valves', features: g.valves });
    const loaded = run('network.finish', { key: 'a' });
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

  it('keeps one network: loading another drops the first', () => {
    for (const key of ['x', 'y']) {
      run('network.begin', { key, config: { kind: 'water' } });
      run('network.add', { key, layer: 'pipes', features: g.pipes });
      run('network.finish', { key });
    }
    const req = { kind: 'connected', at: { point: g.at } };
    expect(run('network.trace', { key: 'x', request: req }).ok).toBe(false);
    expect(run('network.trace', { key: 'y', request: req }).ok).toBe(true);
  });

  it('refuses a batch for a network that was not begun', () => {
    expect(run('network.add', { key: 'nope', layer: 'pipes', features: [] }).ok).toBe(false);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { exportEpanet, prepare } from './index';
import type { GeoFeature } from './index';

const LON0 = -80.49;
const LAT0 = 43.45;
const M_LAT = 111320;
const M_LON = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const at = (dx: number, dy: number): [number, number] => [LON0 + dx / M_LON, LAT0 + dy / M_LAT];
const line = (id: string, props: Record<string, unknown>, ...pts: [number, number][]): GeoFeature => ({
  id,
  geometry: { type: 'LineString', coordinates: pts.map(([x, y]) => at(x, y)) },
  properties: props,
});

const section = (inp: string, name: string): string[] => {
  const start = inp.indexOf(`[${name}]`);
  const rest = inp.slice(start + name.length + 2);
  const end = rest.indexOf('\n[');
  return rest
    .slice(0, end === -1 ? undefined : end)
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith(';'));
};

describe('EPANET export', () => {
  // A main with a branch joining its side, and a pipe continuing past its end.
  const features = [
    line('main', { dia: 200, c: 110 }, [0, 0], [200, 0]),
    line('branch', { dia: '100' }, [100, 0], [100, 80]),
    line('next', {}, [200, 0], [300, 0]),
  ];
  const config = { kind: 'water' as const, pipeAttributes: ['dia', 'c'] };

  it('splits a main where a branch joins its side and shares one node there', () => {
    const out = exportEpanet(prepare(config, features), { diameterField: 'dia', roughnessField: 'c' });
    expect(out).toBeDefined();
    const pipes = section(out!.inp, 'PIPES');
    expect(pipes).toHaveLength(4);
    const ends = pipes.map((l) => l.split('\t').slice(1, 3));
    const nodes = new Set(ends.flat());
    expect(nodes.size).toBe(5);
    const lengths = pipes.map((l) => Number(l.split('\t')[3]));
    expect(lengths.reduce((a, b) => a + b, 0)).toBeGreaterThan(379);
    expect(lengths.reduce((a, b) => a + b, 0)).toBeLessThan(381);
    expect(out!.report.junctions).toBe(5);
    expect(section(out!.inp, 'COORDINATES')).toHaveLength(5);
  });

  it('reads diameters and roughness from the named fields and says where it had to guess', () => {
    const out = exportEpanet(prepare(config, features), { diameterField: 'dia', roughnessField: 'c' })!;
    const rows = section(out.inp, 'PIPES').map((l) => l.split('\t'));
    const main = rows.filter((r) => (r[8] ?? '').includes('main'));
    expect(main.every((r) => r[4] === '200.0' && r[5] === '110')).toBe(true);
    const branch = rows.find((r) => (r[8] ?? '').includes('branch'))!;
    expect(branch[4]).toBe('100.0'); // a number written as text still counts
    expect(branch[5]).toBe('130');
    const next = rows.find((r) => (r[8] ?? '').includes('next'))!;
    expect(next[4]).toBe('150.0');
    expect(out.report.pipesWithDefaultDiameter).toBe(1);
    expect(out.report.pipesWithDefaultRoughness).toBe(2);
    expect(out.inp).toContain('There is no reservoir or tank');
  });

  it('converts inches', () => {
    const out = exportEpanet(prepare(config, features), { diameterField: 'dia', diameterUnit: 'in' })!;
    const main = section(out.inp, 'PIPES').map((l) => l.split('\t')).find((r) => (r[8] ?? '').includes('main'))!;
    expect(main[4]).toBe('5080.0');
  });

  it('keeps pipes that only meet at their ends as one node', () => {
    const out = exportEpanet(prepare({ kind: 'water' }, [line('a', {}, [0, 0], [50, 0]), line('b', {}, [50, 0], [100, 0])]))!;
    expect(out.report.junctions).toBe(3);
    expect(out.report.pipes).toBe(2);
  });

  it('is not offered for sewer and storm', () => {
    expect(exportEpanet(prepare({ kind: 'gravity' }, features))).toBeUndefined();
  });

  it('counts closed valves it does not model and writes safe ids', () => {
    const valve: GeoFeature = { id: 'v', geometry: { type: 'Point', coordinates: at(100, 0) }, properties: { shut: 'yes' } };
    const out = exportEpanet(
      prepare({ kind: 'water', valveClosedField: 'shut' }, [line('Main St #1; north', {}, [0, 0], [200, 0])], [valve]),
    )!;
    expect(out.report.closedValvesNotModelled).toBe(1);
    const row = section(out.inp, 'PIPES')[0]!.split('\t');
    expect(row[0]).toMatch(/^[A-Za-z0-9_.-]{1,31}$/);
  });
});

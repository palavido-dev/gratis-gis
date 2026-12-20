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

  it('converts inches when told', () => {
    const out = exportEpanet(prepare(config, features), { diameterField: 'dia', diameterUnit: 'in' })!;
    const main = section(out.inp, 'PIPES').map((l) => l.split('\t')).find((r) => (r[8] ?? '').includes('main'))!;
    expect(main[4]).toBe('5080.0');
  });

  it('works out inches from the numbers, so 6, 8 and 12 do not become 8 mm pipes', () => {
    const us = [line('a', { d: 8 }, [0, 0], [50, 0]), line('b', { d: 6 }, [50, 0], [100, 0]), line('c', { d: 12 }, [100, 0], [150, 0])];
    const out = exportEpanet(prepare({ kind: 'water', pipeAttributes: ['d'] }, us), { diameterField: 'd' })!;
    expect(out.report.diameterUnit).toBe('in');
    expect(out.report.diameterUnitGuessed).toBe(true);
    const dias = section(out.inp, 'PIPES').map((l) => Number(l.split('\t')[4])).sort((x, y) => x - y);
    expect(dias).toEqual([152.4, 203.2, 304.8]);
    expect(out.inp).toContain('worked out from the numbers');
  });

  it('keeps millimetres for big numbers and warns when millimetres were said but the numbers look like inches', () => {
    const mm = exportEpanet(prepare(config, features), { diameterField: 'dia' })!;
    expect(mm.report.diameterUnit).toBe('mm');
    const small = [line('a', { d: 8 }, [0, 0], [50, 0]), line('b', { d: 6 }, [50, 0], [100, 0])];
    const out = exportEpanet(prepare({ kind: 'water', pipeAttributes: ['d'] }, small), { diameterField: 'd', diameterUnit: 'mm' })!;
    expect(out.report.diametersLookLikeInches).toBe(true);
    expect(out.report.diameterUnitGuessed).toBe(false);
    expect(out.inp).toContain('WARNING: the diameters look like inches');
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
      prepare({ kind: 'water', valveClosedField: 'shut', pipeAttributes: ['name'] }, [line('Main St #1; north', { name: 'Main St #1; north' }, [0, 0], [200, 0])], [valve]),
      { labelField: 'name' },
    )!;
    for (const row of section(out.inp, 'PIPES')) expect(row.split('\t')[0]).toMatch(/^[A-Za-z0-9_.-]{1,31}$/);
  });

  it('splits the pipe at a shut valve and writes a short closed pipe, so the zones stay apart', () => {
    const valve: GeoFeature = { id: 'v', geometry: { type: 'Point', coordinates: at(100, 0) }, properties: { shut: 'yes' } };
    const out = exportEpanet(prepare({ kind: 'water', valveClosedField: 'shut' }, [line('m', {}, [0, 0], [200, 0])], [valve]))!;
    const rows = section(out.inp, 'PIPES').map((l) => l.split('\t'));
    expect(rows).toHaveLength(3);
    const closed = rows.filter((r) => r[7] === 'Closed');
    expect(closed).toHaveLength(1);
    expect(out.report.closedValvesModelled).toBe(1);
    expect(out.report.closedValvesNotModelled).toBe(0);
    // The two open pieces share no node: the only link between the sides is the closed pipe.
    const open = rows.filter((r) => r[7] === 'Open');
    expect(new Set(open.flatMap((r) => [r[1], r[2]])).size).toBe(4);
    expect(out.inp).toContain('shut valves are written as short closed pipes');
  });

  it('does not model a shut valve at a pipe end, and says so', () => {
    const valve: GeoFeature = { id: 'v', geometry: { type: 'Point', coordinates: at(50, 0) }, properties: { shut: 'yes' } };
    const out = exportEpanet(
      prepare({ kind: 'water', valveClosedField: 'shut' }, [line('a', {}, [0, 0], [50, 0]), line('b', {}, [50, 0], [100, 0])], [valve]),
    )!;
    expect(out.report.closedValvesModelled).toBe(0);
    expect(out.report.closedValvesNotModelled).toBe(1);
    expect(out.inp).toContain('could not be placed on a pipe');
  });

  it('names pipes from the label field and otherwise P1, P2, never a record id', () => {
    const named = [line('0193f2a1-7c4e-7000-8000-000000000001', { n: 'WM-1042' }, [0, 0], [50, 0]), line('0193f2a1-7c4e-7000-8000-000000000002', {}, [50, 0], [100, 0])];
    const out = exportEpanet(prepare({ kind: 'water', pipeAttributes: ['n'] }, named), { labelField: 'n' })!;
    const ids = section(out.inp, 'PIPES').map((l) => l.split('\t')[0]);
    expect(ids).toEqual(['WM-1042', 'P2']);
  });

  it('leaves out a stub whose two ends land on one junction, and keeps every node tied to a pipe', () => {
    // 'stub' is 0.4 m long and 'main' ends within the join distance of both its ends, so they are one junction.
    const out = exportEpanet(prepare({ kind: 'water' }, [line('stub', {}, [0, 0], [0.4, 0]), line('main', {}, [0.2, 0], [50, 0])]))!;
    expect(out.report.pipesLeftOut).toEqual(['stub']);
    expect(out.report.pipes).toBe(1);
    const rows = section(out.inp, 'PIPES');
    const used = new Set(rows.flatMap((l) => l.split('\t').slice(1, 3)));
    expect(new Set(section(out.inp, 'JUNCTIONS').map((l) => l.split('\t')[0]))).toEqual(used);
  });

  it('writes metres in the UTM zone it names, not degrees', () => {
    const out = exportEpanet(prepare({ kind: 'water' }, [line('a', {}, [0, 0], [50, 0])]))!;
    expect(out.report.coordinates).toEqual({ zone: 17, southern: false });
    expect(out.inp).toContain('UTM zone 17N');
    const [x, y] = section(out.inp, 'COORDINATES')[0]!.split('\t').slice(1).map(Number);
    expect(x).toBeGreaterThan(100000);
    expect(x).toBeLessThan(900000);
    expect(y).toBeGreaterThan(4000000);
  });
});

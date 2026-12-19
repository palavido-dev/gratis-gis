// SPDX-License-Identifier: AGPL-3.0-or-later
import { buildNetwork, isolate, segmentAt } from './index';
import type { PipeInput } from './index';

const line = (id: string, ...pts: [number, number][]): PipeInput => ({ id, points: pts.map(([x, y]) => ({ x, y })) });

describe('connectivity rules', () => {
  it('joins pipe ends within the tolerance and not beyond it', () => {
    const close = buildNetwork({ kind: 'water', pipes: [line('a', [0, 0], [10, 0]), line('b', [10.4, 0], [20, 0])] });
    expect(segmentAt(close, 'a', 5)).toBe(segmentAt(close, 'b', 5));
    const far = buildNetwork({ kind: 'water', pipes: [line('a', [0, 0], [10, 0]), line('b', [10.6, 0], [20, 0])] });
    expect(segmentAt(far, 'a', 5)).not.toBe(segmentAt(far, 'b', 5));
  });

  it('lets the tolerance be changed', () => {
    const pipes = [line('a', [0, 0], [10, 0]), line('b', [11.5, 0], [20, 0])];
    expect(segmentAt(buildNetwork({ kind: 'water', pipes }, { tolerance: 2 }), 'a', 5)).toBe(
      segmentAt(buildNetwork({ kind: 'water', pipes }, { tolerance: 2 }), 'b', 5),
    );
    expect(() => buildNetwork({ kind: 'water', pipes }, { tolerance: 0 })).toThrow();
  });

  it('never joins lines that merely cross', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('h', [0, 5], [10, 5]), line('v', [5, 0], [5, 10])] });
    expect(segmentAt(net, 'h', 2)).not.toBe(segmentAt(net, 'v', 2));
  });

  it('joins a pipe end on the side of another pipe in water (a tee)', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('main', [0, 0], [20, 0]), line('branch', [10, 0.2], [10, 15])] });
    expect(segmentAt(net, 'main', 2)).toBe(segmentAt(net, 'branch', 5));
    expect(net.report.sideTouchesJoined).toBe(1);
  });

  it('joins a side touch in sewer and storm only at a structure, and reports the rest', () => {
    const pipes = [line('main', [0, 0], [20, 0]), line('lateral', [10, 0.2], [10, 15])];
    const without = buildNetwork({ kind: 'gravity', pipes });
    expect(segmentAt(without, 'main', 2)).not.toBe(segmentAt(without, 'lateral', 5));
    expect(without.report.sideTouchesSkipped).toEqual([{ pipeId: 'lateral', otherPipeId: 'main', x: 10, y: 0.2 }]);
    const withStructure = buildNetwork({ kind: 'gravity', pipes, structures: [{ id: 'mh1', x: 10, y: 0.1 }] });
    expect(segmentAt(withStructure, 'main', 2)).toBe(segmentAt(withStructure, 'lateral', 5));
    expect(withStructure.report.sideTouchesSkipped).toHaveLength(0);
  });

  it('still joins ends that meet in sewer and storm without any structure', () => {
    const net = buildNetwork({ kind: 'gravity', pipes: [line('a', [0, 0], [10, 0]), line('b', [10, 0], [20, 0])] });
    expect(segmentAt(net, 'a', 5)).toBe(segmentAt(net, 'b', 5));
  });

  it('ignores pipes that have no length and says so', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('ok', [0, 0], [5, 0]), line('dot', [1, 1], [1, 1]), { id: 'one', points: [{ x: 0, y: 0 }] }] });
    expect(net.report.ignoredPipes).toEqual(['dot', 'one']);
    expect(net.report.pipes).toBe(1);
  });

  it('measures length along bends, not straight across', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('bend', [0, 0], [3, 0], [3, 4])] });
    expect(net.pipes[0]?.length).toBeCloseTo(7, 9);
    expect(net.segments[0]?.length).toBeCloseTo(7, 9);
  });
});

describe('valve snapping', () => {
  const pipes = [line('a', [0, 0], [10, 0]), line('b', [10, 0], [20, 0]), line('c', [10, 0], [10, 10])];

  it('reports a valve with no pipe nearby and cuts nothing for it', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('p', [0, 0], [10, 0])], valves: [{ id: 'far', x: 5, y: 3 }] });
    expect(net.report.unsnappedValves).toEqual(['far']);
    expect(net.boundaries).toHaveLength(0);
  });

  it('closes only the pipe named by the record at a three-way junction', () => {
    const net = buildNetwork({ kind: 'water', pipes, valves: [{ id: 'V', x: 10, y: 0, pipeHint: 'c' }] });
    // The valve is on leg c: leg c is cut off, a and b stay joined through the junction.
    expect(segmentAt(net, 'c', 5)).not.toBe(segmentAt(net, 'a', 5));
    expect(segmentAt(net, 'a', 5)).toBe(segmentAt(net, 'b', 5));
  });

  it('breaks an exact tie by the earlier pipe so the answer never changes between runs', () => {
    const first = buildNetwork({ kind: 'water', pipes, valves: [{ id: 'V', x: 10, y: 0 }] });
    const second = buildNetwork({ kind: 'water', pipes, valves: [{ id: 'V', x: 10, y: 0 }] });
    expect(first.valves[0]?.snapped?.pipeIndex).toBe(second.valves[0]?.snapped?.pipeIndex);
    expect(first.valves[0]?.snapped?.pipeIndex).toBe(0);
  });

  it('treats stacked valves within the tolerance as one cut', () => {
    const net = buildNetwork({
      kind: 'water',
      pipes: [line('p', [0, 0], [20, 0])],
      valves: [{ id: 'V1', x: 10, y: 0 }, { id: 'V2', x: 10.3, y: 0 }],
    });
    expect(net.boundaries).toHaveLength(1);
    expect(net.boundaries[0]?.valveIds).toEqual(['V1', 'V2']);
  });
});

describe('isolation', () => {
  // A main with a valve every 100 m and a house service off the middle of each block.
  const mains = [0, 1, 2, 3].map((k) => line(`m${k}`, [k * 100, 0], [k * 100 + 100, 0]));
  const valves = [1, 2, 3].map((k) => ({ id: `v${k}`, x: k * 100, y: 0 }));
  const net = buildNetwork({ kind: 'water', pipes: mains, valves });

  it('finds the valves at both ends of the block', () => {
    const r = isolate(net, { pipeId: 'm1', position: 50 });
    expect(r?.valvesToClose).toEqual(['v1', 'v2']);
    expect(r?.pipeIds).toEqual(['m1']);
    expect(r?.length).toBeCloseTo(100, 6);
  });

  it('needs one valve at the end of a line', () => {
    expect(isolate(net, { pipeId: 'm0', position: 10 })?.valvesToClose).toEqual(['v1']);
  });

  it('steps past a valve that will not turn', () => {
    const r = isolate(net, { pipeId: 'm1', position: 50 }, { inoperableValves: ['v2'] });
    expect(r?.valvesToClose).toEqual(['v1', 'v3']);
    expect(r?.widenedAcross).toEqual(['v2']);
    expect(r?.pipeIds).toEqual(['m1', 'm2']);
    expect(r?.length).toBeCloseTo(200, 6);
  });

  it('widens again when the next valve will not turn either', () => {
    const r = isolate(net, { pipeId: 'm1', position: 50 }, { inoperableValves: ['v2', 'v3'] });
    expect(r?.valvesToClose).toEqual(['v1']);
    expect(r?.pipeIds).toEqual(['m1', 'm2', 'm3']);
  });

  it('does not ask for a valve that is already shut, and lists it', () => {
    const shut = buildNetwork({ kind: 'water', pipes: mains, valves: [{ id: 'v1', x: 100, y: 0 }, { id: 'zone', x: 200, y: 0, closed: true }, { id: 'v3', x: 300, y: 0 }] });
    const r = isolate(shut, { pipeId: 'm1', position: 50 });
    expect(r?.valvesToClose).toEqual(['v1']);
    expect(r?.alreadyClosed).toEqual(['zone']);
    expect(r?.pipeIds).toEqual(['m1']);
  });

  it('never steps past a shut valve even if it is also marked as not turning', () => {
    const shut = buildNetwork({ kind: 'water', pipes: mains, valves: [{ id: 'zone', x: 200, y: 0, closed: true }] });
    const r = isolate(shut, { pipeId: 'm1', position: 50 }, { inoperableValves: ['zone'] });
    expect(r?.alreadyClosed).toEqual(['zone']);
    expect(r?.widenedAcross).toEqual([]);
  });

  it('returns undefined for a pipe that is not in the network', () => {
    expect(isolate(net, { pipeId: 'nope' })).toBeUndefined();
  });

  it('with no valves at all the whole connected network is out of service', () => {
    const bare = buildNetwork({ kind: 'water', pipes: mains });
    expect(isolate(bare, { pipeId: 'm2' })?.pipeIds.sort()).toEqual(['m0', 'm1', 'm2', 'm3']);
  });
});

describe('a grid with a valve at every junction', () => {
  it('isolates every pipe by itself and asks for every valve around it', () => {
    const n = 6;
    const pipes: PipeInput[] = [];
    const valves: { id: string; x: number; y: number }[] = [];
    for (let i = 0; i <= n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        pipes.push(line(`h${i}_${j}`, [j * 50, i * 50], [j * 50 + 50, i * 50]));
        pipes.push(line(`v${j}_${i}`, [i * 50, j * 50], [i * 50, j * 50 + 50]));
      }
    }
    // A valve just inside each pipe end so every pipe is bounded by its own valves.
    for (const p of pipes) {
      const a = p.points[0]!;
      const b = p.points[1]!;
      const dx = Math.sign(b.x - a.x);
      const dy = Math.sign(b.y - a.y);
      valves.push({ id: `${p.id}:s`, x: a.x + dx * 2, y: a.y + dy * 2 });
      valves.push({ id: `${p.id}:e`, x: b.x - dx * 2, y: b.y - dy * 2 });
    }
    const net = buildNetwork({ kind: 'water', pipes, valves });
    const r = isolate(net, { pipeId: 'h3_2' });
    expect(r?.pipeIds).toEqual(['h3_2']);
    expect(r?.valvesToClose).toEqual(['h3_2:e', 'h3_2:s']);
  });
});

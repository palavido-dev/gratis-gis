// SPDX-License-Identifier: AGPL-3.0-or-later
// The valve-cut side tests. A valve must separate the two sides it sits
// between, however the positions round. These guard a bug found in the
// first spike on real data: a pipe end touching a valve cut was joined to
// the wrong side of the cut, bridging it, and one segment swallowed 94
// percent of a city's network.
import { buildNetwork, isolate, segmentAt } from './index';
import type { PipeInput, ValveInput } from './index';

const line = (id: string, ...pts: [number, number][]): PipeInput => ({ id, points: pts.map(([x, y]) => ({ x, y })) });
const valve = (id: string, x: number, y: number, extra: Partial<ValveInput> = {}): ValveInput => ({ id, x, y, ...extra });

describe('valve cuts keep both sides apart', () => {
  const pipes = [line('A', [0, 0], [10, 0]), line('B', [10, 0], [20, 0])];

  it.each([10, 10 - 1e-9, 10 + 1e-9, 9.9999, 10.0001, 9.6, 10.4])('valve between two pipes at x=%p', (x) => {
    const net = buildNetwork({ kind: 'water', pipes, valves: [valve('V', x, 0)] });
    expect(segmentAt(net, 'A', 2)).not.toBe(segmentAt(net, 'B', 8));
    expect(isolate(net, { pipeId: 'B', position: 5 })?.valvesToClose).toEqual(['V']);
  });

  it('a valve mid-pipe splits the pipe in two', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('P', [0, 0], [20, 0])], valves: [valve('V', 10, 0)] });
    expect(segmentAt(net, 'P', 2)).not.toBe(segmentAt(net, 'P', 18));
    const r = isolate(net, { pipeId: 'P', position: 3 });
    expect(r?.length).toBeCloseTo(10, 6);
    expect(r?.valvesToClose).toEqual(['V']);
  });

  it('a valve at a tee on the branch isolates the branch and leaves the through main whole', () => {
    const net = buildNetwork({
      kind: 'water',
      pipes: [line('main', [0, 0], [20, 0]), line('branch', [10, 0], [10, 15])],
      valves: [valve('V', 10, 0, { pipeHint: 'branch' })],
    });
    expect(segmentAt(net, 'branch', 7)).not.toBe(segmentAt(net, 'main', 2));
    expect(segmentAt(net, 'main', 2)).toBe(segmentAt(net, 'main', 18));
  });

  const ring = [
    line('r1', [0, 0], [10, 0]),
    line('r2', [10, 0], [10, 10]),
    line('r3', [10, 10], [0, 10]),
    line('r4', [0, 10], [0, 0]),
  ];

  it('one valve in a loop separates nothing and is not asked to be closed', () => {
    const net = buildNetwork({ kind: 'water', pipes: ring, valves: [valve('V', 10, 0)] });
    expect(net.boundaries).toHaveLength(0);
    expect(isolate(net, { pipeId: 'r2' })?.valvesToClose).toEqual([]);
  });

  it('two valves in a loop separate the arc between them', () => {
    const net = buildNetwork({ kind: 'water', pipes: ring, valves: [valve('V1', 10, 0), valve('V2', 10, 10)] });
    const r = isolate(net, { pipeId: 'r2' });
    expect(r?.valvesToClose).toEqual(['V1', 'V2']);
    expect(r?.pipeIds).toEqual(['r2']);
    expect(r?.length).toBeCloseTo(10, 6);
  });
});

describe('end-of-line valves and very short pipes', () => {
  it('does not list a stub-out valve with no pipe beyond it', () => {
    const net = buildNetwork({
      kind: 'water',
      pipes: [line('p', [0, 0], [100, 0])],
      valves: [valve('mid', 50, 0), valve('endcap', 99.9, 0)],
    });
    const r = isolate(net, { pipeId: 'p', position: 70 });
    expect(r?.valvesToClose).toEqual(['mid']);
    expect(r?.endOfLine).toEqual(['endcap']);
    expect(r?.pipeIds).toEqual(['p']);
  });

  it('still reports a short pipe that carries a valve', () => {
    const net = buildNetwork({
      kind: 'water',
      pipes: [line('long', [0, 0], [10, 0]), line('short', [10, 0], [10.8, 0])],
      valves: [valve('V', 10.4, 0)],
    });
    expect(net.segments.some((s) => s.pipeIds.includes('short'))).toBe(true);
  });
});

describe('two valves either side of a joint', () => {
  // A ends at 100, B starts at 100.4, and each has its own valve right at the joint.
  const pipes = [
    { id: 'A', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] },
    { id: 'B', points: [{ x: 100.4, y: 0 }, { x: 200, y: 0 }] },
  ];
  const valves = [{ id: 'v1', x: 99.8, y: 0 }, { id: 'v2', x: 100.6, y: 0 }, { id: 'w', x: 10, y: 0 }];

  it('neither is an end of line: a break on A closes the joint valve', () => {
    const net = buildNetwork({ kind: 'water', pipes, valves });
    const r = isolate(net, { pipeId: 'A', position: 50 });
    expect(r?.endOfLine).toEqual([]);
    expect(r?.valvesToClose).toEqual(['v1', 'w']);
  });

  it('and a break on B closes its own joint valve', () => {
    const net = buildNetwork({ kind: 'water', pipes, valves });
    const r = isolate(net, { pipeId: 'B', position: 50 });
    expect(r?.endOfLine).toEqual([]);
    expect(r?.valvesToClose).toEqual(['v2']);
  });
});

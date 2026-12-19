// SPDX-License-Identifier: AGPL-3.0-or-later
import { buildNetwork, connected, downstream, upstream } from './index';
import type { PipeInput } from './index';

const line = (id: string, pts: [number, number][], reversed = false): PipeInput => ({
  id,
  points: pts.map(([x, y]) => ({ x, y })),
  ...(reversed ? { reversed: true } : {}),
});
const ids = (t: { pipes: { pipeId: string }[] } | undefined): string[] => (t?.pipes ?? []).map((p) => p.pipeId);

describe('a simple chain', () => {
  const net = buildNetwork({
    kind: 'gravity',
    pipes: [line('a', [[0, 0], [10, 0]]), line('b', [[10, 0], [20, 0]]), line('c', [[20, 0], [30, 0]])],
  });

  it('goes downstream from the top of a pipe', () => {
    const t = downstream(net, { pipeId: 'a' });
    expect(ids(t)).toEqual(['a', 'b', 'c']);
    expect(t?.length).toBeCloseTo(30, 6);
  });

  it('starts part way along the starting pipe', () => {
    const t = downstream(net, { pipeId: 'b', position: 4 });
    expect(t?.pipes).toEqual([
      { pipeId: 'b', from: 4, to: 10 },
      { pipeId: 'c', from: 0, to: 10 },
    ]);
    expect(t?.length).toBeCloseTo(16, 6);
  });

  it('goes upstream, covering only the stretch above the point', () => {
    const t = upstream(net, { pipeId: 'b', position: 4 });
    expect(t?.pipes).toEqual([
      { pipeId: 'a', from: 0, to: 10 },
      { pipeId: 'b', from: 0, to: 4 },
    ]);
  });

  it('respects a pipe drawn against the flow', () => {
    const flipped = buildNetwork({
      kind: 'gravity',
      pipes: [line('a', [[0, 0], [10, 0]]), line('b', [[20, 0], [10, 0]], true), line('c', [[20, 0], [30, 0]])],
    });
    expect(ids(downstream(flipped, { pipeId: 'a' }))).toEqual(['a', 'b', 'c']);
    // b is drawn from x=20 to x=10 but flows from 10 to 20, so starting 3 m into the flow is drawn position 7.
    const t = downstream(flipped, { pipeId: 'b', position: 7 });
    expect(t?.pipes).toEqual([
      { pipeId: 'b', from: 0, to: 7 },
      { pipeId: 'c', from: 0, to: 10 },
    ]);
  });

  it('returns undefined for an unknown pipe', () => {
    expect(downstream(net, { pipeId: 'nope' })).toBeUndefined();
    expect(upstream(net, { pipeId: 'nope' })).toBeUndefined();
  });
});

describe('a confluence', () => {
  // a and b both flow into c at (10, 0); c carries on to d.
  const net = buildNetwork({
    kind: 'gravity',
    pipes: [
      line('a', [[0, 5], [10, 0]]),
      line('b', [[0, -5], [10, 0]]),
      line('c', [[10, 0], [20, 0]]),
      line('d', [[20, 0], [30, 0]]),
    ],
  });

  it('downstream from one branch goes through the junction but not into the other branch', () => {
    expect(ids(downstream(net, { pipeId: 'a' }))).toEqual(['a', 'c', 'd']);
  });

  it('upstream from below the junction collects every branch', () => {
    expect(ids(upstream(net, { pipeId: 'd' }))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('upstream from one branch does not pick up its sibling', () => {
    expect(ids(upstream(net, { pipeId: 'a' }))).toEqual(['a']);
  });
});

describe('pipes that end on the side of another pipe', () => {
  // main runs west to east. A lateral ends on it at x=10, joined at a manhole.
  const net = buildNetwork({
    kind: 'gravity',
    pipes: [line('main', [[0, 0], [30, 0]]), line('lateral', [[10, 10], [10, 0]])],
    structures: [{ id: 'mh', x: 10, y: 0 }],
  });

  it('a lateral flows into the main from the landing point onward only', () => {
    const t = downstream(net, { pipeId: 'lateral' });
    expect(t?.pipes).toEqual([
      { pipeId: 'lateral', from: 0, to: 10 },
      { pipeId: 'main', from: 10, to: 30 },
    ]);
  });

  it('upstream of the main below the landing includes the lateral, above it does not', () => {
    expect(ids(upstream(net, { pipeId: 'main', position: 20 }))).toEqual(['lateral', 'main']);
    expect(ids(upstream(net, { pipeId: 'main', position: 5 }))).toEqual(['main']);
  });

  it('without a structure the lateral is not joined at all', () => {
    const bare = buildNetwork({
      kind: 'gravity',
      pipes: [line('main', [[0, 0], [30, 0]]), line('lateral', [[10, 10], [10, 0]])],
    });
    expect(ids(downstream(bare, { pipeId: 'lateral' }))).toEqual(['lateral']);
  });
});

describe('connected', () => {
  const pipes = [line('a', [[0, 0], [10, 0]]), line('b', [[10, 0], [20, 0]]), line('island', [[100, 0], [110, 0]])];

  it('finds everything linked, ignoring valves', () => {
    const net = buildNetwork({ kind: 'water', pipes, valves: [{ id: 'v', x: 10, y: 0 }] });
    expect(connected(net, 'a')).toEqual(['a', 'b']);
    expect(connected(net, 'island')).toEqual(['island']);
  });

  it('follows a tee in water', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('main', [[0, 0], [20, 0]]), line('br', [[10, 0.2], [10, 9]])] });
    expect(connected(net, 'br')).toEqual(['br', 'main']);
  });

  it('is undefined for an unknown pipe', () => {
    expect(connected(buildNetwork({ kind: 'water', pipes }), 'x')).toBeUndefined();
  });
});

describe('water networks', () => {
  const net = buildNetwork({ kind: 'water', pipes: [line('b', [[10, 0], [20, 0]]), line('a', [[0, 0], [10, 0]])] });

  it('refuse up and downstream, because drawn direction says nothing about water flow', () => {
    expect(downstream(net, { pipeId: 'a' })).toBeUndefined();
    expect(upstream(net, { pipeId: 'a' })).toBeUndefined();
  });

  it('still answers "everything connected", sorted by id', () => {
    expect(connected(net, 'b')).toEqual(['a', 'b']);
  });
});

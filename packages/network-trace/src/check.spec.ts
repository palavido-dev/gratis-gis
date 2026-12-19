// SPDX-License-Identifier: AGPL-3.0-or-later
import { buildNetwork, checkNetwork, connected, isolate } from './index';
import type { BuildInput, Finding, PipeInput } from './index';

const line = (id: string, ...pts: [number, number][]): PipeInput => ({ id, points: pts.map(([x, y]) => ({ x, y })) });
const run = (input: BuildInput, options = {}) => checkNetwork(buildNetwork(input), input, options);
const kinds = (f: Finding[]): string[] => f.map((x) => x.kind);

describe('near misses and loose ends', () => {
  it('reports a gap with how far, which pipe, and how much pipe the fix joins up', () => {
    const input: BuildInput = {
      kind: 'water',
      pipes: [line('a', [0, 0], [50, 0]), line('b', [51.3, 0], [60, 0]), line('c', [60, 0], [120, 0])],
    };
    const { findings, summary } = run(input);
    const gap = findings.find((f) => f.kind === 'nearMiss');
    // The smaller piece is 'a' alone (50 m); the other side is b + c (68.7 m). Either end of the gap offers the same fix.
    expect(gap).toMatchObject({ kind: 'nearMiss', impact: 50 });
    expect((gap as { distance: number }).distance).toBeCloseTo(1.3, 6);
    expect(summary.counts.nearMiss).toBe(2); // each side of the gap sees the other
    expect(summary.connectedPercent).toBeCloseTo((100 * 68.7) / 118.7, 3);
  });

  it('does not warn about an end that has a structure or a valve on it', () => {
    const input: BuildInput = {
      kind: 'gravity',
      pipes: [line('a', [0, 0], [50, 0]), line('lead', [200, 0], [250, 0])],
      structures: [{ id: 'inlet', x: 250, y: 0 }, { id: 'mh', x: 0, y: 0 }, { id: 'out', x: 50, y: 0 }, { id: 's', x: 200, y: 0 }],
    };
    expect(run(input).findings).toEqual([]);
  });

  it('calls a free end with nothing near it a loose end', () => {
    const { findings } = run({ kind: 'water', pipes: [line('a', [0, 0], [50, 0]), line('b', [50, 0], [100, 0])] });
    expect(kinds(findings)).toEqual(['looseEnd', 'looseEnd']);
  });

  it('leaves out a finding the user dismissed', () => {
    const input: BuildInput = { kind: 'water', pipes: [line('a', [0, 0], [50, 0])] };
    const first = run(input).findings;
    const second = run(input, { dismissed: [(first[0] as Finding).key] }).findings;
    expect(second).toHaveLength(first.length - 1);
  });
});

describe('islands', () => {
  const near: BuildInput = {
    kind: 'gravity',
    pipes: [line('a', [0, 0], [100, 0]), line('b', [100, 0], [200, 0]), line('small', [215, 0], [230, 0])],
    structures: [{ id: 'm1', x: 0, y: 0 }, { id: 'm2', x: 200, y: 0 }, { id: 'm3', x: 230, y: 0 }],
  };

  it('in sewer and storm reports only a separate piece that is close to another', () => {
    expect(run(near).findings.filter((f) => f.kind === 'island')).toMatchObject([{ pipeIds: ['small'], nearestDistance: 15, impact: 15 }]);
    const far: BuildInput = { ...near, pipes: [...near.pipes.slice(0, 2), line('small', [500, 0], [515, 0])] };
    expect(run(far).findings.filter((f) => f.kind === 'island')).toEqual([]);
  });

  it('in water reports every separate piece, even far from others', () => {
    const input: BuildInput = { kind: 'water', pipes: [line('a', [0, 0], [100, 0]), line('far', [900, 0], [950, 0])] };
    expect(run(input).findings.filter((f) => f.kind === 'island')).toMatchObject([{ pipeIds: ['far'], nearestDistance: null }]);
  });
});

describe('valves, side touches and unusable pipes', () => {
  it('reports a valve that is not on any pipe, with the pipe it is nearest', () => {
    const input: BuildInput = { kind: 'water', pipes: [line('a', [0, 0], [100, 0])], valves: [{ id: 'v', x: 40, y: 6 }] };
    expect(run(input).findings.find((f) => f.kind === 'floatingValve')).toMatchObject({ valveId: 'v', nearestPipeId: 'a', distance: 6 });
  });

  it('lists a valve where the pipe it closes is a guess', () => {
    const input: BuildInput = {
      kind: 'water',
      pipes: [line('main', [0, 0], [20, 0]), line('branch', [10, 0], [10, 15])],
      valves: [{ id: 'T', x: 10, y: 0 }],
    };
    expect(run(input).findings.find((f) => f.kind === 'ambiguousValve')).toMatchObject({ valveId: 'T' });
  });

  it('reports a sewer pipe that touches another without a structure', () => {
    const input: BuildInput = { kind: 'gravity', pipes: [line('main', [0, 0], [100, 0]), line('lateral', [50, 20], [50, 0.2])] };
    expect(kinds(run(input).findings)).toContain('touchingNotJoined');
  });

  it('reports a pipe with no length', () => {
    const input: BuildInput = { kind: 'water', pipes: [line('a', [0, 0], [10, 0]), line('dot', [5, 5], [5, 5])] };
    expect(run(input).findings.find((f) => f.kind === 'ignoredPipe')).toMatchObject({ pipeId: 'dot' });
  });

  it('puts the fix that joins the most pipe first', () => {
    const input: BuildInput = {
      kind: 'water',
      pipes: [
        line('big1', [0, 0], [500, 0]), line('big2', [500, 0], [1000, 0]),
        line('gapSmall', [1003, 0], [1010, 0]),               // a 7 m scrap, 3 m off the main
        line('midA', [0, 300], [200, 300]), line('midB', [204, 300], [400, 300]), // two 200 m halves, 4 m apart
      ],
    };
    const gaps = run(input).findings.filter((f) => f.kind === 'nearMiss');
    expect(gaps[0]).toMatchObject({ impact: 196 }); // the 196 m half joins the 200 m half, beating the 7 m scrap
  });
});

describe('links (connect them, without editing the data)', () => {
  const pipes = [line('a', [0, 0], [50, 0]), line('b', [51.3, 0], [100, 0])];

  it('a link joins the two pipes and the gap finding disappears', () => {
    const input: BuildInput = { kind: 'water', pipes, links: [{ from: { pipeId: 'b', end: 0 }, to: { pipeId: 'a', end: 1 } }] };
    const net = buildNetwork(input);
    expect(connected(net, 'a')).toEqual(['a', 'b']);
    expect(net.report.linksApplied).toBe(1);
    const result = checkNetwork(net, input);
    expect(result.findings.filter((f) => f.kind === 'nearMiss')).toHaveLength(0);
    expect(result.summary.linksApplied).toBe(1);
    expect(result.summary.connectedPercent).toBe(100);
  });

  it('a link to a spot along another pipe joins like a tee', () => {
    const input: BuildInput = {
      kind: 'gravity',
      pipes: [line('main', [0, 0], [100, 0]), line('lateral', [50, 20], [50, 3])],
      links: [{ from: { pipeId: 'lateral', end: 1 }, to: { pipeId: 'main', position: 50 } }],
    };
    expect(connected(buildNetwork(input), 'lateral')).toEqual(['lateral', 'main']);
  });

  it('ignores a link that names a pipe that is not there', () => {
    const net = buildNetwork({ kind: 'water', pipes, links: [{ from: { pipeId: 'b', end: 0 }, to: { pipeId: 'gone', end: 1 } }] });
    expect(net.report.linksApplied).toBe(0);
    expect(net.report.linksIgnored).toBe(1);
  });
});

describe('a valve on a pipe end does not hide a gap beyond it', () => {
  const pipes = [line('A', [0, 0], [100, 0]), line('B', [101.3, 0], [200, 0])];

  it('still reports the near miss and warns the shut-off about the stub-out', () => {
    const input: BuildInput = { kind: 'water', pipes, valves: [{ id: 'mid', x: 50, y: 0 }, { id: 'end', x: 100, y: 0 }] };
    const net = buildNetwork(input);
    const gaps = checkNetwork(net, input).findings.filter((f) => f.kind === 'nearMiss');
    expect(gaps.map((g) => (g as { pipeId: string }).pipeId).sort()).toContain('A');
    const r = isolate(net, { pipeId: 'A', position: 75 });
    expect(r?.endOfLine).toContain('end');
    expect(r?.warnings).toContainEqual({ kind: 'endOfLineGap', valveId: 'end', otherPipeId: 'B', distance: expect.closeTo(1.3, 6) });
  });

  it('also when valves sit on both ends of the gap', () => {
    const input: BuildInput = { kind: 'water', pipes, valves: [{ id: 'e1', x: 100, y: 0 }, { id: 'e2', x: 101.3, y: 0 }] };
    const gaps = checkNetwork(buildNetwork(input), input).findings.filter((f) => f.kind === 'nearMiss');
    expect(gaps).toHaveLength(2);
  });

  it('a valve on a real dead end with nothing near is still a plain end', () => {
    const input: BuildInput = { kind: 'water', pipes: [line('A', [0, 0], [100, 0])], valves: [{ id: 'end', x: 100, y: 0 }, { id: 'start', x: 0, y: 0 }] };
    expect(checkNetwork(buildNetwork(input), input).findings).toEqual([]);
    expect(isolate(buildNetwork(input), { pipeId: 'A', position: 10 })?.warnings).toEqual([]);
  });
});

describe('gravity headline', () => {
  it('gives no connected percentage for sewer and storm', () => {
    const input: BuildInput = { kind: 'gravity', pipes: [line('a', [0, 0], [10, 0])] };
    expect(run(input).summary.connectedPercent).toBeNull();
  });
});

describe('stored links follow the map, not the index', () => {
  const pipes = [line('a', [0, 0], [50, 0]), line('b', [51.3, 0], [100, 0])];

  it('re-finds the end by its anchor when the line was drawn the other way', () => {
    const flipped = [line('a', [0, 0], [50, 0]), line('b', [100, 0], [51.3, 0])];
    const input: BuildInput = {
      kind: 'water',
      pipes: flipped,
      links: [{ from: { pipeId: 'b', end: 0, at: { x: 51.3, y: 0 } }, to: { pipeId: 'a', end: 1, at: { x: 50, y: 0 } } }],
    };
    const net = buildNetwork(input);
    expect(net.report.linksApplied).toBe(1);
    expect(connected(net, 'a')).toEqual(['a', 'b']);
  });

  it('reports a link whose anchor moved, and does not apply it', () => {
    const input: BuildInput = {
      kind: 'water',
      pipes,
      links: [{ from: { pipeId: 'b', end: 0, at: { x: 70, y: 5 } }, to: { pipeId: 'a', end: 1 } }],
    };
    const net = buildNetwork(input);
    expect(net.report.linksApplied).toBe(0);
    const f = checkNetwork(net, input).findings.find((x) => x.kind === 'staleLink');
    expect(f).toMatchObject({ kind: 'staleLink', linkIndex: 0, reason: 'moved' });
  });

  it('reports a link whose pipe is gone', () => {
    const input: BuildInput = { kind: 'water', pipes, links: [{ from: { pipeId: 'b', end: 0 }, to: { pipeId: 'gone', end: 1 } }] };
    const f = checkNetwork(buildNetwork(input), input).findings.find((x) => x.kind === 'staleLink');
    expect(f).toMatchObject({ reason: 'pipeGone' });
  });

  it('a link landing beside a valve cut takes the lower piece and flags that valve', () => {
    const input: BuildInput = {
      kind: 'water',
      pipes: [line('main', [0, 0], [100, 0]), line('lat', [50, 20], [50, 3])],
      valves: [{ id: 'V', x: 50.2, y: 0 }],
      links: [{ from: { pipeId: 'lat', end: 1 }, to: { pipeId: 'main', position: 50, at: { x: 50, y: 0 } } }],
    };
    const net = buildNetwork(input);
    expect(net.report.linksApplied).toBe(1);
    expect(net.report.ambiguousValves).toContain('V');
  });
});

describe('ordering', () => {
  it('lists an ambiguous valve by the pipe it governs, not at the bottom', () => {
    const input: BuildInput = {
      kind: 'water',
      pipes: [line('main', [0, 0], [20, 0]), line('br', [10, -0.3], [10, 15]), line('x', [0, 200], [5, 200])],
      valves: [{ id: 'T', x: 10, y: 0 }],
    };
    const f = run(input).findings;
    const amb = f.findIndex((x) => x.kind === 'ambiguousValve');
    expect(amb).toBeGreaterThanOrEqual(0);
    expect(f[amb]?.impact).toBeGreaterThan(0);
  });
});

describe('valve ends joined by "connect them"', () => {
  it('closes both joint valves, neither is an end of line', () => {
    const input: BuildInput = {
      kind: 'water',
      pipes: [line('A', [0, 0], [100, 0]), line('B', [101.3, 0], [200, 0])],
      valves: [{ id: 'v1', x: 99.8, y: 0 }, { id: 'v2', x: 101.5, y: 0 }],
      links: [{ from: { pipeId: 'B', end: 0, at: { x: 101.3, y: 0 } }, to: { pipeId: 'A', end: 1, at: { x: 100, y: 0 } } }],
    };
    const net = buildNetwork(input);
    expect(net.report.linksApplied).toBe(1);
    const a = isolate(net, { pipeId: 'A', position: 50 });
    expect(a?.endOfLine).toEqual([]);
    expect(a?.valvesToClose).toEqual(['v1']);
    const b = isolate(net, { pipeId: 'B', position: 50 });
    expect(b?.endOfLine).toEqual([]);
    expect(b?.valvesToClose).toEqual(['v2']);
  });
});

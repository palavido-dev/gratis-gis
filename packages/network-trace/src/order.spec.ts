// SPDX-License-Identifier: AGPL-3.0-or-later
// Answers must not depend on the order features arrive in, or on rounding.
// Feature order comes from the database and can change after an unrelated
// edit, so a result that depended on it would give a crew a different valve
// list for the same pipe on different days. These tests guard that class.
import { buildNetwork, isolate } from './index';
import type { PipeInput, ValveInput } from './index';

const line = (id: string, ...pts: [number, number][]): PipeInput => ({ id, points: pts.map(([x, y]) => ({ x, y })) });

/** Small deterministic shuffle so a failure can be reproduced. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = items.slice();
  let s = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (s * 1664525 + 1013904223) % 4294967296;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** What a crew would be told, for a break at each place, as plain data. */
function answers(pipes: PipeInput[], valves: ValveInput[], breaks: { pipeId: string; position: number }[]) {
  const net = buildNetwork({ kind: 'water', pipes, valves });
  return breaks.map((b) => {
    const r = isolate(net, b);
    return { b, close: r?.valvesToClose, pipes: r?.pipeIds, length: r ? Math.round(r.length * 1e6) / 1e6 : null, warn: r?.warnings.map((w) => w.valveId) };
  });
}

describe('a valve on an unsplit tee', () => {
  // main runs 0 to 20 through the tee at x=10 and is not split there. The branch starts at the tee.
  // T is the valve on the tee. W, E and N are valves out along each leg.
  const make = (bx: number) => ({
    pipes: [line('main', [0, 0], [20, 0]), line('branch', [bx, 0], [bx, 15])],
    valves: [
      { id: 'T', x: 10, y: 0 }, { id: 'W', x: 2, y: 0 }, { id: 'E', x: 18, y: 0 }, { id: 'N', x: bx, y: 14 },
    ] as ValveInput[],
  });
  const breaks = [
    { pipeId: 'main', position: 5 },
    { pipeId: 'main', position: 15 },
    { pipeId: 'branch', position: 7 },
  ];

  it('gives the same answer for every input order and for rounding either side of the tee', () => {
    const reference = JSON.stringify(answers(make(10).pipes, make(10).valves, breaks));
    for (const bx of [10, 10 - 1e-9, 10 + 1e-9, 10 + 0.0004, 10 - 0.0004]) {
      const { pipes, valves } = make(bx);
      for (let seed = 1; seed <= 12; seed += 1) {
        expect(JSON.stringify(answers(shuffled(pipes, seed), shuffled(valves, seed + 100), breaks))).toBe(reference);
      }
    }
  });

  it('treats the valve as being on the pipe that ends there, so the through main stays whole', () => {
    const { pipes, valves } = make(10);
    const net = buildNetwork({ kind: 'water', pipes, valves });
    // T shuts the branch off from the main, so a break on the main needs it as well as the two main valves.
    expect(isolate(net, { pipeId: 'main', position: 5 })?.valvesToClose).toEqual(['E', 'T', 'W']);
    expect(isolate(net, { pipeId: 'branch', position: 7 })?.valvesToClose).toEqual(['N', 'T']);
  });

  it('flags it as a guess so the screen can say "check which pipe this closes"', () => {
    const { pipes, valves } = make(10);
    const net = buildNetwork({ kind: 'water', pipes, valves });
    expect(net.report.ambiguousValves).toEqual(['T']);
    expect(isolate(net, { pipeId: 'branch', position: 7 })?.warnings).toEqual([{ kind: 'ambiguousValve', valveId: 'T' }]);
    expect(isolate(net, { pipeId: 'main', position: 5 })?.warnings).toEqual([{ kind: 'ambiguousValve', valveId: 'T' }]);
    // A break nowhere near the tee never mentions it.
    const far = buildNetwork({ kind: 'water', pipes: [line('p', [0, 100], [50, 100]), ...pipes], valves: [...valves, { id: 'Z', x: 25, y: 100 }] });
    expect(isolate(far, { pipeId: 'p', position: 40 })?.warnings).toEqual([]);
  });

  it('is not flagged when the record names the pipe', () => {
    const { pipes, valves } = make(10);
    const named = valves.map((v) => (v.id === 'T' ? { ...v, pipeHint: 'branch' } : v));
    expect(buildNetwork({ kind: 'water', pipes, valves: named }).report.ambiguousValves).toEqual([]);
  });

  it('is not flagged for two pipes that simply meet end to end', () => {
    const net = buildNetwork({ kind: 'water', pipes: [line('a', [0, 0], [10, 0]), line('b', [10, 0], [20, 0])], valves: [{ id: 'V', x: 10, y: 0 }] });
    expect(net.report.ambiguousValves).toEqual([]);
  });
});

describe('a grid of valves in any order', () => {
  it('gives every pipe the same isolation however the input is shuffled', () => {
    const n = 5;
    const pipes: PipeInput[] = [];
    for (let i = 0; i <= n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        pipes.push(line(`h${i}_${j}`, [j * 50, i * 50], [j * 50 + 50, i * 50]));
        pipes.push(line(`v${j}_${i}`, [i * 50, j * 50], [i * 50, j * 50 + 50]));
      }
    }
    // Valves exactly at every other junction, so some junctions are tees of three and four pipes.
    const valves: ValveInput[] = [];
    for (let i = 0; i <= n; i += 1) for (let j = 0; j <= n; j += 1) if ((i + j) % 2 === 0) valves.push({ id: `V${i}_${j}`, x: j * 50, y: i * 50 });
    const breaks = pipes.map((p) => ({ pipeId: p.id, position: 20 }));
    const reference = JSON.stringify(answers(pipes, valves, breaks));
    for (let seed = 1; seed <= 6; seed += 1) {
      expect(JSON.stringify(answers(shuffled(pipes, seed), shuffled(valves, seed + 50), breaks))).toBe(reference);
    }
  });
});

describe('a valve and a branch end on opposite sides of the main', () => {
  // T sits 0.3 m south of the main's line target, the branch starts 0.45 m north. A nano offset must not flip the answer.
  const make = (bx: number) => ({
    pipes: [line('main', [0, 0], [20, 0]), line('branch', [bx, 0.45], [bx, 15])],
    valves: [
      { id: 'T', x: 10, y: -0.3 }, { id: 'W', x: 2, y: 0 }, { id: 'E', x: 18, y: 0 }, { id: 'N', x: bx, y: 14 },
    ] as ValveInput[],
  });
  const breaks = [
    { pipeId: 'main', position: 5 },
    { pipeId: 'main', position: 15 },
    { pipeId: 'branch', position: 7 },
  ];

  it('gives identical answers for every shuffle and for rounding either side', () => {
    const reference = JSON.stringify(answers(make(10).pipes, make(10).valves, breaks));
    for (const bx of [10, 10 - 1e-9, 10 + 1e-9]) {
      const { pipes, valves } = make(bx);
      for (let seed = 1; seed <= 12; seed += 1) {
        expect(JSON.stringify(answers(shuffled(pipes, seed), shuffled(valves, seed + 100), breaks))).toBe(reference);
      }
    }
  });

  it('flags the valve as ambiguous and warns', () => {
    const { pipes, valves } = make(10);
    const net = buildNetwork({ kind: 'water', pipes, valves });
    expect(net.report.ambiguousValves).toContain('T');
    expect(isolate(net, { pipeId: 'branch', position: 7 })?.warnings.map((w) => w.valveId)).toContain('T');
  });
});

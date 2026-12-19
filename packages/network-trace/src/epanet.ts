// SPDX-License-Identifier: AGPL-3.0-or-later
// Write a water network as an EPANET 2 input file (.inp), so an engineer can open it in their own
// tools. This is geometry and what the data says: pipes between junctions, split where a branch
// joins the side of a main. It is not a model. Elevations, demands and sources are not in the
// data we hold, so they are written as zero or left out, and the report and the file header say so.
import { polylineLength, slicePolyline } from './geometry.js';
import type { Prepared } from './prepare.js';
import type { Pt } from './types.js';

export interface EpanetOptions {
  /** Pipe field holding the inside diameter. */
  diameterField?: string | undefined;
  /** What the diameter field is written in. Default mm. */
  diameterUnit?: 'mm' | 'in';
  /** Pipe field holding the Hazen-Williams C factor. */
  roughnessField?: string | undefined;
  /** Used where a pipe has no usable diameter. Default 150 mm. */
  defaultDiameterMm?: number;
  /** Used where a pipe has no usable roughness. Default 130. */
  defaultRoughness?: number;
  title?: string;
}

export interface EpanetReport {
  junctions: number;
  pipes: number;
  /** Pipes written with the default diameter or roughness because the data had none. */
  pipesWithDefaultDiameter: number;
  pipesWithDefaultRoughness: number;
  /** Pipes left out: a loop that starts and ends at one junction, or no length. */
  pipesLeftOut: string[];
  /** Valves marked shut in normal operation. They are not modelled. */
  closedValvesNotModelled: number;
  /** Water cannot be run without a reservoir or tank, and the data holds none. */
  needsSource: true;
}

export interface EpanetResult {
  inp: string;
  report: EpanetReport;
}

class Sets {
  private readonly parent: number[] = [];
  add(): number {
    this.parent.push(this.parent.length);
    return this.parent.length - 1;
  }
  find(a: number): number {
    let r = a;
    while (this.parent[r] !== r) r = this.parent[r] as number;
    let c = a;
    while (this.parent[c] !== r) {
      const n = this.parent[c] as number;
      this.parent[c] = r;
      c = n;
    }
    return r;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

function positive(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** EPANET ids: no spaces or semicolons, at most 31 characters, and unique. */
function idMaker(): (source: string) => string {
  const used = new Set<string>();
  return (source) => {
    const base = source.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 26) || 'x';
    let id = base;
    let n = 1;
    while (used.has(id)) {
      n += 1;
      id = `${base.slice(0, 26 - String(n).length)}-${n}`;
    }
    used.add(id);
    return id;
  };
}

/** Returns undefined for sewer and storm: EPANET models pressure pipes only. */
export function exportEpanet(p: Prepared, options: EpanetOptions = {}): EpanetResult | undefined {
  if (p.net.kind !== 'water') return undefined;
  const net = p.net;
  const tol = net.tolerance;
  const defaultDiameter = options.defaultDiameterMm ?? 150;
  const defaultRoughness = options.defaultRoughness ?? 130;

  // Nodes: one per junction (pipe ends within the tolerance), plus one per place a branch lands on a main's side.
  const sets = new Sets();
  const junctionCount = net.junctionEnds.length;
  for (let j = 0; j < junctionCount; j += 1) sets.add();
  const nodeAt: { at: Pt; tee: boolean }[] = [];
  const pointOfEnd = (pipeIdx: number, end: 0 | 1): Pt => {
    const pts = p.pipePoints((net.pipes[pipeIdx] as { id: string }).id) as readonly Pt[];
    return end === 0 ? (pts[0] as Pt) : (pts[pts.length - 1] as Pt);
  };
  for (let j = 0; j < junctionCount; j += 1) {
    const first = (net.junctionEnds[j] as number[])[0] as number;
    nodeAt.push({ at: pointOfEnd(first >> 1, (first & 1) as 0 | 1), tee: false });
  }
  const teesOn = new Map<number, { position: number; node: number }[]>();
  for (const l of net.landings) {
    const main = net.pipes[l.onPipeIndex];
    if (!main) continue;
    const landingJunction = net.junctionOfEnd[2 * l.pipeIndex + l.end] as number;
    if (l.position <= tol) {
      sets.union(landingJunction, net.junctionOfEnd[2 * l.onPipeIndex] as number);
      continue;
    }
    if (l.position >= main.length - tol) {
      sets.union(landingJunction, net.junctionOfEnd[2 * l.onPipeIndex + 1] as number);
      continue;
    }
    const list = teesOn.get(l.onPipeIndex) ?? [];
    let tee = list.find((t) => Math.abs(t.position - l.position) <= tol);
    if (!tee) {
      const node = sets.add();
      const pts = p.pipePoints(main.id) as readonly Pt[];
      const cut = slicePolyline(pts, 0, l.position);
      nodeAt.push({ at: cut[cut.length - 1] ?? (pts[0] as Pt), tee: true });
      tee = { position: l.position, node };
      list.push(tee);
      teesOn.set(l.onPipeIndex, list);
    }
    sets.union(landingJunction, tee.node);
  }

  // Name the nodes that are used, in a stable order.
  const nodeName = new Map<number, string>();
  const nodeFor = (n: number): string => {
    const root = sets.find(n);
    let name = nodeName.get(root);
    if (!name) {
      name = `J${nodeName.size + 1}`;
      nodeName.set(root, name);
    }
    return name;
  };
  const coordOf = new Map<string, Pt>();
  const remember = (n: number): string => {
    const name = nodeFor(n);
    const at = nodeAt[n] as { at: Pt; tee: boolean };
    if (!coordOf.has(name) || at.tee) coordOf.set(name, at.at);
    return name;
  };

  const makeId = idMaker();
  const pipeLines: string[] = [];
  const left: string[] = [];
  let withDefaultDiameter = 0;
  let withDefaultRoughness = 0;
  net.pipes.forEach((pipe, idx) => {
    const pts = p.pipePoints(pipe.id);
    if (!pts || pipe.length <= 0) {
      left.push(pipe.id);
      return;
    }
    const attrs = p.pipeAttrs(pipe.id) ?? {};
    const rawDiameter = options.diameterField ? positive(attrs[options.diameterField]) : null;
    const diameter = rawDiameter === null ? null : options.diameterUnit === 'in' ? rawDiameter * 25.4 : rawDiameter;
    const rough = options.roughnessField ? positive(attrs[options.roughnessField]) : null;
    const startNode = net.junctionOfEnd[2 * idx] as number;
    const endNode = net.junctionOfEnd[2 * idx + 1] as number;
    const tees = (teesOn.get(idx) ?? []).slice().sort((a, b) => a.position - b.position);
    const stops: { position: number; node: number }[] = [{ position: 0, node: startNode }, ...tees, { position: pipe.length, node: endNode }];
    let written = 0;
    for (let k = 0; k + 1 < stops.length; k += 1) {
      const a = stops[k] as { position: number; node: number };
      const b = stops[k + 1] as { position: number; node: number };
      const length = polylineLength(slicePolyline(pts, a.position, b.position));
      const n1 = remember(a.node);
      const n2 = remember(b.node);
      if (length <= 0 || n1 === n2) {
        left.push(stops.length > 2 ? `${pipe.id} (part ${k + 1})` : pipe.id);
        continue;
      }
      const id = makeId(stops.length > 2 ? `${pipe.id}-${k + 1}` : pipe.id);
      pipeLines.push(
        [id, n1, n2, length.toFixed(2), (diameter ?? defaultDiameter).toFixed(1), (rough ?? defaultRoughness).toString(), '0', 'Open'].join('\t') +
          `\t; ${pipe.id.replace(/[\r\n]/g, ' ')}`,
      );
      written += 1;
    }
    if (written > 0) {
      if (diameter === null) withDefaultDiameter += 1;
      if (rough === null) withDefaultRoughness += 1;
    }
  });

  const names = [...nodeName.values()];
  const closed = net.valves.filter((v) => v.closed).length;
  const lines: string[] = [];
  lines.push('[TITLE]', options.title ?? 'Exported from GratisGIS', ';');
  lines.push(
    '; Made from the map: pipes and where they join. It is not a working model yet.',
    `; Pipes with no diameter in the data use ${defaultDiameter} mm: ${withDefaultDiameter}.`,
    `; Pipes with no roughness in the data use ${defaultRoughness}: ${withDefaultRoughness}.`,
    '; All elevations and demands are 0, because the data has none.',
    '; There is no reservoir or tank. Add a source before you run it.',
    closed > 0 ? `; ${closed} valves are marked shut in normal operation and are not modelled.` : '; No valves are marked shut.',
    '',
  );
  lines.push('[JUNCTIONS]', ';ID\tElev\tDemand');
  for (const n of names) lines.push(`${n}\t0\t0`);
  lines.push('', '[RESERVOIRS]', ';ID\tHead', '', '[TANKS]', ';ID\tElevation\tInitLevel\tMinLevel\tMaxLevel\tDiameter\tMinVol', '');
  lines.push('[PIPES]', ';ID\tNode1\tNode2\tLength\tDiameter\tRoughness\tMinorLoss\tStatus', ...pipeLines, '');
  lines.push('[OPTIONS]', 'Units\tLPS', 'Headloss\tH-W', '', '[TIMES]', 'Duration\t0', '');
  lines.push('[COORDINATES]', ';Node\tX-Coord\tY-Coord');
  for (const n of names) {
    const at = coordOf.get(n);
    if (!at) continue;
    const ll = p.toLonLat(at);
    lines.push(`${n}\t${ll.lon.toFixed(7)}\t${ll.lat.toFixed(7)}`);
  }
  lines.push('', '[END]', '');
  return {
    inp: lines.join('\n'),
    report: {
      junctions: names.length,
      pipes: pipeLines.length,
      pipesWithDefaultDiameter: withDefaultDiameter,
      pipesWithDefaultRoughness: withDefaultRoughness,
      pipesLeftOut: left,
      closedValvesNotModelled: closed,
      needsSource: true,
    },
  };
}

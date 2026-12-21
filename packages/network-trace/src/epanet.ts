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
  /** What the diameter field is written in. When left out it is worked out from the numbers: pipe diameters in inches are 4 to 48, in millimetres 100 and up. */
  diameterUnit?: 'mm' | 'in' | undefined;
  /** Pipe field that names a pipe, used for the pipe ids in the file. */
  labelField?: string | undefined;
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
  /** Valves marked shut in normal operation that were written as a short closed pipe, splitting the pipe where they sit. */
  closedValvesModelled: number;
  /** Shut valves that could not be placed on a pipe's side (at a pipe end, a junction, or off the pipe). Not modelled. */
  closedValvesNotModelled: number;
  /** The unit the diameters were read as, and whether that was worked out from the numbers. */
  diameterUnit: 'mm' | 'in';
  diameterUnitGuessed: boolean;
  /** The written diameters look like inches (median under 50 mm) even though they were read as millimetres. */
  diametersLookLikeInches: boolean;
  /** The coordinate system of the file: UTM, WGS 84, metres. */
  coordinates: { zone: number; southern: boolean };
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

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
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

  // Closed valves on the side of a pipe: the pipe is cut there and a short closed pipe is written, so the
  // zones either side stay apart. Valves at a pipe end or beside a branch cannot be placed that way.
  const cutsOn = new Map<number, { position: number; before: number; after: number }[]>();
  let closedModelled = 0;
  let closedNotModelled = 0;
  for (const v of net.valves) {
    if (!v.closed) continue;
    const snap = v.snapped;
    const pipe = snap ? net.pipes[snap.pipeIndex] : undefined;
    const nearTee = snap ? (teesOn.get(snap.pipeIndex) ?? []).some((t) => Math.abs(t.position - snap.position) <= tol) : false;
    if (!snap || !pipe || v.ambiguous || nearTee || snap.position <= tol || snap.position >= pipe.length - tol) {
      closedNotModelled += 1;
      continue;
    }
    const list = cutsOn.get(snap.pipeIndex) ?? [];
    if (list.some((c) => Math.abs(c.position - snap.position) <= tol)) {
      closedModelled += 1; // stacked valves at one spot are one closed link
      continue;
    }
    const pts = p.pipePoints(pipe.id) as readonly Pt[];
    const cut = slicePolyline(pts, 0, snap.position);
    const at = cut[cut.length - 1] ?? (pts[0] as Pt);
    const before = sets.add();
    nodeAt.push({ at, tee: true });
    const after = sets.add();
    nodeAt.push({ at, tee: true });
    list.push({ position: snap.position, before, after });
    cutsOn.set(snap.pipeIndex, list);
    closedModelled += 1;
  }

  // Diameters: read the unit from the numbers unless it was said.
  const diameters: number[] = [];
  if (options.diameterField) {
    for (const pipe of net.pipes) {
      const d = positive((p.pipeAttrs(pipe.id) ?? {})[options.diameterField]);
      if (d !== null) diameters.push(d);
    }
  }
  const med = median(diameters);
  const guessed = options.diameterUnit === undefined && med !== null;
  const unit: 'mm' | 'in' = options.diameterUnit ?? (med !== null && med <= 48 ? 'in' : 'mm');
  const toMm = (d: number): number => (unit === 'in' ? d * 25.4 : d);
  const writtenMedian = med === null ? null : toMm(med);
  const looksLikeInches = unit === 'mm' && writtenMedian !== null && writtenMedian < 50;

  const makeId = idMaker();
  const pipeLines: string[] = [];
  const left: string[] = [];
  let withDefaultDiameter = 0;
  let withDefaultRoughness = 0;
  let pipeNumber = 0;
  net.pipes.forEach((pipe, idx) => {
    const pts = p.pipePoints(pipe.id);
    if (!pts || pipe.length <= 0) {
      left.push(pipe.id);
      return;
    }
    const attrs = p.pipeAttrs(pipe.id) ?? {};
    const rawDiameter = options.diameterField ? positive(attrs[options.diameterField]) : null;
    const diameter = rawDiameter === null ? null : toMm(rawDiameter);
    const rough = options.roughnessField ? positive(attrs[options.roughnessField]) : null;
    const rawLabel = options.labelField ? attrs[options.labelField] : undefined;
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : typeof rawLabel === 'number' ? String(rawLabel) : '';
    pipeNumber += 1;
    const base = label !== '' ? label : `P${pipeNumber}`;
    const startNode = net.junctionOfEnd[2 * idx] as number;
    const endNode = net.junctionOfEnd[2 * idx + 1] as number;
    type Stop = { position: number; node: number; after?: number; valve?: boolean };
    const stops: Stop[] = [
      { position: 0, node: startNode },
      ...(teesOn.get(idx) ?? []).map((t): Stop => ({ position: t.position, node: t.node })),
      ...(cutsOn.get(idx) ?? []).map((c): Stop => ({ position: c.position, node: c.before, after: c.after, valve: true })),
      { position: pipe.length, node: endNode },
    ].sort((a, b) => a.position - b.position);
    const dia = (diameter ?? defaultDiameter).toFixed(1);
    const c = (rough ?? defaultRoughness).toString();
    let written = 0;
    const multi = stops.length > 2;
    for (let k = 0; k + 1 < stops.length; k += 1) {
      const a = stops[k] as Stop;
      const b = stops[k + 1] as Stop;
      const length = polylineLength(slicePolyline(pts, a.position, b.position));
      const from = a.after ?? a.node;
      // A piece that starts and ends at one junction, or has no length, would leave EPANET a pipe it cannot use.
      if (length <= 0 || sets.find(from) === sets.find(b.node)) {
        left.push(multi ? `${pipe.id} (part ${k + 1})` : pipe.id);
        continue;
      }
      const n1 = remember(from);
      const n2 = remember(b.node);
      const id = makeId(multi ? `${base}-${k + 1}` : base);
      pipeLines.push([id, n1, n2, length.toFixed(2), dia, c, '0', 'Open'].join('\t') + `\t; ${pipe.id.replace(/[\r\n]/g, ' ')}`);
      written += 1;
    }
    // A short closed pipe where each shut valve sits.
    for (const stop of stops) {
      if (!stop.valve || stop.after === undefined) continue;
      const n1 = remember(stop.node);
      const n2 = remember(stop.after);
      if (n1 === n2) continue;
      pipeLines.push([makeId(`${base}-V`), n1, n2, '1.00', dia, c, '0', 'Closed'].join('\t') + `\t; shut valve on ${pipe.id.replace(/[\r\n]/g, ' ')}`);
    }
    if (written > 0) {
      if (diameter === null) withDefaultDiameter += 1;
      if (rough === null) withDefaultRoughness += 1;
    }
  });

  const names = [...nodeName.values()];
  const zone = Math.round((p.projection.centralMeridian + 180 - 3) / 6) + 1;
  const southern = p.projection.southern;
  const lines: string[] = [];
  lines.push('[TITLE]', options.title ?? 'Exported from GratisGIS', ';');
  lines.push(
    '; Made from the map: pipes and where they join. It is not a working model yet.',
    `; Pipes with no diameter in the data use ${defaultDiameter} mm: ${withDefaultDiameter}.`,
    `; Pipes with no roughness in the data use ${defaultRoughness}: ${withDefaultRoughness}.`,
    '; All elevations and demands are 0, because the data has none.',
    '; There is no reservoir or tank. Add a source before you run it.',
    unit === 'in' ? `; Diameters were read as inches${guessed ? ' (worked out from the numbers)' : ''} and written in millimetres.` : `; Diameters were read as millimetres${guessed ? ' (worked out from the numbers)' : ''}.`,
    ...(looksLikeInches ? ['; WARNING: the diameters look like inches (most are under 50). Check the diameter unit in the network setup.'] : []),
    closedModelled > 0 ? `; ${closedModelled} shut valves are written as short closed pipes (ids ending -V).` : '; No shut valves are written.',
    ...(closedNotModelled > 0 ? [`; ${closedNotModelled} shut valves could not be placed on a pipe and are not modelled.`] : []),
    `; Coordinates are UTM zone ${zone}${southern ? 'S' : 'N'}, WGS 84, metres (EPSG:${southern ? 327 : 326}${String(zone).padStart(2, '0')}).`,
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
    lines.push(`${n}\t${at.x.toFixed(3)}\t${at.y.toFixed(3)}`);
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
      closedValvesModelled: closedModelled,
      closedValvesNotModelled: closedNotModelled,
      diameterUnit: unit,
      diameterUnitGuessed: guessed,
      diametersLookLikeInches: looksLikeInches,
      coordinates: { zone, southern },
      needsSource: true,
    },
  };
}

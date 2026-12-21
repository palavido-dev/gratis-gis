// SPDX-License-Identifier: AGPL-3.0-or-later
// What a Network item keeps in data_json. The pipes, valves and structures stay
// in their own layers; this holds which layers they are, the few settings, the
// joins a person added ("connect them") and the warnings a person dismissed.
import { UnprocessableEntityException } from '@nestjs/common';

export interface NetworkLayerRef {
  itemId: string;
  layerKey: string;
}

export interface StoredLink {
  /** Its own id: dismissals and findings refer to the join by it, never by position in the list. */
  id: string;
  from: { pipeId: string; end: 0 | 1; at: { lon: number; lat: number } };
  to: ({ pipeId: string; end: 0 | 1 } | { pipeId: string; position: number }) & { at: { lon: number; lat: number } };
  createdAt: string;
  createdBy: string;
}

export interface NetworkData {
  version: 1;
  kind: 'water' | 'gravity';
  pipes: NetworkLayerRef;
  valves?: NetworkLayerRef;
  structures?: NetworkLayerRef;
  /** The customers, meters or service connections (points). Optional. */
  customers?: NetworkLayerRef;
  /** A customer field that names it (an account, an address). */
  customerLabelField?: string;
  /** Numeric customer fields a trace adds up (use, demand, units). The first one is the default. */
  customerSumFields?: string[];
  /** Metres. Default 0.5. */
  tolerance?: number;
  /** A valve field whose value says the valve is shut in normal operation. */
  valveClosedField?: string;
  /** A pipe field whose value says the line is drawn against the flow. */
  reversedField?: string;
  /** Fields whose value names a pipe or a valve to the people reading a trace (an asset id, a name). */
  pipeLabelField?: string;
  valveLabelField?: string;
  /** For the EPANET export: the pipe field holding the diameter, and the unit it is written in. */
  diameterField?: string;
  diameterUnit?: 'mm' | 'in';
  /** For the EPANET export: the pipe field holding the Hazen-Williams C factor. */
  roughnessField?: string;
  links: StoredLink[];
  /** Finding keys the user has dismissed ("this dead end is real"). */
  dismissed: string[];
}

const MAX_LINKS = 5000;
const MAX_DISMISSED = 20000;
const MAX_SUM_FIELDS = 10;

function bad(message: string): never {
  throw new UnprocessableEntityException(`This network is not set up correctly: ${message}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function layerRef(v: unknown, label: string, required: boolean): NetworkLayerRef | undefined {
  if (v === undefined || v === null) {
    if (required) bad(`choose the ${label} layer.`);
    return undefined;
  }
  if (!isRecord(v) || typeof v.itemId !== 'string' || v.itemId === '' || typeof v.layerKey !== 'string' || v.layerKey === '') {
    return bad(`the ${label} layer is not a layer.`);
  }
  return { itemId: v.itemId, layerKey: v.layerKey };
}

function lonLat(v: unknown): { lon: number; lat: number } | null {
  if (!isRecord(v)) return null;
  const { lon, lat } = v;
  if (typeof lon !== 'number' || typeof lat !== 'number' || !Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lon, lat };
}

function storedLink(v: unknown): StoredLink | null {
  if (!isRecord(v) || typeof v.id !== 'string' || v.id === '') return null;
  const from = v.from;
  const to = v.to;
  if (!isRecord(from) || !isRecord(to)) return null;
  if (typeof from.pipeId !== 'string' || (from.end !== 0 && from.end !== 1)) return null;
  const fromAt = lonLat(from.at);
  const toAt = lonLat(to.at);
  if (!fromAt || !toAt || typeof to.pipeId !== 'string') return null;
  let toOut: StoredLink['to'];
  if (to.end === 0 || to.end === 1) toOut = { pipeId: to.pipeId, end: to.end, at: toAt };
  else if (typeof to.position === 'number' && Number.isFinite(to.position) && to.position >= 0) {
    toOut = { pipeId: to.pipeId, position: to.position, at: toAt };
  } else return null;
  return {
    id: v.id,
    from: { pipeId: from.pipeId, end: from.end, at: fromAt },
    to: toOut,
    createdAt: typeof v.createdAt === 'string' ? v.createdAt : '',
    createdBy: typeof v.createdBy === 'string' ? v.createdBy : '',
  };
}

/** Check what an item holds and fill the defaults. Throws 422 with a plain sentence when it cannot be used. */
export function parseNetworkData(raw: unknown): NetworkData {
  if (!isRecord(raw)) return bad('it has no settings yet.');
  if (raw.kind !== 'water' && raw.kind !== 'gravity') return bad('choose water, or sewer and storm.');
  const pipes = layerRef(raw.pipes, 'pipes', true) as NetworkLayerRef;
  const valves = layerRef(raw.valves, 'valves', false);
  const structures = layerRef(raw.structures, 'structures', false);
  const customers = layerRef(raw.customers, 'customers', false);
  let tolerance: number | undefined;
  if (raw.tolerance !== undefined && raw.tolerance !== null) {
    if (typeof raw.tolerance !== 'number' || !(raw.tolerance > 0) || raw.tolerance > 50) return bad('the join distance must be between 0 and 50 metres.');
    tolerance = raw.tolerance;
  }
  const field = (v: unknown, label: string): string | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string' || v.length > 200) return bad(`the ${label} field name is not usable.`);
    return v;
  };
  const valveClosedField = field(raw.valveClosedField, 'valve state');
  const reversedField = field(raw.reversedField, 'flow direction');
  const pipeLabelField = field(raw.pipeLabelField, 'pipe label');
  const valveLabelField = field(raw.valveLabelField, 'valve label');
  const diameterField = field(raw.diameterField, 'diameter');
  const roughnessField = field(raw.roughnessField, 'roughness');
  const customerLabelField = field(raw.customerLabelField, 'customer label');
  const customerSumFields: string[] = [];
  if (Array.isArray(raw.customerSumFields)) {
    for (const f of raw.customerSumFields.slice(0, MAX_SUM_FIELDS)) {
      const name = field(f, 'customer column');
      if (name && !customerSumFields.includes(name)) customerSumFields.push(name);
    }
  }
  if (raw.diameterUnit !== undefined && raw.diameterUnit !== null && raw.diameterUnit !== 'mm' && raw.diameterUnit !== 'in') {
    return bad('the diameter unit must be millimetres or inches.');
  }
  const diameterUnit = raw.diameterUnit === 'in' ? 'in' : raw.diameterUnit === 'mm' ? 'mm' : undefined;
  const links: StoredLink[] = [];
  if (Array.isArray(raw.links)) {
    for (const l of raw.links.slice(0, MAX_LINKS)) {
      const parsed = storedLink(l);
      if (parsed) links.push(parsed);
    }
  }
  const dismissed = Array.isArray(raw.dismissed)
    ? raw.dismissed.filter((k): k is string => typeof k === 'string' && k.length <= 300).slice(0, MAX_DISMISSED)
    : [];
  return {
    version: 1,
    kind: raw.kind,
    pipes,
    ...(valves ? { valves } : {}),
    ...(structures ? { structures } : {}),
    ...(customers ? { customers } : {}),
    ...(customerLabelField ? { customerLabelField } : {}),
    ...(customerSumFields.length > 0 ? { customerSumFields } : {}),
    ...(tolerance !== undefined ? { tolerance } : {}),
    ...(valveClosedField ? { valveClosedField } : {}),
    ...(reversedField ? { reversedField } : {}),
    ...(pipeLabelField ? { pipeLabelField } : {}),
    ...(valveLabelField ? { valveLabelField } : {}),
    ...(diameterField ? { diameterField } : {}),
    ...(diameterUnit ? { diameterUnit } : {}),
    ...(roughnessField ? { roughnessField } : {}),
    links,
    dismissed,
  };
}

/** The layer references the network depends on, for the dependency graph. */
export function networkLayerItemIds(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const ids = new Set<string>();
  for (const key of ['pipes', 'valves', 'structures', 'customers'] as const) {
    const ref = raw[key];
    if (isRecord(ref) && typeof ref.itemId === 'string' && ref.itemId.length > 0) ids.add(ref.itemId);
  }
  return [...ids];
}

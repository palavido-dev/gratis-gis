// SPDX-License-Identifier: AGPL-3.0-or-later
// What the Network routes send back, as the screens use it. The server owns the real shapes
// (packages/network-trace); these list only the fields the pages read.

export interface LayerRef {
  itemId: string;
  layerKey: string;
}

export interface StoredLinkView {
  id: string;
  from: { pipeId: string; end: 0 | 1 };
  to: { pipeId: string; end?: 0 | 1; position?: number };
  createdAt: string;
}

export interface NetworkSettings {
  version: 1;
  kind: 'water' | 'gravity';
  pipes: LayerRef;
  valves?: LayerRef;
  structures?: LayerRef;
  customers?: LayerRef;
  customerLabelField?: string;
  customerSumFields?: string[];
  tolerance?: number;
  valveClosedField?: string;
  reversedField?: string;
  pipeLabelField?: string;
  valveLabelField?: string;
  diameterField?: string;
  diameterUnit?: 'mm' | 'in';
  roughnessField?: string;
  links: StoredLinkView[];
  dismissed: string[];
}

/** What the people reading an answer call the pipes and valves in it, by id. Missing when the data has no label. */
export interface Labels {
  pipes: Record<string, string>;
  valves: Record<string, string>;
}

export type TraceKind = 'isolate' | 'connected' | 'upstream' | 'downstream';

export interface Spot {
  lon: number;
  lat: number;
}

export interface ValveOut extends Spot {
  id: string;
}

export interface TraceResponse {
  kind: TraceKind;
  start: Spot & { pipeId: string; position: number };
  pipeIds: string[];
  lengthMetres: number;
  valvesToClose: ValveOut[];
  alreadyClosed: ValveOut[];
  widenedAcross: ValveOut[];
  endOfLine: ValveOut[];
  warnings: ({ kind: 'ambiguousValve'; valveId: string } | { kind: 'endOfLineGap'; valveId: string; otherPipeId: string; distance: number })[];
  highlight: { type: 'FeatureCollection'; features: unknown[] };
  labels: Labels;
  /** Absent when the network has no customers layer. */
  customers?: CustomersAffected;
  notes?: { customers: string; sources: string };
}

export interface CustomersAffected {
  count: number;
  list: { id: string; pipeId: string; label?: string; lon: number; lat: number }[];
  truncated: boolean;
  /** Customers in the whole network that no trace can count (no pipe within 50 m). */
  uncounted: number;
  sums: Record<string, number>;
}

export type Finding = { key: string; impact: number; lon?: number; lat?: number } & (
  | { kind: 'nearMiss'; pipeId: string; end: 0 | 1; otherPipeId: string; distance: number; position: number }
  | { kind: 'looseEnd'; pipeId: string; end: 0 | 1 }
  | { kind: 'floatingValve'; valveId: string; nearestPipeId: string | null; distance: number | null }
  | { kind: 'island'; pipeIds: string[]; length: number; nearestDistance: number | null }
  | { kind: 'ambiguousValve'; valveId: string }
  | { kind: 'staleLink'; linkIndex: number; pipeId: string; reason: 'pipeGone' | 'moved' }
  | { kind: 'touchingNotJoined'; pipeId: string; otherPipeId: string }
  | { kind: 'ignoredPipe'; pipeId: string }
  | { kind: 'customerNoPipe'; customerId: string }
);

export interface CheckResponse {
  kind: 'water' | 'gravity';
  dismissedCount: number;
  summary: { pipes: number; connectedPercent: number | null; linksApplied: number };
  findings: Finding[];
  labels: Labels;
}

/** The sentence a failed call carries, or a fallback. */
export async function errorText(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown };
    if (typeof body.message === 'string') return body.message;
    if (Array.isArray(body.message) && typeof body.message[0] === 'string') return body.message[0];
  } catch {
    /* keep the fallback */
  }
  return fallback;
}

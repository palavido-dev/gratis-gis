// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Decides what a refresh writes. Pure, so the guards that keep a bad
// response from damaging a layer are tested without a database.

import type { GeoJsonGeometry } from '@gratis-gis/engine';

import { setProp, type FeedFeature, type FeedMode } from './feed-types.js';

/** A feature as the layer holds it now. */
export interface ExistingFeature {
  id: string;
  properties: Record<string, unknown>;
  geometry: unknown;
}

export interface FeedUpdate {
  id: string;
  properties: Record<string, unknown>;
  geometry: GeoJsonGeometry | null;
}

export interface FeedPlan {
  creates: FeedFeature[];
  updates: FeedUpdate[];
  deletes: string[];
  unchanged: number;
  /** Rows with no value in the key field (upsert). */
  skippedNoKey: number;
  /** Rows repeating a key already seen in this feed (upsert). */
  skippedDuplicate: number;
  /** Set when the refresh must not write; the reason is for people. */
  refused: string | null;
}

export interface PlanOptions {
  mode: FeedMode;
  keyField: string | null;
  removeMissing: boolean;
  /** Percent of the layer a refresh may drop, 0 to 100. */
  maxDropPercent: number;
  /**
   * Keys of feed rows that were left out because they did not fit the
   * layer's fields. Their stored features are not "missing from the
   * feed", so removal must not touch them.
   */
  protectedKeys?: ReadonlySet<string>;
}

/** Coordinates stored as float8 come back with tiny differences. */
const COORD_TOLERANCE = 1e-7;

function sameCoords(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= COORD_TOLERANCE;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => sameCoords(x, b[i]));
  }
  return false;
}

export function sameGeometry(a: unknown, b: unknown): boolean {
  const ga = a && typeof a === 'object' ? (a as { type?: unknown; coordinates?: unknown }) : null;
  const gb = b && typeof b === 'object' ? (b as { type?: unknown; coordinates?: unknown }) : null;
  if (!ga || !gb) return !ga && !gb;
  return ga.type === gb.type && sameCoords(ga.coordinates, gb.coordinates);
}

function canonical(v: unknown): string {
  if (v === undefined || v === null) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return 'null';
}

/** Same value, treating missing and null alike and 5 and "5" apart. */
export function sameValue(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

/** Properties the layer adds itself (`_created_by`, `_observation_id`, ...). */
export function ownProperties(p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (!k.startsWith('_')) setProp(out, k, v);
  return out;
}

export function keyOf(properties: Record<string, unknown>, field: string): string | null {
  const v = properties[field];
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** One feature as a comparable string, for the replace mode "nothing changed" check. */
function fingerprint(properties: Record<string, unknown>, geometry: unknown): string {
  const g = geometry as { type?: string; coordinates?: unknown } | null;
  const coords = g ? canonical(roundCoords(g.coordinates)) : 'null';
  return `${canonical(ownProperties(properties))}|${g?.type ?? 'null'}|${coords}`;
}

function roundCoords(c: unknown): unknown {
  if (typeof c === 'number') return Math.round(c * 1e7) / 1e7;
  if (Array.isArray(c)) return c.map(roundCoords);
  return c;
}

function dropRefusal(existing: number, removed: number, maxDropPercent: number): string | null {
  if (existing === 0 || removed <= 0) return null;
  const share = (removed / existing) * 100;
  if (share > maxDropPercent) {
    return (
      `This refresh would remove ${removed} of ${existing} features (${Math.round(share)} percent), ` +
      `more than the ${maxDropPercent} percent limit. Nothing was changed.`
    );
  }
  return null;
}

const EMPTY: Omit<FeedPlan, 'refused'> = {
  creates: [],
  updates: [],
  deletes: [],
  unchanged: 0,
  skippedNoKey: 0,
  skippedDuplicate: 0,
};

export function planRefresh(
  existing: readonly ExistingFeature[],
  incoming: readonly FeedFeature[],
  opts: PlanOptions,
): FeedPlan {
  // A source that returns nothing is far more often broken than empty.
  if (incoming.length === 0 && existing.length > 0) {
    return {
      ...EMPTY,
      refused:
        'The feed returned no features, so the layer was left as it is. ' +
        'Delete the features by hand if the source really is empty.',
    };
  }

  if (opts.mode === 'replace') return planReplace(existing, incoming, opts);
  return planUpsert(existing, incoming, opts);
}

function planReplace(
  existing: readonly ExistingFeature[],
  incoming: readonly FeedFeature[],
  opts: PlanOptions,
): FeedPlan {
  const refused = dropRefusal(
    existing.length,
    Math.max(0, existing.length - incoming.length),
    opts.maxDropPercent,
  );
  if (refused) return { ...EMPTY, refused };

  // Same features as before: write nothing, so a quiet feed leaves no history.
  if (existing.length === incoming.length) {
    const seen = new Map<string, number>();
    for (const e of existing) {
      const f = fingerprint(e.properties, e.geometry);
      seen.set(f, (seen.get(f) ?? 0) + 1);
    }
    let same = true;
    for (const i of incoming) {
      const f = fingerprint(i.properties, i.geometry);
      const n = seen.get(f) ?? 0;
      if (n === 0) {
        same = false;
        break;
      }
      seen.set(f, n - 1);
    }
    if (same) return { ...EMPTY, unchanged: existing.length, refused: null };
  }

  return {
    ...EMPTY,
    creates: [...incoming],
    deletes: existing.map((e) => e.id),
    refused: null,
  };
}

function planUpsert(
  existing: readonly ExistingFeature[],
  incoming: readonly FeedFeature[],
  opts: PlanOptions,
): FeedPlan {
  const keyField = opts.keyField;
  if (!keyField) {
    return { ...EMPTY, refused: 'Pick the field that identifies a feature before refreshing by key.' };
  }
  const byKey = new Map<string, ExistingFeature>();
  for (const e of existing) {
    const k = keyOf(e.properties, keyField);
    if (k !== null && !byKey.has(k)) byKey.set(k, e);
  }

  const plan: FeedPlan = { ...EMPTY, creates: [], updates: [], deletes: [], refused: null };
  const seenKeys = new Set<string>();
  for (const feature of incoming) {
    const k = keyOf(feature.properties, keyField);
    if (k === null) {
      plan.skippedNoKey += 1;
      continue;
    }
    if (seenKeys.has(k)) {
      plan.skippedDuplicate += 1;
      continue;
    }
    seenKeys.add(k);
    const current = byKey.get(k);
    if (!current) {
      plan.creates.push(feature);
      continue;
    }
    const stored = ownProperties(current.properties);
    const changedProps = Object.entries(feature.properties).some(([name, v]) => !sameValue(stored[name], v));
    const changedGeom = feature.geometry !== null && !sameGeometry(feature.geometry, current.geometry);
    if (!changedProps && !changedGeom) {
      plan.unchanged += 1;
      continue;
    }
    plan.updates.push({
      id: current.id,
      // Fields the feed does not carry keep what the layer has.
      properties: { ...stored, ...feature.properties },
      geometry: feature.geometry ?? ((current.geometry as GeoJsonGeometry | null) ?? null),
    });
  }

  if (opts.removeMissing) {
    for (const [k, e] of byKey) {
      if (!seenKeys.has(k) && !opts.protectedKeys?.has(k)) plan.deletes.push(e.id);
    }
    const refused = dropRefusal(existing.length, plan.deletes.length, opts.maxDropPercent);
    if (refused) return { ...EMPTY, refused };
  }
  return plan;
}

/**
 * Whether rows a layer rule refused make the refresh unsafe to apply.
 * In replace mode a refused row would be deleted and not re-created, and
 * in any mode refused rows count toward the drop limit like removals.
 */
export function ruleRefusalStops(opts: {
  mode: FeedMode;
  refused: number;
  deletes: number;
  existing: number;
  maxDropPercent: number;
}): boolean {
  if (opts.refused <= 0) return false;
  if (opts.mode === 'replace') return true;
  if (opts.existing === 0) return false;
  return ((opts.refused + opts.deletes) / opts.existing) * 100 > opts.maxDropPercent;
}

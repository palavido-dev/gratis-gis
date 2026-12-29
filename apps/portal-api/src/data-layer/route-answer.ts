// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { routeProfileOf, type RouteProfile } from '@gratis-gis/form-schema';

/**
 * The stored shape of a route answer, and the pure steps around it (see plan: route question).
 *
 * A person sends `{ waypoints, profile }`. Everything else is the server's:
 *   - `routeState`: 'pending' (the road route is not drawn yet, the phones show a dotted line), 'engine' (the line,
 *     `distanceMeters` and `durationSec` are the routing engine's), or 'straight' (the portal has settled on a straight
 *     line for good: no road was found, or this install has no routing).
 *   - `geometry`, `distanceMeters`, `durationSec`: only with 'engine'.
 *   - `engineBuild`: which routing build drew the line. Kept for the record; a drawn line is never drawn again because
 *     the routing data was rebuilt.
 *
 * Changing the stops or the way of travelling puts the answer back to 'pending'. A required route needs only the stops.
 */
export type RouteState = 'pending' | 'engine' | 'straight';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The stops and the way of travelling, as one comparable value (older mode names mean the same as the new ones). */
export function routeInputOf(answer: unknown): { waypoints: unknown; profile: RouteProfile } | null {
  if (!isObj(answer) || !Array.isArray(answer.waypoints)) return null;
  return { waypoints: answer.waypoints, profile: routeProfileOf(answer.profile) ?? 'auto' };
}

/** A short identifier of the stops and mode: a job and the answer it fills in find each other by it. */
export function routeKey(answer: unknown): string | null {
  const input = routeInputOf(answer);
  if (input === null) return null;
  return createHash('sha1').update(JSON.stringify([input.waypoints, input.profile])).digest('hex').slice(0, 20);
}

/** True when two answers hold the same stops and the same way of travelling. */
export function sameRouteInput(a: unknown, b: unknown): boolean {
  const ka = routeKey(a);
  return ka !== null && ka === routeKey(b);
}

export function routeStateOf(answer: unknown): RouteState | null {
  if (!isObj(answer)) return null;
  const s = answer.routeState;
  return s === 'pending' || s === 'engine' || s === 'straight' ? s : null;
}

/** A route answer as it is stored after a person changed it: the stops and the mode, waiting for the road line. */
export function pendingRoute(answer: unknown): Obj {
  const input = routeInputOf(answer);
  if (input === null) throw new Error('Not a route answer.');
  return { waypoints: input.waypoints, profile: input.profile, routeState: 'pending' };
}

/** What the engine drew. */
export interface DrawnLine {
  geometry: unknown;
  distanceMeters: number;
  durationSec: number;
}

/** The answer with the engine's line, or with the straight-line decision (no line, no time). */
export function settledRoute(answer: Obj, drawn: DrawnLine | null, build: string | null): Obj {
  const input = routeInputOf(answer);
  const base: Obj = { waypoints: input?.waypoints ?? answer.waypoints, profile: input?.profile ?? 'auto' };
  if (drawn === null) return { ...base, routeState: 'straight' };
  const out: Obj = { ...base, geometry: drawn.geometry, distanceMeters: drawn.distanceMeters, durationSec: drawn.durationSec, routeState: 'engine' };
  if (build !== null) out.engineBuild = build;
  return out;
}

/** The route answers in a record that wait for their road line: top level and inside repeating groups' entries. */
/** The fields that are route questions: the layer's own, and those inside each repeating group (by group name). */
export interface RouteFields {
  top: ReadonlySet<string>;
  repeats: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The route questions among a layer's map rules (see map-answer-write.ts). */
export function routeFieldsOf(rules: { types: ReadonlyMap<string, string>; repeats: ReadonlyMap<string, ReadonlyMap<string, string>> }): RouteFields {
  const top = new Set<string>();
  for (const [id, type] of rules.types) if (type === 'route') top.add(id);
  const repeats = new Map<string, ReadonlySet<string>>();
  for (const [group, inner] of rules.repeats) {
    const ids = new Set<string>();
    for (const [id, type] of inner) if (type === 'route') ids.add(id);
    if (ids.size > 0) repeats.set(group, ids);
  }
  return { top, repeats };
}

function visit(props: Obj, fn: (answer: Obj, set: (next: Obj) => void) => void, only?: RouteFields): Obj {
  // Copies are built from entries (plain own properties, whatever a stored key is called), and the same object comes
  // back when nothing changed. The order of the keys is kept.
  const settle = (answer: Obj): Obj => {
    let next = answer;
    fn(answer, (n) => {
      next = n;
    });
    return next;
  };
  let changed = false;
  const entries = Object.entries(props).map(([k, v]): [string, unknown] => {
    if (isObj(v) && Array.isArray(v.waypoints)) {
      if (only !== undefined && !only.top.has(k)) return [k, v];
      const next = settle(v);
      if (next !== v) changed = true;
      return [k, next];
    }
    if (!Array.isArray(v)) return [k, v];
    const inGroup = only?.repeats.get(k);
    let groupChanged = false;
    const group = v.map((e: unknown) => {
      if (!isObj(e)) return e;
      let entryChanged = false;
      const inner = Object.entries(e).map(([ek, ev]): [string, unknown] => {
        if (!(isObj(ev) && Array.isArray(ev.waypoints))) return [ek, ev];
        if (only !== undefined && inGroup?.has(ek) !== true) return [ek, ev];
        const next = settle(ev);
        if (next !== ev) entryChanged = true;
        return [ek, next];
      });
      if (!entryChanged) return e;
      groupChanged = true;
      return Object.fromEntries(inner);
    });
    if (!groupChanged) return [k, v];
    changed = true;
    return [k, group];
  });
  return changed ? Object.fromEntries(entries) : props;
}

/** The keys of the answers in this record that are waiting for their road line. */
export function pendingRouteKeys(props: Obj | null | undefined, only?: RouteFields): string[] {
  const keys = new Set<string>();
  if (!props) return [];
  visit(props, (answer) => {
    if (routeStateOf(answer) === 'pending') {
      const key = routeKey(answer);
      if (key !== null) keys.add(key);
    }
  }, only);
  return [...keys];
}

/**
 * The record with every pending answer of this key settled (see settledRoute), and how many it settled. The same object
 * back, with 0, when nothing in it waits for this key (the stops were changed, or the answer was removed).
 */
export function settleRouteAnswers(props: Obj, key: string, drawn: DrawnLine | null, build: string | null): { props: Obj; settled: number } {
  let settled = 0;
  const next = visit(props, (answer, set) => {
    if (routeStateOf(answer) === 'pending' && routeKey(answer) === key) {
      settled += 1;
      set(settledRoute(answer, drawn, build));
    }
  });
  return { props: next, settled };
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  bufferDistanceProblem,
  bufferLockProblem,
  bufferLockedMeters,
  bufferInputProblem,
  MAX_GEOMETRY_VERTICES,
  MAX_RECORD_GEOMETRY_CHARS,
  geometryChars,
  isLegacyPointList,
  isMapQuestionType,
  lineStringProblem,
  normalizeMapAnswer,
  polygonProblem,
  routeProblem,
  type MapQuestionType,
} from '@gratis-gis/form-schema';
import { bufferGeometry } from './map-answer-derive';
import { pendingRoute, routeStateOf, sameRouteInput } from './route-answer';

/**
 * The one place the answers to the map questions (path, area, area buffer, pick a feature, route) are cleaned on their
 * way into a record. Every write that reaches the feature service calls it: a form submission, a phone's insert or
 * update, the web attribute editor, imports (interactive and bulk), the ArcGIS-compatible edit API and the assistant.
 * See packages/form-schema map-answers.ts.
 *
 *   - What only the server may write (a buffer's polygon, a route's line and length) is dropped from what came in, and
 *     any other key it does not know with it. Nothing derived is ever trusted from a client.
 *   - Coordinates are rounded to 7 decimals.
 *   - An answer that is unchanged from what the record holds is left exactly as it is, so an old-shaped value from before
 *     the shapes were fixed (a list of points) is never rewritten behind anyone's back.
 *   - An old-shaped list of points is capped at 2,000 on a new answer; a longer one that is already stored stays editable.
 *   - All the map answers of one record together (the repeats' entries on the parent row included) may hold at most
 *     400,000 characters, so a record the server accepts can always be read back on a phone. A record that is already
 *     over that stays editable: only a write that adds map detail is refused.
 *
 * Deliberately NOT called: restore to a time (restore-apply.service.ts) and the organization archive import
 * (`copyFeaturesCreate`). Both must write back exactly what was stored, and a record that is over the budget or old-shaped
 * must come back as it was. `map-answer-write-paths.spec.ts` lists every writer so a new one cannot skip this unnoticed.
 */
export class MapAnswerError extends Error {}

/** What a layer's linked forms say about map answers: its own, and those inside each repeating group. */
export interface MapRules {
  /** Map questions of the layer itself, by question id. */
  types: ReadonlyMap<string, MapQuestionType>;
  /** For each repeating group (its entries are mirrored on the parent row), the map questions inside it. */
  repeats: ReadonlyMap<string, ReadonlyMap<string, MapQuestionType>>;
  /**
   * The widest distance each area-buffer question allows (its `maxDistanceMeters`), by question id, or by
   * `<group>.<id>` inside a repeating group. Absent or missing: only the server's own cap applies.
   */
  limits?: ReadonlyMap<string, number>;
  /** The one distance a question that locks its distance allows (`bufferLockedMeters`), under the same keys as `limits`. */
  locks?: ReadonlyMap<string, number>;
}

export const NO_MAP_RULES: MapRules = { types: new Map(), repeats: new Map() };

export function hasMapRules(rules: MapRules): boolean {
  return rules.types.size > 0 || rules.repeats.size > 0;
}

type Q = { id?: unknown; type?: unknown; repeat?: unknown; children?: unknown; bindTo?: { layerKey?: unknown } };

function childTypes(qs: unknown, into: Map<string, MapQuestionType>, limits?: Map<string, number>, locks?: Map<string, number>): void {
  if (!Array.isArray(qs)) return;
  for (const raw of qs) {
    if (raw === null || typeof raw !== 'object') continue;
    const q = raw as Q;
    if (q.type === 'group') {
      // A plain group's answers sit beside the others; a nested repeat is not looked into.
      if (!q.repeat) childTypes(q.children, into, limits, locks);
      continue;
    }
    if (typeof q.id === 'string' && typeof q.type === 'string' && isMapQuestionType(q.type)) {
      into.set(q.id, q.type);
      const max = (raw as { maxDistanceMeters?: unknown }).maxDistanceMeters;
      if (limits && q.type === 'area-buffer' && typeof max === 'number' && Number.isFinite(max) && max > 0) limits.set(q.id, max);
      if (locks && q.type === 'area-buffer') {
        const locked = bufferLockedMeters(raw as Parameters<typeof bufferLockedMeters>[0]);
        if (locked !== null) locks.set(q.id, locked);
      }
    }
  }
}

/**
 * The map rules for one layer (`layerKey`) from the forms linked to its item. A form's top-level questions apply to the
 * layer it is linked to (its `linkedLayerKey`, or any layer when it names none); a repeating group's children apply to
 * the group's own related layer (`bindTo.layerKey`, else the group id, the same rule the form submission uses), and on
 * the parent layer the group's entries are cleaned inside the group's array.
 */
export function mapRulesFor(forms: readonly unknown[], layerKey: string): MapRules {
  const types = new Map<string, MapQuestionType>();
  const repeats = new Map<string, Map<string, MapQuestionType>>();
  const limits = new Map<string, number>();
  const locks = new Map<string, number>();
  for (const f of forms) {
    const d = f as { questions?: unknown; linkedLayerKey?: unknown } | null;
    if (d === null || !Array.isArray(d.questions)) continue;
    const parentKey = typeof d.linkedLayerKey === 'string' ? d.linkedLayerKey : undefined;
    let isChild = false;
    const groups: Array<{ id: string; target: string; kids: Map<string, MapQuestionType>; lim: Map<string, number>; lk: Map<string, number> }> = [];
    const walk = (qs: unknown[]): void => {
      for (const raw of qs) {
        if (raw === null || typeof raw !== 'object') continue;
        const q = raw as Q;
        if (q.type !== 'group' || typeof q.id !== 'string') continue;
        if (q.repeat) {
          const bound = q.bindTo?.layerKey;
          const target = typeof bound === 'string' && bound !== parentKey ? bound : q.id;
          const kids = new Map<string, MapQuestionType>();
          const lim = new Map<string, number>();
          const lk = new Map<string, number>();
          childTypes(q.children, kids, lim, lk);
          groups.push({ id: q.id, target, kids, lim, lk });
          if (target === layerKey && layerKey !== parentKey) {
            isChild = true;
            for (const [k, v] of kids) types.set(k, v);
            for (const [k, v] of lim) limits.set(k, v);
            for (const [k, v] of lk) locks.set(k, v);
          }
        } else if (Array.isArray(q.children)) {
          walk(q.children);
        }
      }
    };
    walk(d.questions);
    if (isChild) continue;
    if (parentKey === undefined || parentKey === layerKey) {
      childTypes(d.questions, types, limits, locks);
      for (const g of groups) {
        if (g.kids.size === 0) continue;
        repeats.set(g.id, g.kids);
        for (const [k, v] of g.lim) limits.set(`${g.id}.${k}`, v);
        for (const [k, v] of g.lk) locks.set(`${g.id}.${k}`, v);
      }
    }
  }
  return { types, repeats, limits, locks };
}

/**
 * Why a calculation or a rename may not write into one of these fields, or null when it may. A map question's field (and
 * a repeating group that holds one) only ever takes a drawn or picked answer.
 */
export function mapFieldRefusal(rules: MapRules, names: readonly string[], what: string): string | null {
  for (const name of names) {
    if (rules.types.has(name) || rules.repeats.has(name)) {
      return `${what} "${name}": it holds the answers to a map question (a path, area, buffer, picked feature or route), which can only be drawn or picked on a map.`;
    }
  }
  return null;
}

/** The same value with every object's keys in sorted order, so two spellings of one value compare equal. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) => {
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      return Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return val;
  });
}
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/**
 * The area buffer's polygon, always worked out here from the answer's own point and distance. What a client sent as the
 * polygon was already dropped, so a stored polygon is only ever the server's. An answer that cannot make one is kept
 * without it (the stops-only route works the same way), and one that is missing it gets it on the next write.
 */
function withDerived(type: MapQuestionType, answer: unknown, fillOnly = false): unknown {
  if (type !== 'area-buffer' || answer === null || typeof answer !== 'object' || Array.isArray(answer)) return answer;
  const geometry = bufferGeometry(answer);
  if (geometry === null) return answer;
  const have = (answer as Record<string, unknown>).geometry;
  if (have !== undefined && (fillOnly || same(have, geometry))) return answer;
  return { ...(answer as Record<string, unknown>), geometry };
}

/**
 * Why a changed area-buffer answer cannot be kept, or null: its point, a distance of 0 or below or past the cap (the
 * question's own, and the server's hard one), or a circle the server cannot draw (it crosses the antimeridian or reaches
 * a pole). Refused on every write path instead of stored with no polygon.
 */
function bufferRefusal(id: string, answer: unknown, limit: number | undefined, lock?: number): string | null {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return `"${id}" needs a point and a distance.`;
  const a = answer as Record<string, unknown>;
  if (bufferInputProblem(a.input) !== null) return `"${id}" needs one point to buffer.`;
  const distance = bufferDistanceProblem(a.distanceMeters, limit);
  if (distance !== null) return `"${id}": ${distance}`;
  const locked = bufferLockProblem(a.distanceMeters as number, lock ?? null);
  if (locked !== null) return `"${id}": ${locked}`;
  if (bufferGeometry(a) === null) {
    return `"${id}": a buffer cannot cross the 180 degree line or reach a pole. Move the point or use a smaller distance.`;
  }
  return null;
}

/**
 * A route answer. The stops and the way of travelling are the person's; the line, its length and its time, and whether
 * they are drawn yet, are the server's (see route-answer.ts). Stops and mode the same as the stored answer's keep the
 * stored answer exactly as it is, line included (a phone sends back only the stops, and a drawn line is never lost or
 * redrawn by an edit of another question). Stops or mode that changed are checked and start over as 'pending'.
 */
function cleanRoute(id: string, value: unknown, stored: unknown): unknown {
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new MapAnswerError(`"${id}" holds a route and cannot be set to plain text, a number or a yes/no.`);
  }
  if (stored !== undefined && stored !== null && routeStateOf(stored) !== null && sameRouteInput(value, stored)) return stored;
  const normalized = normalizeMapAnswer('route', value);
  const why = routeProblem(normalized);
  if (why !== null) throw new MapAnswerError(`"${id}": ${why}`);
  return pendingRoute(normalized);
}

function cleanOne(
  id: string,
  type: MapQuestionType,
  value: unknown,
  stored: unknown,
  limit?: number,
  strictShapes = false,
  lock?: number,
): unknown {
  if (value === null || value === undefined) return value;
  // A route is settled by its own rules below: the stops decide, never what a client says about the line.
  if (type === 'route') return cleanRoute(id, value, stored);
  // Unchanged from what the record holds: leave it be (a missing derived value is still filled in).
  if (stored !== undefined && stored !== null && same(value, stored)) return withDerived(type, value, true);
  if (isLegacyPointList(value)) {
    if ((value as unknown[]).length > MAX_GEOMETRY_VERTICES) {
      throw new MapAnswerError(`"${id}" can have at most ${MAX_GEOMETRY_VERTICES} points.`);
    }
    return value;
  }
  // Plain text, a number or a yes/no is never a map answer (a calculation or an import could put one there).
  if (typeof value !== 'object') {
    throw new MapAnswerError(`"${id}" holds a map answer and cannot be set to plain text, a number or a yes/no.`);
  }
  const normalized = normalizeMapAnswer(type, value);
  if (type === 'area-buffer') {
    const why = bufferRefusal(id, normalized, limit, lock);
    if (why !== null) throw new MapAnswerError(why);
  }
  // A path or area written by a person (a field app or the web form), and changed from what the record holds, must be one
  // the layer can hold: not crossing itself, not empty, not across the 180 degree line. Imports keep their looser rules.
  if (strictShapes && (type === 'geotrace' || type === 'geoshape')) {
    const why = type === 'geotrace' ? lineStringProblem(normalized) : polygonProblem(normalized);
    if (why !== null) throw new MapAnswerError(`"${id}": ${why}`);
  }
  const next = withDerived(type, normalized);
  return same(next, value) ? value : next;
}

function charsOf(rules: MapRules, props: Record<string, unknown> | undefined): number {
  if (props === undefined) return 0;
  let chars = 0;
  for (const id of rules.types.keys()) chars += geometryChars(props[id]);
  for (const [group, kids] of rules.repeats) {
    const entries = props[group];
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      if (e !== null && typeof e === 'object') for (const id of kids.keys()) chars += geometryChars((e as Record<string, unknown>)[id]);
    }
  }
  return chars;
}

/**
 * The properties of one write with their map answers cleaned. `existing` is the record's stored properties on an
 * update. Returns the same object when there is nothing to clean. Throws MapAnswerError for an answer that is
 * invalid, or a write that makes the record's map detail too big.
 */
export function cleanMapAnswers(
  rules: MapRules,
  properties: Record<string, unknown> | undefined,
  existing?: Record<string, unknown>,
  strictShapes = false,
): Record<string, unknown> | undefined {
  if (properties === undefined || !hasMapRules(rules)) return properties;
  let out: Record<string, unknown> | undefined;
  const set = (key: string, value: unknown): void => {
    out ??= { ...properties };
    out[key] = value;
  };
  for (const [id, type] of rules.types) {
    if (!(id in properties)) continue;
    const next = cleanOne(id, type, properties[id], existing?.[id], rules.limits?.get(id), strictShapes, rules.locks?.get(id));
    if (next !== properties[id]) set(id, next);
  }
  for (const [group, kids] of rules.repeats) {
    const entries = properties[group];
    if (!Array.isArray(entries)) continue;
    const storedEntries = Array.isArray(existing?.[group]) ? (existing![group] as unknown[]) : [];
    let changed = false;
    const cleaned = entries.map((e, i) => {
      if (e === null || typeof e !== 'object' || Array.isArray(e)) return e;
      const entry = e as Record<string, unknown>;
      // The stored entry of the same position is what "unchanged" is compared with.
      const storedEntry = storedEntries[i] !== null && typeof storedEntries[i] === 'object' ? (storedEntries[i] as Record<string, unknown>) : undefined;
      let copy: Record<string, unknown> | undefined;
      for (const [id, type] of kids) {
        if (!(id in entry)) continue;
        const next = cleanOne(`${group}.${id}`, type, entry[id], storedEntry?.[id], rules.limits?.get(`${group}.${id}`), strictShapes, rules.locks?.get(`${group}.${id}`));
        if (next !== entry[id]) {
          copy ??= { ...entry };
          copy[id] = next;
        }
      }
      if (copy) changed = true;
      return copy ?? entry;
    });
    if (changed) set(group, cleaned);
  }
  const finalProps = out ?? properties;
  // The record's stored answers count too, for those this write does not mention.
  const merged = existing === undefined ? finalProps : { ...existing, ...finalProps };
  const total = charsOf(rules, merged);
  if (total > MAX_RECORD_GEOMETRY_CHARS && total > charsOf(rules, existing)) {
    throw new MapAnswerError('This record has more map detail than a phone can hold. Simplify a path or an area.');
  }
  return finalProps;
}

/** Cleans the properties of each row of a batch, naming the row in any error ("Row 3: ..."). */
export function cleanMapAnswersBatch(
  rules: MapRules,
  rows: ReadonlyArray<Record<string, unknown> | undefined>,
  rowOffset = 0,
): Array<Record<string, unknown> | undefined> {
  if (!hasMapRules(rules)) return rows.slice();
  return rows.map((r, i) => {
    try {
      return cleanMapAnswers(rules, r);
    } catch (e) {
      if (e instanceof MapAnswerError) throw new MapAnswerError(`Row ${rowOffset + i + 1}: ${e.message}`);
      throw e;
    }
  });
}

/**
 * Every area buffer's polygon worked out again from its own point and distance, for rows that come from a file someone
 * uploaded (the organization archive): a polygon in such a file is never trusted, and a genuine archive gets back the
 * same polygon. Nothing is refused here (an archive must restore what it holds): a buffer that cannot be drawn simply
 * has no polygon. Returns the same object when nothing changes.
 */
export function recomputeBuffers(rules: MapRules, properties: Record<string, unknown>): Record<string, unknown> {
  const redo = (answer: unknown): unknown => {
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return answer;
    const rest = { ...(answer as Record<string, unknown>) };
    delete rest.geometry;
    const geometry = bufferGeometry(rest);
    const next = geometry === null ? rest : { ...rest, geometry };
    return same(next, answer) ? answer : next;
  };
  let out: Record<string, unknown> | undefined;
  for (const [id, type] of rules.types) {
    if (type !== 'area-buffer' || !(id in properties)) continue;
    const next = redo(properties[id]);
    if (next !== properties[id]) (out ??= { ...properties })[id] = next;
  }
  for (const [group, kids] of rules.repeats) {
    const entries = properties[group];
    if (!Array.isArray(entries)) continue;
    let changed = false;
    const mapped = entries.map((e) => {
      if (e === null || typeof e !== 'object' || Array.isArray(e)) return e;
      let copy: Record<string, unknown> | undefined;
      for (const [id, type] of kids) {
        if (type !== 'area-buffer' || !(id in (e as object))) continue;
        const next = redo((e as Record<string, unknown>)[id]);
        if (next !== (e as Record<string, unknown>)[id]) (copy ??= { ...(e as Record<string, unknown>) })[id] = next;
      }
      if (copy) changed = true;
      return copy ?? e;
    });
    if (changed) (out ??= { ...properties })[group] = mapped;
  }
  return out ?? properties;
}

/** A short-lived cache of the rules per (item, layer), emptied when a form is saved. */
const TTL_MS = 5_000;
const cache = new Map<string, { at: number; rules: Promise<MapRules> }>();

export function clearMapRulesCache(): void {
  cache.clear();
}

export function cachedMapRules(
  itemId: string,
  layerKey: string,
  load: () => Promise<MapRules>,
  now: number = Date.now(),
): Promise<MapRules> {
  const key = `${itemId}\u0000${layerKey}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.rules;
  const rules = load();
  cache.set(key, { at: now, rules });
  // A failed load is not kept.
  rules.catch(() => {
    if (cache.get(key)?.rules === rules) cache.delete(key);
  });
  if (cache.size > 500) cache.clear();
  return rules;
}

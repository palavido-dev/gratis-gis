// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_GEOMETRY_VERTICES,
  MAX_RECORD_GEOMETRY_CHARS,
  geometryChars,
  isLegacyPointList,
  isMapQuestionType,
  normalizeMapAnswer,
  type MapQuestionType,
} from '@gratis-gis/form-schema';

/**
 * The one place the answers to the map questions (path, area, area buffer, pick a feature, route) are cleaned on their
 * way into a record, for every write that reaches the feature service: a form submission, a phone's insert or update, the
 * web attribute editor, imports, the public API and the assistant. See packages/form-schema map-answers.ts.
 *
 *   - What only the server may write (a buffer's polygon, a route's line and length) is dropped from what came in, and
 *     any other key it does not know with it. Nothing derived is ever trusted from a client, and no derived value is
 *     ever the reason a record is refused. (The server's own derivation is added next to this, in the same place, in
 *     the PR that lets a surface capture the type.)
 *   - Coordinates are rounded to 7 decimals.
 *   - An answer that is unchanged from what the record holds is left exactly as it is, so an old-shaped value from before
 *     the shapes were fixed (a list of points) is never rewritten behind anyone's back.
 *   - An old-shaped list of points is capped at 2,000 on a new answer; a longer one that is already stored stays editable.
 *   - All the map answers of one record together may hold at most 400,000 characters, so a record the server accepts can
 *     always be read back on a phone (the same budget as inline pictures, 600,000 for those).
 */
export class MapAnswerError extends Error {}

/** The map questions of the forms linked to a layer, by question id (top level and non-repeating groups). */
export function mapQuestionTypes(forms: readonly unknown[]): Map<string, MapQuestionType> {
  const out = new Map<string, MapQuestionType>();
  const walk = (qs: unknown): void => {
    if (!Array.isArray(qs)) return;
    for (const raw of qs) {
      if (raw === null || typeof raw !== 'object') continue;
      const q = raw as { id?: unknown; type?: unknown; repeat?: unknown; children?: unknown };
      if (q.type === 'group') {
        // A repeat's answers live in its own related layer, where its own form lookup applies.
        if (!q.repeat) walk(q.children);
        continue;
      }
      if (typeof q.id === 'string' && typeof q.type === 'string' && isMapQuestionType(q.type)) out.set(q.id, q.type);
    }
  };
  for (const f of forms) walk((f as { questions?: unknown } | null)?.questions);
  return out;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The properties of one write with their map answers cleaned. `existing` is the record's stored properties on an
 * update. Returns the same object when there is nothing to clean. Throws MapAnswerError for an answer that is too big.
 */
export function cleanMapAnswers(
  types: ReadonlyMap<string, MapQuestionType>,
  properties: Record<string, unknown> | undefined,
  existing?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (properties === undefined || types.size === 0) return properties;
  let out: Record<string, unknown> | undefined;
  for (const [id, type] of types) {
    if (!(id in properties)) continue;
    const value = properties[id];
    if (value === null || value === undefined) continue;
    const stored = existing?.[id];
    // Unchanged from what the record holds (as it was stored): leave it be.
    if (stored !== undefined && same(value, stored)) continue;
    let next: unknown = value;
    if (isLegacyPointList(value)) {
      if ((value as unknown[]).length > MAX_GEOMETRY_VERTICES) {
        throw new MapAnswerError(`"${id}" can have at most ${MAX_GEOMETRY_VERTICES} points.`);
      }
    } else {
      next = normalizeMapAnswer(type, value);
    }
    if (!same(next, value)) {
      out ??= { ...properties };
      out[id] = next;
    }
  }
  const finalProps = out ?? properties;
  let chars = 0;
  for (const id of types.keys()) {
    // The record's stored answers count too, for those this write does not mention.
    const v = id in finalProps ? finalProps[id] : existing?.[id];
    chars += geometryChars(v);
  }
  if (chars > MAX_RECORD_GEOMETRY_CHARS) {
    throw new MapAnswerError('This record has more map detail than a phone can hold. Simplify a path or an area.');
  }
  return finalProps;
}

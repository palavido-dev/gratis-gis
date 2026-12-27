// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Helpers for showing a bound form inside the field app.
 *
 * A form can name one of its questions as its location
 * (`geometryQuestionId`), so it also works on its own at
 * /forms/respond. In the field app the map supplies the point, line
 * or area, so that question is a second, required way to say the same
 * thing. Worse, its answer (an object) used to land in the feature's
 * properties next to the real geometry (#767, #769).
 */
import { walkQuestions } from '@gratis-gis/form-schema';
import type { FormSchema, Question, Response } from '@gratis-gis/form-schema';

/**
 * The form without its location question, for the field app, where
 * the map supplies the geometry. Walks into groups. Returns the same
 * object when the form names no location question, so memoized
 * consumers keep their identity.
 */
export function withoutMapGeometryQuestion(form: FormSchema): FormSchema {
  const geometryId = form.geometryQuestionId;
  if (!geometryId) return form;
  function strip(qs: Question[]): Question[] {
    const out: Question[] = [];
    for (const q of qs) {
      if (q.id === geometryId) continue;
      out.push(q.type === 'group' ? { ...q, children: strip(q.children) } : q);
    }
    return out;
  }
  return { ...form, questions: strip(form.questions) };
}

/**
 * Whether the form has a photo question anywhere, groups included. Such a form
 * takes its photos there, so the record's own Photos section does not offer a
 * second place to add them (it still lists and deletes what the record has).
 */
export function formHasPhotoQuestion(form: FormSchema): boolean {
  for (const q of walkQuestions(form)) if (q.type === 'photo') return true;
  return false;
}

/**
 * The response without the form's location answer. The geometry is
 * saved from the map, not as an attribute, so a stray value under
 * that key (from a row saved before #769) does not travel on.
 */
export function withoutMapGeometryAnswer(form: FormSchema, response: Response): Response {
  const geometryId = form.geometryQuestionId;
  if (!geometryId || !(geometryId in response)) return response;
  const { [geometryId]: _drop, ...rest } = response;
  void _drop;
  return rest;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An ISO date or date-time ("2026-12-27", "2026-12-27T16:53:31.175Z"). */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
/** Key names that identify a row or its author rather than describe it. */
const ID_KEY_RE = /^_?(id|uuid|guid|oid|objectid|globalid|gid|fid|rowid|row_id)$/i;
const SYSTEM_KEY_RE = /^(created|updated|edited|submitted|modified|last_edited)(_|$)|(_by|_at|_on|_date|_time)$/i;

/**
 * A short label for a feature: the first non-empty user value that
 * says what the record is. Skips underscore-prefixed system keys,
 * values that are objects or arrays (a location or a list of photos
 * would read as "[object Object]", #767), UUIDs (a related row's
 * parent key is the same for every row), ISO dates and date-time
 * stamps, and fields that are ids or system bookkeeping (created or
 * submitted by or at), because a timestamp or id as the headline makes
 * two reports from the same minute look alike. When only such values
 * exist it falls back to the first of them, then to null, so the
 * caller can fall back to the row's id.
 */
export function pickRowTitle(properties: Record<string, unknown>): string | null {
  let fallback: string | null = null;
  for (const [k, v] of Object.entries(properties)) {
    if (k.startsWith('_')) continue;
    if (v === null || v === undefined || typeof v === 'object') continue;
    const s = typeof v === 'string' ? v.trim() : String(v);
    if (!s || UUID_RE.test(s)) continue;
    const short = s.length > 60 ? `${s.slice(0, 57)}...` : s;
    if (ISO_DATE_RE.test(s) || ID_KEY_RE.test(k) || SYSTEM_KEY_RE.test(k)) {
      fallback ??= short;
      continue;
    }
    return short;
  }
  return fallback;
}

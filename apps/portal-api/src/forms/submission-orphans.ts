// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { walkQuestions } from '@gratis-gis/form-schema';
import type { FormSchema } from '@gratis-gis/form-schema';

/**
 * Answers to questions that are no longer on the form.
 *
 * A response can be captured offline, then the form's author removes a
 * question before the response is sent. Cleaning the response against
 * the current form used to drop that answer without a trace. It is now
 * kept inside the stored response under RETAINED_KEY, where every
 * existing rule for a response applies to it unchanged: only people who
 * can already read the response see it, photos and files in it are
 * registered like any other attachment and kept by the orphaned-upload
 * check, and deleting the submission deletes it.
 *
 * The key is added by the server after cleaning. A request that sends
 * the same key itself has it treated as any other unknown key.
 */
export const RETAINED_KEY = '__retained';

/** Question ids a form once had and no longer has, kept on the form. */
export const RETIRED_IDS_KEY = 'retiredQuestionIds';
const MAX_RETIRED_IDS = 1000;

/** Limits for answers to keys the form never had. */
export const MAX_UNRECOGNIZED_KEYS = 20;
export const MAX_UNRECOGNIZED_BYTES = 16 * 1024;
const MAX_RETIRED_KEYS = 200;
/** Bytes of JSON kept for answers to removed questions, with room for real photos and long notes. */
export const MAX_REMOVED_BYTES = 256 * 1024;

/**
 * Throws when a form has a question whose id the server reserves. Run
 * on every form save, so the key the server writes kept answers under
 * can never also be a question's answer.
 */
export function assertNoReservedQuestionIds(data: unknown): void {
  if (!isPlainObject(data) || !Array.isArray(data.questions)) return;
  for (const q of walkQuestions(data as unknown as FormSchema)) {
    if (q.id === RETAINED_KEY) {
      throw new BadRequestException(
        `The question id "${RETAINED_KEY}" is reserved. Choose another id.`,
      );
    }
  }
}

/** A form being created or imported starts with no retired ids: the
 *  list is server state and a value sent by a client is not trusted. */
export function withoutRetiredIds<T>(data: T): T {
  if (!isPlainObject(data)) return data;
  return { ...data, [RETIRED_IDS_KEY]: [] } as T;
}

export interface RetainedAnswers {
  /** Answers to questions this form used to have, as sent. */
  removed?: Record<string, unknown>;
  /** Answers to keys the form never had, as plain text, within limits. */
  unrecognized?: Record<string, string>;
  /** True when a limit left something out or cut a value short. */
  cut?: boolean;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isBlank(v: unknown): boolean {
  return (
    v === null ||
    v === undefined ||
    v === '' ||
    (Array.isArray(v) && v.length === 0) ||
    (isPlainObject(v) && Object.keys(v).length === 0)
  );
}

/** The retired ids recorded on a form's data, as a set. */
export function readRetiredIds(data: unknown): Set<string> {
  const raw = isPlainObject(data) ? data[RETIRED_IDS_KEY] : undefined;
  return new Set(
    Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [],
  );
}

/**
 * The retired ids to store with a form being saved: the ones already
 * recorded, plus any question the previous version had and the new one
 * does not. Server state: whatever the client sent is ignored.
 */
export function nextRetiredIds(prevData: unknown, nextData: unknown): string[] {
  const out = readRetiredIds(prevData);
  const ids = (d: unknown): Set<string> => {
    const s = new Set<string>();
    if (isPlainObject(d) && Array.isArray(d.questions)) {
      for (const q of walkQuestions(d as unknown as FormSchema)) s.add(q.id);
    }
    return s;
  };
  const before = ids(prevData);
  const after = ids(nextData);
  for (const id of before) if (!after.has(id)) out.add(id);
  return [...out].slice(-MAX_RETIRED_IDS);
}

/**
 * Walk the response as sent and collect every key that matches no
 * question on the form, at the top level and inside repeat entries.
 * Answers hidden by a rule are not unknown keys and are not collected.
 */
export function collectRetainedAnswers(
  form: FormSchema,
  sent: Record<string, unknown>,
  retired: ReadonlySet<string>,
): RetainedAnswers | null {
  const known = new Set<string>();
  const repeatIds = new Set<string>();
  for (const q of walkQuestions(form)) {
    known.add(q.id);
    if (q.type === 'group' && q.repeat) repeatIds.add(q.id);
  }

  const found: Array<[path: string, id: string, value: unknown]> = [];
  const walk = (node: Record<string, unknown>, prefix: string): void => {
    for (const [key, value] of Object.entries(node)) {
      if (prefix === '' && key === RETAINED_KEY && !known.has(key)) {
        // Never trusted from a request, but still not dropped.
        if (!isBlank(value)) found.push([key, key, value]);
        continue;
      }
      if (known.has(key)) {
        if (repeatIds.has(key) && Array.isArray(value)) {
          value.forEach((inst, i) => {
            if (isPlainObject(inst)) walk(inst, `${prefix}${key}[${i}].`);
          });
        }
        continue;
      }
      if (!isBlank(value)) found.push([`${prefix}${key}`, key, value]);
    }
  };
  walk(sent, '');
  if (found.length === 0) return null;

  const out: RetainedAnswers = {};
  let cut = false;
  let removedCount = 0;
  let removedBytes = 0;
  let textKeys = 0;
  let bytes = 0;
  for (const [path, id, value] of found) {
    if (retired.has(id) && id !== RETAINED_KEY) {
      let size = 0;
      try {
        size = JSON.stringify(value)?.length ?? 0;
      } catch {
        size = MAX_REMOVED_BYTES;
      }
      if (removedCount >= MAX_RETIRED_KEYS || removedBytes + size > MAX_REMOVED_BYTES) {
        cut = true;
        continue;
      }
      (out.removed ??= {})[path] = value;
      removedCount += 1;
      removedBytes += size;
      continue;
    }
    if (textKeys >= MAX_UNRECOGNIZED_KEYS || bytes >= MAX_UNRECOGNIZED_BYTES) {
      cut = true;
      continue;
    }
    let text: string;
    try {
      text = typeof value === 'string' ? value : JSON.stringify(value);
    } catch {
      text = '';
    }
    const room = MAX_UNRECOGNIZED_BYTES - bytes;
    if (text.length > room) {
      text = text.slice(0, room);
      cut = true;
    }
    (out.unrecognized ??= {})[path.slice(0, 120)] = text;
    textKeys += 1;
    bytes += text.length;
  }
  if (cut) out.cut = true;
  return out;
}

/** Number of kept answers in a stored response, for display. */
export function retainedCount(response: unknown): number {
  const r = isPlainObject(response) ? response[RETAINED_KEY] : undefined;
  if (!isPlainObject(r)) return 0;
  const n = (o: unknown) => (isPlainObject(o) ? Object.keys(o).length : 0);
  return n(r.removed) + n(r.unrecognized);
}

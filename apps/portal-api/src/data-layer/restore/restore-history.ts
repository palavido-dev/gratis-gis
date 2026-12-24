// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time: what the mistaken edits changed. One function, used for
// every kind of record (edited or deleted), so the two paths cannot drift
// apart. Each mistaken version is compared with the version written just
// before it, so a good edit somebody made between two mistaken edits is not
// counted as part of the mistake.

import type { Version } from './restore-plan.js';

export type Mistakes = {
  /** Fields any mistaken version changed, compared with the version just before it. */
  fields: string[];
  /** Whether any mistaken version moved the shape. */
  geometryChanged: boolean;
  /** The last mistaken version that is not a delete: what the mistake left behind. */
  last: Version;
};

const has = (o: Record<string, unknown> | null, k: string): boolean =>
  o !== null && Object.prototype.hasOwnProperty.call(o, k);

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return (
    ka.length === kb.length &&
    ka.every((k) => k in (b as object) && sameJson((a as never)[k], (b as never)[k]))
  );
}

/**
 * `history` is the record's versions oldest first, starting with the version
 * just before the first mistaken edit (when there is one). `isMistaken` says
 * which of them the person is restoring. Null when no mistaken version is an
 * edit (a record the mistake only deleted).
 */
export function analyseMistakes(
  history: readonly Version[],
  isMistaken: (v: Version) => boolean,
): Mistakes | null {
  const fields = new Set<string>();
  let geometryChanged = false;
  let last: Version | null = null;
  for (let i = 0; i < history.length; i += 1) {
    const m = history[i]!;
    if (!isMistaken(m) || m.kind === 'delete') continue;
    last = m;
    const p = i > 0 ? history[i - 1]! : null;
    const before = p && p.kind !== 'delete' ? p.attrs : null;
    for (const k of new Set([...Object.keys(m.attrs ?? {}), ...Object.keys(before ?? {})])) {
      if (
        has(m.attrs, k) !== has(before, k) ||
        (has(m.attrs, k) && !sameJson(m.attrs![k], before![k]))
      )
        fields.add(k);
    }
    if (p && p.kind !== 'delete' && p.geometryKey !== m.geometryKey) geometryChanged = true;
  }
  return last ? { fields: [...fields].sort(), geometryChanged, last } : null;
}

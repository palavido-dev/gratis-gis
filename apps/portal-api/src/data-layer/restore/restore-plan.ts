// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time, the decisions. Pure functions: given three versions of
// a record (before the mistake, what the mistaken edits wrote, and now) they
// say what to write. Nothing here reads or writes the database, so every rule
// of design 14.1 to 14.2 can be tested on its own.

import type { RestoreKind } from './restore-diff.js';

export type Attrs = Record<string, unknown>;

/** One version of a record, as the restore reads it from the log. */
export type Version = {
  id: string;
  kind: 'create' | 'update' | 'delete' | 'derive' | 'observe';
  txTime: Date;
  authorSub: string | null;
  attrs: Attrs | null;
  /** The shape as GeoJSON, for writing. */
  geometry: unknown;
  /** The shape in a form that compares exactly (the hex of its binary form). */
  geometryKey: string | null;
};

export type RestoreMode = 'fields' | 'whole';

export type RestoreOptions = {
  mode: RestoreMode;
  /** Delete records the mistaken edits added. Off unless ticked. */
  removeAdded: boolean;
  /** Also act on records written to after the period (per field, as usual). */
  includeEditedAfter: boolean;
};

/** Why a record was left alone, or part of it. These are shown to the person. */
export const RESTORE_REASONS = {
  unknown_before: 'The history before this edit was not kept, so there is nothing to put back.',
  changed_since_review: 'It was edited after the list was made. Run the search again to see it.',
  restored_already: 'It was restored already by an earlier restore of this search.',
  undone:
    'It was changed by your undo of an earlier restore of this search. Run the search again to see it.',
  edited_after: 'Someone edited it after the period. Left alone.',
  edited_by_others: 'Someone else edited it as well, so it was left alone.',
  changed_again: 'Every field that was changed has been changed again since.',
  nothing_to_do: 'It already has the old values.',
  already_live: 'It is back already.',
  deleted_since: 'It was deleted afterwards. Left alone.',
  remove_added_off: 'Added records are not removed unless that is ticked.',
  has_related: 'It has related records now, so it was not removed.',
  fields_gone: 'The fields that were changed no longer fit the layer.',
  not_removable: 'It could not be removed.',
} as const;
export type RestoreReason = keyof typeof RESTORE_REASONS;

export type Decision =
  | { action: 'none'; reason: RestoreReason; left: string[]; leftBy: string | null }
  | {
      action: 'update';
      attrs: Attrs;
      geometry: unknown;
      /** Fields written back. */
      fields: string[];
      geometryWritten: boolean;
      /** Fields (or 'geometry') left because someone changed them again. */
      left: string[];
      leftBy: string | null;
      /** Fields dropped because the layer no longer has them or their type changed. */
      dropped: string[];
    }
  | {
      action: 'create';
      attrs: Attrs;
      geometry: unknown;
      /** Fields of the mistaken edits that were not taken out because somebody changed them since. */
      fields: string[];
      geometryWritten: boolean;
      left: string[];
      leftBy: string | null;
      dropped: string[];
    }
  | { action: 'delete' };

/** Exact comparison of two JSON values, key order ignored. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => k in (b as object) && sameValue((a as Attrs)[k], (b as Attrs)[k]));
}

const has = (o: Attrs | null, k: string): boolean =>
  o !== null && Object.prototype.hasOwnProperty.call(o, k);
/** Equal, where a missing field is not the same as an empty one. */
const sameField = (a: Attrs | null, b: Attrs | null, k: string): boolean =>
  has(a, k) === has(b, k) && (!has(a, k) || sameValue(a![k], b![k]));

/**
 * The three-way undo for the named fields.
 *
 * `base` holds the values to put back, `wrote` what the edit left, `now` what
 * the record holds today. A field is put back only if it still holds what the
 * edit left; if it already holds the old value nothing happens; if it holds
 * something else somebody changed it afterwards, and it is left.
 */
export function revertFields(args: {
  fields: readonly string[];
  base: Attrs | null;
  wrote: Attrs | null;
  now: Attrs | null;
}): { set: Attrs; unset: string[]; left: string[]; same: string[] } {
  const set: Attrs = {};
  const unset: string[] = [];
  const left: string[] = [];
  const same: string[] = [];
  for (const k of args.fields) {
    if (sameField(args.now, args.base, k)) same.push(k);
    else if (sameField(args.now, args.wrote, k)) {
      if (has(args.base, k)) set[k] = args.base![k];
      else unset.push(k);
    } else left.push(k);
  }
  return { set, unset, left, same };
}

/** Does the current layer accept this value for the field? */
export type FieldCheck = (field: string, value: unknown) => 'ok' | 'gone' | 'type';

export type DecideInput = {
  kind: RestoreKind;
  options: RestoreOptions;
  to: Date;
  /** The record's head when the search was built, and the mistaken edits' last version. */
  snapshotHead: string | null;
  lastObs: string;
  /** What the mistaken edits changed (see restore-history.ts); null when they only deleted it. */
  mistakes: { fields: readonly string[]; geometryChanged: boolean; last: Version } | null;
  /** The version just before the first mistaken edit (null when there was none). */
  before: Version | null;
  /** The version just before the delete, for a record the mistaken edits deleted. */
  beforeDelete: Version | null;
  /** Who wrote the version just before the delete, for the message. */
  beforeDeleteAuthorName: string | null;
  /** The head was written by an earlier restore of this same search. */
  headRestoredAlready: boolean;
  /** The head was written by the undo of an earlier restore of this same search. */
  headUndone: boolean;
  /** The record's head now. */
  head: Version | null;
  /** Somebody who is not a mistaken editor wrote a version after the first mistaken edit. */
  othersEdited: boolean;
  /** Who wrote the head, for the message. */
  headAuthorName: string | null;
  check: FieldCheck;
};

const none = (
  reason: RestoreReason,
  left: string[] = [],
  leftBy: string | null = null,
): Decision => ({
  action: 'none',
  reason,
  left,
  leftBy,
});

/** What to do with one record. */
export function decide(i: DecideInput): Decision {
  if (i.kind === 'unknown_before') return none('unknown_before');
  const head = i.head;
  if (!head) return none('changed_since_review');
  // The head guard: the person looked at the record as it was when the
  // search was built. If it moved on since, they have not seen what is there.
  if (head.id !== i.snapshotHead)
    return none(
      i.headRestoredAlready ? 'restored_already' : i.headUndone ? 'undone' : 'changed_since_review',
    );
  const editedAfter = head.id !== i.lastObs && head.txTime.getTime() > i.to.getTime();
  if (editedAfter && !i.options.includeEditedAfter) return none('edited_after');

  if (i.kind === 'deleted') {
    if (head.kind !== 'delete') return none('already_live');
    const now = i.beforeDelete ?? i.before;
    if (!now || now.kind === 'delete') return none('unknown_before');
    const wrote = i.mistakes?.last ?? null;
    const before = i.before;
    // The same three-way rule as for an edit: the record comes back as it was
    // just before the delete, with the mistaken edits made before the delete
    // taken out, and any good edit somebody made in between kept.
    if (!wrote || !before || before.kind === 'delete') {
      return {
        action: 'create',
        attrs: { ...(now.attrs ?? {}) },
        geometry: now.geometry,
        fields: [],
        geometryWritten: false,
        left: [],
        leftBy: null,
        dropped: [],
      };
    }
    const r = revertFields({
      fields: i.mistakes!.fields,
      base: before.attrs,
      wrote: wrote.attrs,
      now: now.attrs,
    });
    const dropped: string[] = [];
    const set: Attrs = {};
    for (const [k, v] of Object.entries(r.set)) {
      if (i.check(k, v) === 'ok') set[k] = v;
      else dropped.push(k);
    }
    const left = [...r.left];
    let geometry: unknown = now.geometry;
    let geometryWritten = false;
    if (i.mistakes!.geometryChanged) {
      if (now.geometryKey === before.geometryKey) {
        // already where it was
      } else if (now.geometryKey === wrote.geometryKey) {
        geometry = before.geometry;
        geometryWritten = true;
      } else left.push('geometry');
    }
    const attrs: Attrs = { ...(now.attrs ?? {}), ...set };
    for (const k of r.unset) delete attrs[k];
    return {
      action: 'create',
      attrs,
      geometry,
      fields: [...Object.keys(set), ...r.unset],
      geometryWritten,
      left,
      leftBy: left.length > 0 ? i.beforeDeleteAuthorName : null,
      dropped,
    };
  }

  if (i.kind === 'added') {
    if (!i.options.removeAdded) return none('remove_added_off');
    if (head.kind === 'delete') return none('deleted_since');
    // Only if nobody has written to it since the mistaken edits.
    if (head.id !== i.lastObs) return none('edited_by_others');
    return { action: 'delete' };
  }

  // changed, moved
  if (head.kind === 'delete') return none('deleted_since');
  const before = i.before;
  const last = i.mistakes?.last ?? null;
  if (!before || before.kind === 'delete' || !last) return none('unknown_before');

  if (i.options.mode === 'whole') {
    if (head.id !== i.lastObs || i.othersEdited) return none('edited_by_others');
    if (
      sameValue(head.attrs ?? {}, before.attrs ?? {}) &&
      head.geometryKey === before.geometryKey
    ) {
      return none('nothing_to_do');
    }
    return {
      action: 'update',
      attrs: { ...(before.attrs ?? {}) },
      geometry: before.geometry,
      fields: Object.keys({ ...(before.attrs ?? {}), ...(head.attrs ?? {}) }).filter(
        (k) => !sameField(before.attrs, head.attrs, k),
      ),
      geometryWritten: head.geometryKey !== before.geometryKey,
      left: [],
      leftBy: null,
      dropped: [],
    };
  }

  const r = revertFields({
    fields: i.mistakes!.fields,
    base: before.attrs,
    wrote: last.attrs,
    now: head.attrs,
  });
  // A field the layer no longer has, or whose type changed so the old value no longer fits, is not written.
  const dropped: string[] = [];
  const set: Attrs = {};
  for (const [k, v] of Object.entries(r.set)) {
    if (i.check(k, v) === 'ok') set[k] = v;
    else dropped.push(k);
  }
  const unset = r.unset;
  const left = [...r.left];
  let geometryWritten = false;
  let geometry: unknown = head.geometry;
  if (i.mistakes!.geometryChanged) {
    if (head.geometryKey === before.geometryKey) {
      // already where it was
    } else if (head.geometryKey === last.geometryKey) {
      geometry = before.geometry;
      geometryWritten = true;
    } else left.push('geometry');
  }
  const writes = Object.keys(set).length + unset.length + (geometryWritten ? 1 : 0);
  const leftBy = left.length > 0 ? i.headAuthorName : null;
  if (writes === 0) {
    if (left.length > 0) return none('changed_again', left, leftBy);
    if (dropped.length > 0) return none('fields_gone');
    return none('nothing_to_do');
  }
  const attrs: Attrs = { ...(head.attrs ?? {}), ...set };
  for (const k of unset) delete attrs[k];
  return {
    action: 'update',
    attrs,
    geometry,
    fields: [...Object.keys(set), ...unset],
    geometryWritten,
    left,
    leftBy,
    dropped,
  };
}

/** What undo does with a record the restore wrote. */
export type UndoInput = {
  action: 'update' | 'create' | 'delete';
  fields: readonly string[];
  geometry: boolean;
  writtenObs: string;
  /** The head before the restore wrote, and the version the restore wrote. */
  prev: Version | null;
  wrote: Version | null;
  head: Version | null;
  headAuthorName: string | null;
  check: FieldCheck;
};

export type UndoDecision =
  | {
      action: 'none';
      reason: 'edited_since' | 'history_gone' | 'already_live' | 'nothing_to_do';
      left: string[];
    }
  | { action: 'update'; attrs: Attrs; geometry: unknown; left: string[] }
  | { action: 'create'; attrs: Attrs; geometry: unknown }
  | { action: 'delete' };

export function decideUndo(u: UndoInput): UndoDecision {
  const head = u.head;
  if (u.action === 'create') {
    // A record the restore brought back is taken out again only if nobody has written to it since.
    if (!head || head.kind === 'delete')
      return { action: 'none', reason: 'nothing_to_do', left: [] };
    if (head.id !== u.writtenObs) return { action: 'none', reason: 'edited_since', left: [] };
    return { action: 'delete' };
  }
  if (u.action === 'delete') {
    if (!head || head.kind !== 'delete')
      return { action: 'none', reason: 'already_live', left: [] };
    if (head.id !== u.writtenObs) return { action: 'none', reason: 'edited_since', left: [] };
    if (!u.prev || u.prev.kind === 'delete')
      return { action: 'none', reason: 'history_gone', left: [] };
    return { action: 'create', attrs: { ...(u.prev.attrs ?? {}) }, geometry: u.prev.geometry };
  }
  // update: the same three-way rule, with the restore as the edit being undone.
  if (!head || head.kind === 'delete') return { action: 'none', reason: 'edited_since', left: [] };
  if (!u.prev || !u.wrote) return { action: 'none', reason: 'history_gone', left: [] };
  const r = revertFields({
    fields: u.fields,
    base: u.prev.attrs,
    wrote: u.wrote.attrs,
    now: head.attrs,
  });
  const set: Attrs = {};
  for (const [k, v] of Object.entries(r.set)) if (u.check(k, v) === 'ok') set[k] = v;
  const left = [...r.left];
  let geometry: unknown = head.geometry;
  let geometryWritten = false;
  if (u.geometry) {
    if (head.geometryKey === u.prev.geometryKey) {
      // already back
    } else if (head.geometryKey === u.wrote.geometryKey) {
      geometry = u.prev.geometry;
      geometryWritten = true;
    } else left.push('geometry');
  }
  if (Object.keys(set).length + r.unset.length + (geometryWritten ? 1 : 0) === 0) {
    return { action: 'none', reason: left.length > 0 ? 'edited_since' : 'nothing_to_do', left };
  }
  const attrs: Attrs = { ...(head.attrs ?? {}), ...set };
  for (const k of r.unset) delete attrs[k];
  return { action: 'update', attrs, geometry, left };
}

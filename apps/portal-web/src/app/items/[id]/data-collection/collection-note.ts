// SPDX-License-Identifier: AGPL-3.0-or-later
// No 'use client' here on purpose: the item page (a server component) calls
// collectionNoteOf. A function exported from a 'use client' module cannot be
// called on the server (scripts/check-client-boundary.mjs).
import { resolveCollectorAccess } from '@gratis-gis/shared-types';

/** The wording of the note under Share: what the people a collection is shared with can do through it. */
export interface CollectionNote {
  /** 'none' lends nothing; otherwise the phrase for what people can do. */
  what: 'none' | 'add' | 'addEdit' | 'addEditDelete' | 'addEditOwn' | 'addEditDeleteOwn';
  /** Where it applies: layers the map marks editable, or the layers the collection uses. */
  where: 'marked' | 'used' | 'forms';
}

export function collectionNoteOf(data: unknown): CollectionNote {
  const a = resolveCollectorAccess(data as { collectorAccess?: unknown } | null);
  const d = (data ?? {}) as { mapId?: unknown; layerMarks?: unknown };
  const hasMap = typeof d.mapId === 'string' && d.mapId.length > 0;
  const where = !hasMap ? 'forms' : d.layerMarks === 'map' ? 'marked' : 'used';
  const own = a.rows === 'own';
  const what = !a.canAdd
    ? 'none'
    : a.canDelete
      ? own
        ? 'addEditDeleteOwn'
        : 'addEditDelete'
      : a.canEdit
        ? own
          ? 'addEditOwn'
          : 'addEdit'
        : 'add';
  return { what, where };
}

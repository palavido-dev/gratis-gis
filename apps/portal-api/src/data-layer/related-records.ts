// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Related records on the server: checking a related-table record's
 * parent key, and validating the relationship settings on save.
 *
 * The relationship itself is read by `relatedLinkOf` /
 * `relatedChildLinks` in shared-types, so the API and the field apps
 * agree on which layer is whose parent.
 */
import {
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  RELATED_ERROR_CODES,
  RELATED_PARENT_DELETE_RULES,
  RELATED_RECORD_NAME_MAX,
  relatedLinkOf,
  type RelatableLayer,
} from '@gratis-gis/shared-types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Is `v` a parent key worth looking up? Global ids are UUIDs. */
export function isParentKey(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/**
 * One spelling for a parent key: trimmed, braces dropped and lowercase
 * when it is a GUID (ArcGIS sends `{ABC-...}`). Anything else is
 * returned as is, and the key check refuses it.
 */
export function normalizeParentKey(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const bare = v.trim().replace(/^\{(.*)\}$/, '$1');
  return UUID_RE.test(bare) ? bare.toLowerCase() : v;
}

/** Blank as a parent key: absent, null, or an empty / whitespace string. */
export function isBlankKey(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

export function parentRequiredError(prefix: string, recordName: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: 422,
    code: RELATED_ERROR_CODES.parentRequired,
    message: `${prefix}${recordName.charAt(0).toUpperCase()}${recordName.slice(1)} records have to belong to a feature. Add one from that feature.`,
  });
}

export function parentMissingError(
  prefix: string,
  parentId: unknown,
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: 422,
    code: RELATED_ERROR_CODES.parentMissing,
    message: `${prefix}The feature this record belongs to does not exist, or was deleted.`,
    parentId: typeof parentId === 'string' ? parentId : null,
  });
}

/** One related table that stands in the way of a parent delete. */
export interface RelatedCount {
  layerId: string;
  label: string;
  recordName: string;
  count: number;
  /** The table's rule. 'block' cannot be confirmed past. */
  onParentDelete: 'block' | 'delete';
  /**
   * Of `count`, how many the caller could not delete one by one
   * (another person's, outside their area or edit window, or a table
   * they cannot edit). Any refuses the delete. No ids are given.
   */
  othersCount?: number;
}

export function recordsExistError(counts: RelatedCount[]): ConflictException {
  const blocked = counts.filter((c) => c.onParentDelete === 'block');
  const others = counts.reduce((n, c) => n + (c.othersCount ?? 0), 0);
  const total = counts.reduce((n, c) => n + c.count, 0);
  const parts = counts.map((c) => `${c.count} ${c.label}`).join(', ');
  const message =
    blocked.length > 0
      ? `This feature has related records (${parts}). Delete them first.`
      : others > 0
        ? `This feature has related records (${parts}), and ${others} of them ${others === 1 ? 'is' : 'are'} not yours to delete. Ask the layer's owner to delete it.`
        : `Deleting this feature also deletes its ${total} related record${total === 1 ? '' : 's'} (${parts}). Confirm to delete them together.`;
  return new ConflictException({
    statusCode: 409,
    code: RELATED_ERROR_CODES.recordsExist,
    message,
    canConfirm: blocked.length === 0 && others === 0,
    related: counts,
  });
}

/**
 * Validate the relationship settings of every layer in a v3 data_layer
 * payload. Returns the input unchanged when nothing needs trimming;
 * throws 400 on a value the field apps could not use. Runs on every
 * data_layer save, next to the tile settings check.
 *
 * Only the new settings and the link's shape are checked. A layer
 * whose `parentFkColumn` was saved before any of this existed keeps
 * saving: refusing it would lock the owner out of their own schema.
 */
export function normalizeRelationSettingsInData(data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  const d = data as { version?: unknown; layers?: unknown };
  if (d.version !== 3 || !Array.isArray(d.layers)) return data;
  const layers = d.layers as Array<Record<string, unknown>>;
  const relatable = layers.filter(
    (l): l is Record<string, unknown> & RelatableLayer =>
      !!l && typeof l === 'object' && typeof l.id === 'string',
  );
  const RELATED_KEYS = ['recordName', 'onParentDelete', 'relatedSortField', 'relatedSummaryField'];
  let changed = false;
  const out = layers.map((l) => {
    if (!l || typeof l !== 'object') return l;
    const name = typeof l.label === 'string' ? l.label : String(l.id ?? '?');
    const hasSettings = RELATED_KEYS.some((k) => k in l);
    if (typeof l.parentLayerId === 'string' && l.parentLayerId.length > 0) {
      if (l.parentLayerId === l.id) {
        throw new BadRequestException(`${name}: a layer cannot be its own parent.`);
      }
      if (!relatable.some((p) => p.id === l.parentLayerId)) {
        throw new BadRequestException(`${name}: its parent layer is not part of this item.`);
      }
      if (typeof l.parentFkColumn !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(l.parentFkColumn)) {
        throw new BadRequestException(
          `${name}: a related table needs a key column name made of letters, digits and underscores.`,
        );
      }
    }
    if (!hasSettings) return l;
    const link = relatedLinkOf(relatable, String(l.id));
    if (!link) {
      // Settings on a layer that is not a related table do nothing;
      // drop them rather than keep values nobody can see.
      changed = true;
      const rest = { ...l };
      for (const k of RELATED_KEYS) delete rest[k];
      return rest;
    }
    const next: Record<string, unknown> = { ...l };
    if ('recordName' in l) {
      const v = l.recordName;
      if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) {
        delete next.recordName;
      } else if (typeof v !== 'string' || v.trim().length > RELATED_RECORD_NAME_MAX) {
        throw new BadRequestException(
          `${name}: the record name must be text of at most ${RELATED_RECORD_NAME_MAX} characters.`,
        );
      } else {
        next.recordName = v.trim();
      }
    }
    if ('onParentDelete' in l) {
      const v = l.onParentDelete;
      if (v === null || v === undefined) delete next.onParentDelete;
      else if (!RELATED_PARENT_DELETE_RULES.includes(v as never)) {
        throw new BadRequestException(
          `${name}: onParentDelete must be one of ${RELATED_PARENT_DELETE_RULES.join(', ')}.`,
        );
      }
    }
    const declared = new Set(
      Array.isArray(l.fields)
        ? (l.fields as Array<{ name?: unknown }>)
            .map((f) => (typeof f?.name === 'string' ? f.name : ''))
            .filter((n) => n.length > 0)
        : [],
    );
    for (const key of ['relatedSortField', 'relatedSummaryField'] as const) {
      if (!(key in l)) continue;
      const v = l[key];
      if (v === null || v === undefined || v === '') {
        delete next[key];
      } else if (typeof v !== 'string' || !declared.has(v)) {
        throw new BadRequestException(`${name}: ${key} must name one of this layer's fields.`);
      }
    }
    changed = true;
    return next;
  });
  // A cycle (A's parent is B, B's parent is A) would make a cascading
  // delete chase its own tail; refuse it at save time.
  for (const l of relatable) {
    const seen = new Set<string>([l.id]);
    let cur = relatedLinkOf(relatable, l.id);
    while (cur) {
      if (seen.has(cur.parentLayerId)) {
        throw new BadRequestException(
          `${typeof l.label === 'string' ? l.label : l.id}: related tables cannot form a loop.`,
        );
      }
      seen.add(cur.parentLayerId);
      cur = relatedLinkOf(relatable, cur.parentLayerId);
    }
  }
  return changed ? { ...(data as Record<string, unknown>), layers: out } : data;
}

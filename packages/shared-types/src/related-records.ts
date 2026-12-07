// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Related records: a parent feature with many child records.
 *
 * A related table is a sublayer of the same v3 data layer whose
 * `parentFkColumn` holds the parent feature's global id, and whose
 * `parentLayerId` names the parent sublayer. These helpers are the one
 * reading of that shape, shared by the server (key checks, delete
 * rules, the related summary) and the clients (which tables to offer
 * under a feature, and what to call their records).
 */
import type { RelatedParentDeleteRule } from './data-layer';

/** The fields of a sublayer these helpers read. */
export interface RelatableLayer {
  id: string;
  label?: string;
  geometryType?: string | null;
  parentLayerId?: string;
  parentFkColumn?: string;
  recordName?: string;
  onParentDelete?: RelatedParentDeleteRule | string;
  relatedSortField?: string;
  relatedSummaryField?: string;
}

/** How a related table links to its parent. */
export interface RelatedLink {
  /** The related (child) sublayer. */
  childLayerId: string;
  /** The parent sublayer. */
  parentLayerId: string;
  /** Column on the child holding the parent feature's global id. */
  fkColumn: string;
  /** What one child record is called (singular). */
  recordName: string;
  /** The child layer's own label (usually plural). */
  label: string;
  onParentDelete: RelatedParentDeleteRule;
  sortField?: string;
  summaryField?: string;
  /** The child has no geometry. */
  isTable: boolean;
}

export const RELATED_PARENT_DELETE_RULES: readonly RelatedParentDeleteRule[] = [
  'block',
  'delete',
  'keep',
];

/** Longest record name the API accepts. */
export const RELATED_RECORD_NAME_MAX = 60;

/** Same identifier rule the features API applies to `parentFk`. */
const KEY_COLUMN_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * The parent link of `layerId`, or null when it is not a related table.
 *
 * Older layers carry only `parentFkColumn`. With exactly one spatial
 * layer in the item the parent can only be that one; with several
 * there is no telling which, and guessing wrong writes orphans, so the
 * layer is treated as unlinked.
 */
export function relatedLinkOf<T extends RelatableLayer>(
  layers: readonly T[],
  layerId: string,
): RelatedLink | null {
  const layer = layers.find((l) => l.id === layerId);
  if (!layer) return null;
  const fk = layer.parentFkColumn;
  if (typeof fk !== 'string' || !KEY_COLUMN_RE.test(fk)) return null;
  let parentId: string | undefined;
  if (typeof layer.parentLayerId === 'string' && layer.parentLayerId.length > 0) {
    parentId = layer.parentLayerId;
  } else {
    const spatial = layers.filter((l) => l.geometryType !== null && l.geometryType !== undefined);
    if (spatial.length === 1) parentId = spatial[0]!.id;
  }
  if (!parentId || parentId === layer.id) return null;
  if (!layers.some((l) => l.id === parentId)) return null;
  const label = typeof layer.label === 'string' && layer.label.trim() ? layer.label.trim() : layer.id;
  return {
    childLayerId: layer.id,
    parentLayerId: parentId,
    fkColumn: fk,
    recordName: recordNameOf(layer),
    label,
    onParentDelete: parentDeleteRuleOf(layer),
    ...(nonEmpty(layer.relatedSortField) ? { sortField: layer.relatedSortField!.trim() } : {}),
    ...(nonEmpty(layer.relatedSummaryField)
      ? { summaryField: layer.relatedSummaryField!.trim() }
      : {}),
    isTable: layer.geometryType === null || layer.geometryType === undefined,
  };
}

/** Every related table whose parent is `parentLayerId`, in layer order. */
export function relatedChildLinks<T extends RelatableLayer>(
  layers: readonly T[],
  parentLayerId: string,
): RelatedLink[] {
  const out: RelatedLink[] = [];
  for (const l of layers) {
    if (l.id === parentLayerId) continue;
    const link = relatedLinkOf(layers, l.id);
    if (link && link.parentLayerId === parentLayerId) out.push(link);
  }
  return out;
}

/** What one record of a related table is called: `recordName`, else the label. */
export function recordNameOf(layer: Pick<RelatableLayer, 'id' | 'label' | 'recordName'>): string {
  if (nonEmpty(layer.recordName)) return layer.recordName!.trim();
  if (nonEmpty(layer.label)) return layer.label!.trim();
  return layer.id;
}

/**
 * The stored rule, or 'delete' when absent or unknown (Matt, Dec 6:
 * delete with a warning, the accepted workflow elsewhere). The warning
 * is the clients' job; the API refuses a cascading delete that does
 * not say `deleteRelated: true`, so an older client cannot cascade
 * without asking.
 */
export function parentDeleteRuleOf(
  layer: Pick<RelatableLayer, 'onParentDelete'>,
): RelatedParentDeleteRule {
  const v = layer.onParentDelete;
  return v === 'block' || v === 'keep' ? v : 'delete';
}

/**
 * Error codes the features API answers with (HTTP 422 for the first
 * two, 409 for the third). Clients branch on these, never on the text.
 */
export const RELATED_ERROR_CODES = {
  /** A related-table record was written without a parent key. */
  parentRequired: 'RELATED_PARENT_REQUIRED',
  /** The parent key names no live feature of the parent layer. */
  parentMissing: 'RELATED_PARENT_MISSING',
  /** A parent delete was refused: related records exist and either the
   *  rule is 'block' or the request did not confirm `deleteRelated`. */
  recordsExist: 'RELATED_RECORDS_EXIST',
} as const;

function nonEmpty(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Order related records newest first: by `field` when set, then by
 *  created time. Numbers compare as numbers, everything else as text
 *  (ISO dates sort correctly as text); blanks go last. Two values that
 *  both look like dates compare as moments, because offset values do not
 *  sort as text when they mix `Z` and `-05:00` or cross a daylight change. */
const DATE_SHAPED = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/;

export function compareRelatedNewestFirst(
  field: string | undefined,
): (a: { properties: Record<string, unknown> }, b: { properties: Record<string, unknown> }) => number {
  const cmp = (x: unknown, y: unknown): number => {
    const blankX = x === undefined || x === null || x === '';
    const blankY = y === undefined || y === null || y === '';
    if (blankX || blankY) return blankX === blankY ? 0 : blankX ? 1 : -1;
    if (typeof x === 'number' && typeof y === 'number') return y - x;
    const sx = String(x);
    const sy = String(y);
    if (DATE_SHAPED.test(sx) && DATE_SHAPED.test(sy)) {
      const tx = Date.parse(sx);
      const ty = Date.parse(sy);
      if (!Number.isNaN(tx) && !Number.isNaN(ty) && tx !== ty) return ty - tx;
    }
    return sx < sy ? 1 : sx > sy ? -1 : 0;
  };
  return (a, b) =>
    (field !== undefined ? cmp(a.properties[field], b.properties[field]) : 0) ||
    cmp(a.properties._created_at, b.properties._created_at);
}

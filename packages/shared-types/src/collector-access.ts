// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the people a data collection is shared with may do to records
 * through it, set by the collection's owner (like the editing options
 * of a Survey123 or Field Maps collection in ArcGIS Online).
 *
 * Stored on `DataCollectionData.collectorAccess`. The grant covers the
 * layers the collection writes to and their related tables. It applies
 * to a person who cannot edit the layer itself; someone who holds an
 * edit share on the layer keeps that share's rules.
 *
 *   - actions: 'add' (new records only), 'add-edit' (the default) or
 *     'add-edit-delete'
 *   - rows: 'all' (the default: field teams revisit and correct each
 *     other's records) or 'own' (only records the person collected)
 */
export type CollectorActions = 'add' | 'add-edit' | 'add-edit-delete';
export type CollectorRows = 'own' | 'all';

export interface CollectorAccessSetting {
  actions?: CollectorActions;
  rows?: CollectorRows;
}

export const COLLECTOR_ACTIONS: readonly CollectorActions[] = [
  'add',
  'add-edit',
  'add-edit-delete',
];
export const COLLECTOR_ROWS: readonly CollectorRows[] = ['own', 'all'];

export interface ResolvedCollectorAccess {
  canAdd: true;
  canEdit: boolean;
  canDelete: boolean;
  rows: CollectorRows;
}

/** True when `value` is an acceptable stored setting. */
export function isValidCollectorAccess(
  value: unknown,
): value is CollectorAccessSetting {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const o = value as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== 'actions' && k !== 'rows') return false;
  }
  if (
    o.actions !== undefined &&
    !(COLLECTOR_ACTIONS as readonly unknown[]).includes(o.actions)
  ) {
    return false;
  }
  if (
    o.rows !== undefined &&
    !(COLLECTOR_ROWS as readonly unknown[]).includes(o.rows)
  ) {
    return false;
  }
  return true;
}

/**
 * The effective setting. Anything absent or unreadable falls back to the
 * default (add and edit, everyone's records; no delete). A stored value
 * that cannot be read never loosens past the default.
 */
export function resolveCollectorAccess(
  data: { collectorAccess?: unknown } | null | undefined,
): ResolvedCollectorAccess {
  const raw = data?.collectorAccess;
  const s = isValidCollectorAccess(raw) ? raw : {};
  const actions = s.actions ?? 'add-edit';
  return {
    canAdd: true,
    canEdit: actions !== 'add',
    canDelete: actions === 'add-edit-delete',
    rows: s.rows ?? 'all',
  };
}

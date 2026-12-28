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
 *   - actions: 'none' (no grant: only people with edit access to the
 *     layer collect), 'add' (new records only), 'add-edit' or
 *     'add-edit-delete'. When the setting is absent the answer is 'none',
 *     so a collection that existed before this setting never gains
 *     access on upgrade. A collection created now is saved with
 *     `DEFAULT_COLLECTOR_ACCESS`; when `actions` is left out of a stored
 *     setting it reads as 'add-edit'.
 *   - rows: 'all' (the default: field teams revisit and correct each
 *     other's records) or 'own' (only records the person collected)
 */
export type CollectorActions = 'none' | 'add' | 'add-edit' | 'add-edit-delete';
export type CollectorRows = 'own' | 'all';

export interface CollectorAccessSetting {
  actions?: CollectorActions;
  rows?: CollectorRows;
}

/** What a newly created data collection is saved with. */
export const DEFAULT_COLLECTOR_ACCESS: Required<CollectorAccessSetting> = {
  actions: 'add-edit',
  rows: 'all',
};

export const COLLECTOR_ACTIONS: readonly CollectorActions[] = [
  'none',
  'add',
  'add-edit',
  'add-edit-delete',
];
export const COLLECTOR_ROWS: readonly CollectorRows[] = ['own', 'all'];

export interface ResolvedCollectorAccess {
  canAdd: boolean;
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
 * The effective setting. Absent, or a value that cannot be read, grants
 * nothing; an upgrade or a bad value never widens access.
 */
export function resolveCollectorAccess(
  data: { collectorAccess?: unknown } | null | undefined,
): ResolvedCollectorAccess {
  const raw = data?.collectorAccess;
  if (!isValidCollectorAccess(raw)) {
    return { canAdd: false, canEdit: false, canDelete: false, rows: 'all' };
  }
  const actions = raw.actions ?? 'add-edit';
  const s = raw;
  return {
    canAdd: actions !== 'none',
    // 'none' grants nothing at all: not even a later edit of what could never be added.
    canEdit: actions === 'add-edit' || actions === 'add-edit-delete',
    canDelete: actions === 'add-edit-delete',
    rows: s.rows ?? 'all',
  };
}

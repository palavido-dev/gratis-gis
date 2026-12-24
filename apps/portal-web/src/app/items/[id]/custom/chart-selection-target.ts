// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MapFilterOp } from '@gratis-gis/shared-types';

/**
 * The filter clause a chart bar publishes to another source (`selectionTarget`). A bar merges spellings that
 * differ in case or accents, so by default the clause matches them all the same way (equals-loose, #1931).
 * An author's own choice of operator is kept.
 */
export function targetSelectionClause(
  target: { field: string; op?: MapFilterOp | undefined },
  value: string | null,
): { field: string; op: MapFilterOp; value: string } {
  if (value === null) return { field: target.field, op: 'is-null', value: '' };
  return { field: target.field, op: target.op ?? 'equals-loose', value };
}

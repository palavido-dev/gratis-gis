// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureFieldType, MapFilterOp } from '@gratis-gis/shared-types';

/**
 * The filter clause a chart bar publishes to another source (`selectionTarget`).
 *
 * A bar over a text field merges spellings that differ in case or accents, so for a text target field the
 * clause matches them all the same way (equals-loose, #1931). A number, date or yes/no field keeps the exact
 * match: those never merge spellings, and a text comparison would miss on a live database (5.50 against 5.5,
 * a timestamp against its ISO form). When the target field's type is not known yet, the exact match is used,
 * which is what worked before. An author's own choice of operator is always kept.
 */
export function targetSelectionClause(
  target: { field: string; op?: MapFilterOp | undefined },
  value: string | null,
  targetFieldType?: FeatureFieldType | undefined,
): { field: string; op: MapFilterOp; value: string } {
  if (value === null) return { field: target.field, op: 'is-null', value: '' };
  return { field: target.field, op: target.op ?? (targetFieldType === 'string' ? 'equals-loose' : '=='), value };
}

/**
 * The clauses a bar publishes against its own source (a categorical bar, #1735). A text field matches every
 * spelling the bar merged. A number, date or yes/no field is left to the exact match, because a text
 * comparison misses on a live database (5.50 against 5.5). When the field's type is not known the loose
 * match stays, as before. No clauses means the plain field-and-value selection applies.
 */
export function ownSelectionClauses(
  field: string,
  value: string,
  fieldType?: FeatureFieldType | undefined,
): Array<{ field: string; op: MapFilterOp; value: string }> | undefined {
  if (fieldType !== undefined && fieldType !== 'string') return undefined;
  return [{ field, op: 'equals-loose', value }];
}

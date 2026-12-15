// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A form's own Submissions table (and its repeat-group tables): a
 * sublayer of a `form-paired` data layer that is frozen, so only the
 * layer's owner and admins can write to it directly.
 *
 * The form itself still writes to it, for anyone who may submit the
 * form. A data collection that collects into it must let its
 * collectors do the same: add records, nothing more. Editing and
 * deleting stay frozen.
 */
export function isFormSubmissionsTable(
  item: { tags?: string[] | null },
  layer: { editingEnabled?: unknown },
): boolean {
  return layer.editingEnabled === false && (item.tags ?? []).includes('form-paired');
}

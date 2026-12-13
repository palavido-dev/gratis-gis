// SPDX-License-Identifier: AGPL-3.0-or-later
/** Baseline access level applied to every Item. */
export type ItemAccess = 'private' | 'org' | 'public';

/** Permission an individual share row grants beyond the baseline. */
export type SharePermission = 'view' | 'edit' | 'admin';

/** Role a user holds within their Organization. */
export type OrgRole = 'viewer' | 'contributor' | 'admin' | 'guest';

/** Role a user holds within a specific Group. */
export type GroupRole = 'member' | 'admin';

/** Access level on a Group itself (who can find/see the group). */
export type GroupAccess = 'private' | 'org' | 'public';

/**
 * Item types whose "edit" and "admin" share tiers mean something.
 * An edit share lets the person add, change and delete the records of
 * a data layer (within the share's row and area limits). For every
 * other type a share is view or use only: changing an item's
 * configuration is the owner's and the org admins' call, so the
 * portal does not offer or accept an edit tier there.
 */
export function itemTypeTakesEditShare(type: string): boolean {
  return type === 'data_layer';
}

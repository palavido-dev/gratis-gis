// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Routes that still return a row of a locked table while the database
// sees an empty org (wrong-stamp.ts), each with the reason. An entry
// that stops leaking must be removed: the list only shrinks.
//
// Step 6 locked item, group, user and organization. Most routes that
// used to leak child rows now fail closed, because they look up the
// item first and the item is no longer visible. What is left is a
// child table the lock still does not cover, by decision.

export const WRONG_STAMP_ALLOW: Record<string, string> = {
  'GET /api/users/me/api-keys': 'reads api_key, a child of user, deferred (decision 9)',
};

// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Routes that still return a row of a locked table while the database
// sees an empty org (wrong-stamp.ts), each with the reason. An entry
// that stops leaking must be removed: the list only shrinks.
//
// Every entry here is a table the lock does not cover yet, by decision:
// feature rows (observation) stay outside the lock for good, and the
// child tables wait for decision 9. Step 6 (item, group, user) does not
// shorten this list by itself: the routes below also read child tables.

const OBSERVATION = 'reads feature rows (observation), which stay outside the lock (Nov 25 decision 12)';

export const WRONG_STAMP_ALLOW: Record<string, string> = {
  'GET /api/items/:id/layers/:layerId/delta': OBSERVATION,
  'GET /api/items/:id/layers/:layerId/features': OBSERVATION,
  'GET /api/items/:id/layers/:layerId/features-page': OBSERVATION,
  'GET /api/items/:id/layers/:layerId/features-search': OBSERVATION,
  'GET /api/items/:id/layers/:layerId/geojson': OBSERVATION,
  'GET /api/items/:id/layers/:layerId/tile/:z/:x/:y.mvt': OBSERVATION,
  'GET /api/ogc/collections/:id/items': OBSERVATION,
  'GET /api/items/:id/layers/:layerId/features/:fid/attachments':
    'reads feature_attachment, a child of item, deferred (decision 9)',
  'GET /api/items/:id/snapshots': 'reads item_data_snapshot, a child of item, deferred (decision 9)',
  'GET /api/items/:itemId/comments':
    'reads comment and comment_thread, children of item, deferred (decision 9)',
  'GET /api/items/:mapId/drawings':
    'reads the drawing out of the item table, which is locked in step 6',
  'GET /api/users/me/api-keys': 'reads api_key, a child of user, deferred (decision 9)',
};

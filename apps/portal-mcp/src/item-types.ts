// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Item types an agent may name. This is a copy of ITEM_TYPES in
 * packages/shared-types (the server's own list), kept here because the
 * MCP server ships and runs without the workspace's other packages.
 * item-types.spec.ts reads the shared-types source and fails when the
 * two differ, so a type added there cannot be missing here for long.
 */
export const ITEM_TYPES = [
  'map',
  'data_layer',
  'derived_layer',
  'arcgis_service',
  'form',
  'form_submission_collection',
  'web_app',
  'report_template',
  'dashboard',
  'file',
  'layer_package',
  'tool',
  'widget_package',
  'pick_list',
  'geo_boundary',
  'basemap',
  'wms_service',
  'wfs_service',
  'service',
  'folder',
  'editor',
  'data_collection',
  'geocoding_service',
  'tile_layer',
  'app_template',
  'theme',
  'print_template',
  'point_cloud',
  'script',
  'network',
] as const;

export type ItemType = (typeof ITEM_TYPES)[number];

/** Legacy protocol-specific service types; new content uses `service`. */
export const DEPRECATED_ITEM_TYPES: ReadonlySet<string> = new Set([
  'arcgis_service',
  'wms_service',
  'wfs_service',
]);

/** Shared description for every `type` argument. */
export const ITEM_TYPE_HELP =
  'Item type. Most common: data_layer (vector data with fields), map, form, ' +
  'web_app, dashboard, report_template. arcgis_service, wms_service and ' +
  'wfs_service are legacy; current connected services use `service`.';

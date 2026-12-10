// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ToolDef } from './registry.js';
import { getItem, listItems, searchCatalog } from './tool-items.js';
import { readLayerFeatures } from './tool-layers.js';
import { describeMap } from './tool-maps.js';
import { queryOsm } from './tool-osm.js';
import {
  aggregateFeatures,
  describeLayer,
  findFeatures,
  getFeature,
  queryFeatures,
} from './tool-query.js';
import { geocode, isochrone, whatsHere } from './tool-places.js';
import { listToolsForLayer } from './tool-recipes.js';
import { EDIT_TOOLS } from './tool-edit.js';
import { createDataLayerFromGeojson, runPortalTool, saveOsmQueryAsLayer, saveQueryAsLayer } from './tool-write.js';

/** Every tool the server can offer. Write tools are filtered by safety. */
export const ALL_TOOLS: readonly ToolDef[] = [
  listItems,
  getItem,
  describeLayer,
  queryFeatures,
  aggregateFeatures,
  findFeatures,
  getFeature,
  describeMap,
  readLayerFeatures,
  searchCatalog,
  queryOsm,
  geocode,
  isochrone,
  whatsHere,
  listToolsForLayer,
  runPortalTool,
  saveOsmQueryAsLayer,
  createDataLayerFromGeojson,
  saveQueryAsLayer,
  ...EDIT_TOOLS,
];

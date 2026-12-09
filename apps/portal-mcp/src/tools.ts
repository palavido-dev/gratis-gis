// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ToolDef } from './registry.js';
import { getItem, listItems, searchCatalog } from './tool-items.js';
import { readLayerFeatures } from './tool-layers.js';
import { queryOsm } from './tool-osm.js';
import { createDataLayerFromGeojson, runPortalTool } from './tool-write.js';

/** Every tool the server can offer. Write tools are filtered by safety. */
export const ALL_TOOLS: readonly ToolDef[] = [
  listItems,
  getItem,
  readLayerFeatures,
  searchCatalog,
  queryOsm,
  runPortalTool,
  createDataLayerFromGeojson,
];

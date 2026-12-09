// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from 'zod';
import { capFeatureCollection } from './geojson-layer.js';
import {
  READ_FEATURES_DEFAULT_LIMIT,
  buildReadLayerPath,
} from './item-paths.js';
import { READ_ONLY, defineTool } from './registry.js';
import { toUntrustedContent } from './results.js';

export const readLayerFeatures = defineTool({
  name: 'read_layer_features',
  calls: [
    'GET /api/items/:id/geojson',
    'GET /api/items/:id/layers/:l/geojson',
  ],
  title: 'Read raw layer features',
  description:
    'Read features from a data_layer item as a GeoJSON FeatureCollection, geometry included. ' +
    'Pass `layerKey` for multi-layer items (omit for legacy single-table items). Capped to ' +
    `\`limit\` features (default ${READ_FEATURES_DEFAULT_LIMIT}) so a large layer cannot ` +
    'exhaust the context; a trimmed result carries `truncated: true`. This reads the first ' +
    'rows with no filtering. To answer a question about the data, use describe_layer and then ' +
    'query_features or aggregate_features instead.',
  input: z.object({
    itemId: z.string().uuid().describe('data_layer item UUID.'),
    layerKey: z
      .string()
      .optional()
      .describe('Sub-layer key for multi-layer items. Omit for v1 / v2 single-table items.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .describe(`Cap on returned features. Defaults to ${READ_FEATURES_DEFAULT_LIMIT}.`),
  }),
  annotations: READ_ONLY,
  async run({ portal }, args) {
    const limit = args.limit ?? READ_FEATURES_DEFAULT_LIMIT;
    // The item-level route takes no limit (it returns up to the
    // server's own cap), so the result is trimmed here either way.
    const out = await portal.get(
      buildReadLayerPath({ itemId: args.itemId, layerKey: args.layerKey, limit }),
    );
    return toUntrustedContent(
      'gratisgis:read_layer_features',
      capFeatureCollection(out, limit),
    );
  },
});

// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The tools that change portal state. Both are hidden and refused
 * unless the operator sets GRATIS_MCP_ALLOW_WRITES=1 (safety.ts), and
 * portal-api refuses them for a read-only API key regardless.
 */
import { z } from 'zod';
import {
  APPEND_BATCH_SIZE,
  appendInBatches,
  buildV3LayerData,
  chunk,
  inferFields,
  inferGeometryType,
  toAppendFeatures,
  type GeoJsonFeatureInput,
} from './geojson-layer.js';
import {
  OSM_QUERY_MAX_CONDITIONS,
  OSM_QUERY_MAX_FEATURES,
  OSM_QUERY_MAX_PRESETS,
  clientRejectOsmQuery,
  type OsmQueryArgs,
} from './osm-query.js';
import { defineTool, type ToolContext } from './registry.js';
import { whereSchema, whereToParam } from './filter-schema.js';
import { bboxSchema } from './tool-items.js';
import { osmTagFilter } from './tool-osm.js';
import { toContent, toUntrustedContent, type ToolResult } from './results.js';
import { assertAccessAllowed, wrapUntrusted } from './safety.js';

function firstSublayerId(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const data = (item as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return undefined;
  const layers = (data as { layers?: unknown }).layers;
  if (!Array.isArray(layers) || layers.length === 0) return undefined;
  const first = layers[0];
  if (!first || typeof first !== 'object') return undefined;
  const id = (first as { id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
}

/** Rows a remote assistant may put in one new layer (matches the create door). */
const REMOTE_MAX_ROWS = 5000;

async function withUrl(portal: ToolContext['portal'], out: unknown): Promise<unknown> {
  const rec = (typeof out === 'object' && out !== null ? out : {}) as Record<string, unknown>;
  const itemId = typeof rec.itemId === 'string' ? rec.itemId : undefined;
  return { ...rec, ...(itemId ? { url: await portal.webUrl(`/items/${itemId}`) } : {}) };
}

export const runPortalTool = defineTool({
  name: 'run_tool',
  calls: [
    'POST /api/tools/:id/run',
  ],
  title: 'Run a portal tool',
  description:
    'Execute a portal Tool recipe (POST /api/tools/:id/run). Pass toolId and a parameters map ' +
    "matching the tool item's data.action.parameters. Use get_item with include=full first to " +
    'discover parameter names and kinds. Requires a non-read-only API key and ' +
    'GRATIS_MCP_ALLOW_WRITES=1. Returns { output: { kind, ... } }.',
  input: z.object({
    toolId: z.string().uuid().describe('Tool item UUID.'),
    parameters: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Keyed by recipe parameter name. Value shapes depend on the tool (feature source, ' +
          'distance in meters, OSM preset input, point lng/lat, text, and so on).',
      ),
  }),
  write: true,
  annotations: {
    readOnlyHint: false,
    // A recipe can overwrite or delete; the server cannot tell which.
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  async run({ portal }, args) {
    const out = await portal.post(`/api/tools/${args.toolId}/run`, {
      parameters: args.parameters ?? {},
    });
    return toUntrustedContent('gratisgis:run_tool', out);
  },
});

export const saveOsmQueryAsLayer = defineTool({
  name: 'save_osm_query_as_layer',
  calls: [
    'POST /api/osm/save-as-data-layer',
  ],
  remoteCalls: ['POST /api/assistant-create/layers/osm'],
  title: 'Save an OpenStreetMap query as a layer',
  description:
    'Run an OpenStreetMap query on the portal and save the result as a new private data layer in ' +
    'one step (POST /api/osm/save-as-data-layer), without sending any features through you. Use ' +
    'this instead of query_osm followed by create_data_layer_from_geojson. The query takes the ' +
    'same fields as query_osm (bbox is required, at most 1 square degree; presetIds or ' +
    'anchorPresetId + conditions; limit up to the query_osm cap). Refuses a query that matches ' +
    'nothing. Returns {itemId, layerId, inserted, truncated, url}. The layer is private to the ' +
    'caller and carries the OpenStreetMap (ODbL) credit in its description. Use dryRun first to ' +
    'check a query. On a remote connection the layer can be placed in a folder and shared with ' +
    "the person's own groups. Locally it requires a non-read-only API key and GRATIS_MCP_ALLOW_WRITES=1.",
  input: z.object({
    title: z.string().min(1).max(200).describe('Title of the new layer.'),
    description: z.string().max(3500).optional(),
    folderId: z
      .string()
      .uuid()
      .optional()
      .describe('Remote connections only. A folder the person owns to put the layer in. Default: their top level.'),
    shareWithGroups: z
      .array(z.string().uuid())
      .max(10)
      .optional()
      .describe(
        'Remote connections only. Group ids the person belongs to; the new layer is shared with them (view). ' +
          'Default: private. Organization-wide or public sharing is not possible here; the person does that in the portal.',
      ),
    dryRun: z
      .boolean()
      .optional()
      .describe('Remote connections only. Check the query and report what would be saved, saving nothing.'),
    requestId: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Remote connections only. Any unique text for this request; repeating it returns the same layer instead of making another.'),
    query: z.object({
      bbox: z
        .array(z.number())
        .length(4)
        .describe('Required WGS84 [west, south, east, north]. Max area 1 square degree.'),
      mode: z.enum(['presets', 'relational']).optional(),
      presetIds: z.array(z.string().min(1).max(120)).max(OSM_QUERY_MAX_PRESETS).optional(),
      tagFilters: z.array(osmTagFilter).max(20).optional(),
      anchorPresetId: z.string().min(1).max(120).optional(),
      conditions: z
        .array(
          z.object({
            presetId: z.string().min(1).max(120),
            distanceMeters: z.number().positive().max(50_000),
            tagFilters: z.array(osmTagFilter).max(10).optional(),
          }),
        )
        .max(OSM_QUERY_MAX_CONDITIONS)
        .optional(),
      negations: z
        .array(
          z.object({
            presetId: z.string().min(1).max(120),
            distanceMeters: z.number().positive().max(50_000),
          }),
        )
        .max(OSM_QUERY_MAX_CONDITIONS)
        .optional(),
      limit: z.number().int().min(1).max(OSM_QUERY_MAX_FEATURES).optional(),
    }),
  }),
  write: true,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  async run({ portal, safety }, args) {
    const q = args.query;
    const reject = clientRejectOsmQuery(q as unknown as OsmQueryArgs);
    if (reject) throw new Error(reject);
    // A remote assistant goes through the create door, which adds the
    // limits, provenance and audit; the local server keeps the plain route.
    const remote = safety.remote === true;
    const out = await portal.post(remote ? '/api/assistant-create/layers/osm' : '/api/osm/save-as-data-layer', {
      title: args.title,
      ...(args.description ? { description: args.description } : {}),
      query: q,
      ...(remote
        ? {
            ...(args.folderId ? { folderId: args.folderId } : {}),
            ...(args.shareWithGroups ? { shareWithGroups: args.shareWithGroups } : {}),
            ...(args.dryRun ? { dryRun: true } : {}),
            ...(args.requestId ? { requestId: args.requestId } : {}),
          }
        : {}),
    });
    const rec = (typeof out === 'object' && out !== null ? out : {}) as Record<string, unknown>;
    const itemId = typeof rec.itemId === 'string' ? rec.itemId : undefined;
    return toUntrustedContent('gratisgis:save_osm_query_as_layer', {
      ...rec,
      ...(itemId ? { url: await portal.webUrl(`/items/${itemId}`) } : {}),
    });
  },
});

const geoJsonFeature = z.object({
  type: z.literal('Feature').optional(),
  id: z.union([z.string(), z.number()]).optional(),
  geometry: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe('GeoJSON geometry object, or null for a row with no location.'),
  properties: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const createDataLayerFromGeojson = defineTool({
  name: 'create_data_layer_from_geojson',
  calls: [
    'GET /api/items/:id',
    'POST /api/items',
    'POST /api/items/:id/layers/:l/features',
  ],
  remoteCalls: ['POST /api/assistant-create/layers/geojson'],
  title: 'Create a data layer from GeoJSON',
  description:
    'Create a v3 data_layer from GeoJSON features (POST /api/items, then batched POST ' +
    '/api/items/:id/layers/:layerKey/features), or append into an existing itemId. Pass stable ' +
    'Feature.id UUIDs for feature-level idempotency. Requires a non-read-only API key and ' +
    'GRATIS_MCP_ALLOW_WRITES=1. At most 50,000 features, appended in batches of 5000, but every ' +
    'feature has to be sent as tool input, so keep it to small results. If a batch fails the ' +
    'result reports itemId and how much landed: resume by passing that itemId instead of ' +
    'creating a new item. Sharing wider than private needs the operator to allow it ' +
    '(GRATIS_MCP_MAX_ACCESS).',
  input: z.object({
    title: z.string().min(1).max(200).describe('Item title (required when creating).'),
    description: z.string().max(4000).optional(),
    access: z
      .enum(['private', 'org', 'public'])
      .optional()
      .describe(
        'Sharing tier. Defaults to private. org or public is refused unless the operator allows it.',
      ),
    tags: z.array(z.string().max(80)).max(50).optional(),
    itemId: z
      .string()
      .uuid()
      .optional()
      .describe('Existing data_layer to append into. If omitted, a new item is created.'),
    layerKey: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe('Sublayer id. Defaults to "default" on create, or the first sublayer when appending.'),
    folderId: z
      .string()
      .uuid()
      .optional()
      .describe('Remote connections only. A folder the person owns to put the layer in. Default: their top level.'),
    dryRun: z
      .boolean()
      .optional()
      .describe('Remote connections only. Check the rows and report what would be saved, saving nothing.'),
    requestId: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Remote connections only. Any unique text for this request; repeating it returns the same layer.'),
    features: z
      .array(geoJsonFeature)
      .min(1)
      .max(50_000)
      .describe('GeoJSON Feature objects (one geometry kind per layer).'),
    geometryType: z
      .enum(['point', 'line', 'polygon'])
      .nullable()
      .optional()
      .describe('Override the geometry type inferred from the features.'),
  }),
  write: true,
  annotations: {
    readOnlyHint: false,
    // Adds rows or an item; never changes or removes existing ones.
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async run({ portal, safety }, args): Promise<ToolResult> {
    if (safety.remote === true) {
      // A remote connection makes a NEW, private layer from up to 5,000 rows,
      // through the create door. It never appends to an existing layer.
      if (args.itemId) {
        throw new Error(
          'On this connection a layer can only be created new, not appended to. Omit itemId and send the rows in one call (up to 5000).',
        );
      }
      if (args.features.length > REMOTE_MAX_ROWS) {
        throw new Error(
          `At most ${REMOTE_MAX_ROWS} rows can be sent in one call on this connection. For more, ask the person to import the data in the portal.`,
        );
      }
      const out = await portal.post('/api/assistant-create/layers/geojson', {
        title: args.title,
        ...(args.description ? { description: args.description } : {}),
        features: args.features,
        ...(args.folderId ? { folderId: args.folderId } : {}),
        ...(args.dryRun ? { dryRun: true } : {}),
        ...(args.requestId ? { requestId: args.requestId } : {}),
      });
      return toUntrustedContent('gratisgis:create_data_layer_from_geojson', await withUrl(portal, out));
    }
    const features = args.features as GeoJsonFeatureInput[];
    const geometryType =
      args.geometryType !== undefined
        ? args.geometryType
        : inferGeometryType(features);
    const fields = inferFields(features);
    const appendPayload = toAppendFeatures(features);

    let itemId = args.itemId;
    let layerKey = args.layerKey;
    let created = false;

    if (itemId) {
      let existing: unknown;
      try {
        existing = await portal.get(`/api/items/${itemId}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('GratisGIS 404')) {
          throw new Error(
            `No data_layer with id ${itemId}. The public create API cannot mint a custom item UUID; omit itemId to create a new layer, or pass an existing id.`,
          );
        }
        throw err;
      }
      const type =
        existing && typeof existing === 'object'
          ? (existing as { type?: unknown }).type
          : undefined;
      if (type !== 'data_layer') {
        throw new Error(
          `Item ${itemId} has type ${String(type)}; create_data_layer_from_geojson only appends to data_layer items.`,
        );
      }
      if (!layerKey) layerKey = firstSublayerId(existing);
      if (!layerKey) {
        throw new Error(
          `Item ${itemId} has no sublayers; pass layerKey or recreate the item.`,
        );
      }
      // Appending into an already-public item publishes the new rows
      // just as surely as creating a public one.
      const existingAccess =
        existing && typeof existing === 'object'
          ? (existing as { access?: unknown }).access
          : undefined;
      assertAccessAllowed(
        typeof existingAccess === 'string' ? existingAccess : 'public',
        safety,
        `Item ${itemId}`,
      );
    } else {
      assertAccessAllowed(args.access, safety, 'The new layer');
      layerKey = layerKey ?? 'default';
      const data = buildV3LayerData({
        layerId: layerKey,
        label: args.title,
        geometryType,
        fields,
      });
      const createdItem = (await portal.post('/api/items', {
        type: 'data_layer',
        title: args.title,
        ...(args.description !== undefined ? { description: args.description } : {}),
        access: args.access ?? 'private',
        ...(args.tags !== undefined ? { tags: args.tags } : {}),
        data,
      })) as { id?: string };
      if (typeof createdItem?.id !== 'string') {
        throw new Error('Create item response missing id.');
      }
      itemId = createdItem.id;
      created = true;
    }

    const batches = chunk(appendPayload, APPEND_BATCH_SIZE);
    const finalItemId = itemId;
    const finalLayerKey = layerKey as string;
    const outcome = await appendInBatches(batches, (batch) =>
      portal.post(
        `/api/items/${finalItemId}/layers/${encodeURIComponent(finalLayerKey)}/features`,
        { features: batch },
      ),
    );

    const url = await portal.webUrl(`/items/${itemId}`);
    const summary = {
      itemId,
      ...(url ? { url } : {}),
      layerId: layerKey,
      created,
      inserted: outcome.inserted,
      deduplicated: outcome.deduplicated,
      batches: outcome.batches,
      batchesDone: outcome.batchesDone,
      featureCount: features.length,
    };
    if (outcome.failedBatch !== undefined) {
      const ours = toContent({
        ...summary,
        failedBatch: outcome.failedBatch,
        resume:
          `Batch ${outcome.failedBatch} of ${outcome.batches} failed. ` +
          `Call again with itemId ${itemId} and layerKey ${layerKey} to ` +
          'append into this item instead of creating another, sending ' +
          `features from index ${outcome.batchesDone * APPEND_BATCH_SIZE} ` +
          'onward. Features with UUID ids are deduplicated on retry; ' +
          'others would be inserted twice if resent.',
      });
      // The portal's error text goes in the envelope, apart from the
      // resume guidance this server wrote.
      return {
        content: [
          ...ours.content,
          { type: 'text', text: wrapUntrusted('gratisgis:error', { error: outcome.error }) },
        ],
        isError: true,
      };
    }
    return toContent(summary);
  },
});

export const saveQueryAsLayer = defineTool({
  name: 'save_query_as_layer',
  calls: [],
  remoteCalls: ['POST /api/assistant-create/layers/from-query'],
  title: 'Save query results as a new layer',
  description:
    'Copy the rows a filter selects from a layer the person can read into a NEW private layer of their ' +
    'own, in one step, without the rows passing through you (POST /api/assistant-create/layers/from-query). ' +
    'Use describe_layer first for field names, and query_features or aggregate_features to check the filter. ' +
    'The copy takes the same filter as query_features (where, q, bbox) and at most 5000 rows, with the ' +
    "person's own area limit and row scope applied. It is a snapshot: later changes to the original are not " +
    'reflected. Needs permission to download the source layer. The copy cannot be shared by an assistant; ' +
    'the person shares it from the portal. Use dryRun first to see how many rows would be copied. ' +
    'Returns {itemId, layerId, inserted, received, url}. Remote connections only.',
  input: z.object({
    title: z.string().min(1).max(200).describe('Title of the new layer.'),
    description: z.string().max(3000).optional(),
    itemId: z.string().uuid().describe('The data_layer to copy rows from.'),
    layerKey: z.string().min(1).max(200).describe('Layer key within the item (from describe_layer).'),
    where: whereSchema.optional(),
    q: z.string().max(200).optional().describe('Free text matched against every attribute value.'),
    bbox: bboxSchema.optional(),
    limit: z.number().int().min(1).max(5000).optional().describe('Most rows to copy. Default and maximum 5000.'),
    folderId: z.string().uuid().optional().describe('A folder the person owns. Default: their top level.'),
    dryRun: z.boolean().optional().describe('Report how many rows would be copied, saving nothing.'),
    requestId: z.string().min(1).max(100).optional().describe('Any unique text; repeating it returns the same layer.'),
  }),
  write: true,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async run({ portal, safety }, args) {
    if (safety.remote !== true) {
      throw new Error('save_query_as_layer is only available on a remote connection.');
    }
    const out = await portal.post('/api/assistant-create/layers/from-query', {
      title: args.title,
      ...(args.description ? { description: args.description } : {}),
      itemId: args.itemId,
      layerKey: args.layerKey,
      ...(args.where ? { where: JSON.parse(whereToParam(args.where)) as unknown } : {}),
      ...(args.q ? { q: args.q } : {}),
      ...(args.bbox ? { bbox: args.bbox } : {}),
      ...(args.limit ? { limit: args.limit } : {}),
      ...(args.folderId ? { folderId: args.folderId } : {}),
      ...(args.dryRun ? { dryRun: true } : {}),
      ...(args.requestId ? { requestId: args.requestId } : {}),
    });
    return toUntrustedContent('gratisgis:save_query_as_layer', await withUrl(portal, out));
  },
});

// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The tools that answer questions about a layer's data. Each is a thin
 * facade over one portal-api route, so the caller's own geo limit,
 * boundary clip and own-rows scope apply exactly as they do in the web
 * app. None of them reads the database or skips a guard.
 *
 *   describe_layer      GET items/:id, plus aggregate (live count)
 *   query_features      GET items/:id/layers/:key/features-page
 *   aggregate_features  GET items/:id/layers/:key/aggregate
 *   find_features       GET items/:id/layers/:key/features-search
 *   get_feature         GET items/:id/layers/:key/features-page?entityIds=
 *                       and .../features/:fid/related
 */
import { z } from 'zod';
import {
  whereFieldNames,
  whereSchema,
  whereToParam,
  unknownFieldError,
} from './filter-schema.js';
import {
  AUDIT_COLUMNS,
  SYNTHETIC_COLUMNS,
  itemUrl,
  layerPath,
  resolveLayer,
  type LayerField,
  type ResolvedLayer,
} from './layer-resolve.js';
import { READ_ONLY, defineTool, type ToolContext } from './registry.js';
import { toUntrustedContent } from './results.js';
import { bboxSchema } from './tool-items.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const itemId = z.string().uuid().describe('data_layer item UUID (from list_items).');
const layerKey = z
  .string()
  .optional()
  .describe('Layer key within the item (from describe_layer). Optional when the item has one layer.');
const at = z
  .string()
  .optional()
  .describe('Read the layer as it was at this instant, RFC 3339, e.g. 2026-03-01T00:00:00Z. Omit for now.');

const QUERY_DEFAULT_LIMIT = 50;
const QUERY_MAX_LIMIT = 500;
/** A single feature's geometry past this many characters is sent as its bbox. */
const GET_FEATURE_GEOMETRY_MAX_CHARS = 20_000;
/** Most characters of feature JSON one query_features answer carries. */
const QUERY_OUTPUT_BUDGET_CHARS = 100_000;
/** Row cap when whole geometries are requested. */
const QUERY_FULL_GEOMETRY_MAX_ROWS = 100;
const PICK_LIST_MAX_VALUES = 50;
const PICK_LIST_FETCH_MAX = 8;

/** Built-in columns features-page can sort by (the other audit columns are ignored by it). */
const SORTABLE_BUILTINS = ['_global_id', '_created_at', '_edited_at'];

/** Keep rows while the JSON stays within the budget. At least one row is kept. */
function fitBudget(rows: unknown[], budget: number): { kept: unknown[]; cut: boolean } {
  let used = 0;
  const kept: unknown[] = [];
  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (kept.length > 0 && used + size > budget) return { kept, cut: true };
    kept.push(row);
    used += size;
  }
  return { kept, cut: false };
}

function checkAt(value: string | undefined): void {
  if (value !== undefined && !Number.isFinite(new Date(value).getTime())) {
    throw new Error('at must be an RFC 3339 timestamp, e.g. 2026-03-01T00:00:00Z.');
  }
}

function fail(message: string | null): void {
  if (message) throw new Error(message);
}

// ---------------------------------------------------------------- describe_layer

function describeField(f: LayerField, pickLists: Map<string, unknown>): Rec {
  const out: Rec = { name: f.name, type: f.type };
  if (f.label && f.label !== f.name) out.label = f.label;
  if (f.nullable === false) out.required = true;
  const domain = isRec(f.domain) ? f.domain : undefined;
  if (domain?.type === 'coded-value' && Array.isArray(domain.values)) {
    out.pickList = pickListValues(domain.values);
  } else if (domain?.type === 'coded-value-ref') {
    const id = String(domain.pickListItemId);
    out.pickList = pickLists.get(id) ?? { pickListItemId: id, note: 'values not readable' };
  } else if (domain?.type === 'range') {
    out.range = { min: domain.min, max: domain.max };
  }
  const storage = isRec(f.storage) ? f.storage : undefined;
  if (storage?.maxLength) out.maxLength = storage.maxLength;
  if (storage?.numberKind === 'integer') out.integer = true;
  if (storage?.withTime) out.hasTimeOfDay = true;
  if (f.type === 'multi_select') out.multiValued = true;
  return out;
}

function pickListValues(values: unknown[]): Rec {
  const shown = values.slice(0, PICK_LIST_MAX_VALUES);
  return {
    values: shown,
    ...(values.length > shown.length ? { moreValues: values.length - shown.length } : {}),
  };
}

async function fetchPickLists(
  ctx: ToolContext,
  layer: ResolvedLayer['layer'],
): Promise<Map<string, unknown>> {
  const ids = [
    ...new Set(
      layer.fields.flatMap((f) =>
        isRec(f.domain) && f.domain.type === 'coded-value-ref'
          ? [String(f.domain.pickListItemId)]
          : [],
      ),
    ),
  ].slice(0, PICK_LIST_FETCH_MAX);
  const out = new Map<string, unknown>();
  await Promise.all(
    ids.map(async (id) => {
      try {
        const item = await ctx.portal.get(`/api/items/${id}`);
        const entries = isRec(item) && isRec(item.data) ? item.data.entries : undefined;
        if (Array.isArray(entries)) {
          out.set(
            id,
            pickListValues(
              entries.filter(isRec).map((e) => ({ code: e.code, label: e.label })),
            ),
          );
        }
      } catch {
        // Unreadable pick list: the field says so instead.
      }
    }),
  );
  return out;
}

async function liveCount(ctx: ToolContext, r: ResolvedLayer): Promise<number | undefined> {
  try {
    const out = await ctx.portal.get(`${layerPath(r)}/aggregate?agg=count`);
    const groups = isRec(out) && Array.isArray(out.groups) ? out.groups : [];
    const n = isRec(groups[0]) && isRec(groups[0].values) ? groups[0].values.count : undefined;
    return typeof n === 'number' ? n : undefined;
  } catch {
    return undefined;
  }
}

export const describeLayer = defineTool({
  name: 'describe_layer',
  calls: [
    'GET /api/items/:id',
    'GET /api/items/:id/layers/:l/aggregate',
  ],
  title: 'Describe a data layer',
  description:
    'Describe a data layer before querying it: geometry type, how many features the caller can see, ' +
    'extent, and every field with its type, label and allowed values (pick lists). Call this first ' +
    'so queries use real field names. Also lists the item\'s other layers and any related (child) ' +
    'tables. Needs the item id from list_items.',
  input: z.object({ itemId, layerKey }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    const r = await resolveLayer(ctx.portal, args.itemId, args.layerKey);
    const [pickLists, count, url] = await Promise.all([
      fetchPickLists(ctx, r.layer),
      liveCount(ctx, r),
      itemUrl(ctx.portal, r.itemId),
    ]);
    const l = r.layer;
    const children = r.layers
      .filter((c) => c.parentLayerId === l.id)
      .map((c) => ({
        layerKey: c.id,
        label: c.label,
        recordName: c.recordName,
        linkedBy: c.parentFkColumn,
      }));
    const parent = l.parentLayerId
      ? { layerKey: l.parentLayerId, linkedBy: l.parentFkColumn }
      : undefined;
    return toUntrustedContent('gratisgis:describe_layer', {
      itemId: r.itemId,
      title: r.item.title,
      url,
      layerKey: l.id,
      label: l.label,
      geometryType: l.geometryType ?? null,
      isTable: r.isTable,
      featureCount: count ?? l.featureCount ?? null,
      featureCountNote:
        count !== undefined
          ? 'Live count of what you can see (your sharing limits apply).'
          : 'Stored count; may be out of date or larger than what you can see.',
      extent: l.bbox ?? null,
      extentNote: 'WGS84 [west, south, east, north], when known.',
      history:
        'Every edit is kept. Pass `at` (RFC 3339) to query_features or aggregate_features to read the layer as it was.',
      editingEnabled: l.editingEnabled,
      attachmentsEnabled: l.attachmentsEnabled,
      fields: l.fields.map((f) => describeField(f, pickLists)),
      builtInColumns: `${SYNTHETIC_COLUMNS.join(', ')}: usable in sort and fields (not in filters).`,
      ...(parent ? { parentLayer: parent } : {}),
      ...(children.length > 0 ? { relatedTables: children } : {}),
      otherLayers: r.layers
        .filter((o) => o.id !== l.id && o.parentLayerId !== l.id)
        .map((o) => ({ layerKey: o.id, label: o.label })),
    });
  },
});

// ---------------------------------------------------------------- query_features

const geometryMode = z
  .enum(['none', 'centroid', 'bbox', 'full'])
  .optional()
  .describe(
    'none (default): attributes only. centroid: one point on each feature. bbox: its bounding ' +
      'box. full: the whole geometry (large for polygons: ask only when you need the shape).',
  );

function stripAuditColumns(features: unknown[]): unknown[] {
  return features.map((f) => {
    if (!isRec(f) || !isRec(f.properties)) return f;
    const properties = Object.fromEntries(
      Object.entries(f.properties).filter(([k]) => !AUDIT_COLUMNS.has(k)),
    );
    return { ...f, properties };
  });
}

export const queryFeatures = defineTool({
  name: 'query_features',
  calls: [
    'GET /api/items/:id',
    'GET /api/items/:id/layers/:l/features-page',
    'GET /api/items/:id/layers/:l/aggregate',
  ],
  title: 'Query features',
  description:
    'Fetch rows from a data layer, filtered and sorted, under the caller\'s own access limits. ' +
    `Returns at most \`limit\` rows (default ${QUERY_DEFAULT_LIMIT}, max ${QUERY_MAX_LIMIT}) as ` +
    '{features:[{id, properties, geometry?}], count, truncated, totalMatching?}. When truncated is true ' +
    'there are more: narrow the filter, or use aggregate_features to count or summarise instead ' +
    'of reading rows. Geometry is left out unless you ask for it. Use describe_layer first for field names.',
  input: z.object({
    itemId,
    layerKey,
    where: whereSchema.optional(),
    q: z
      .string()
      .max(200)
      .optional()
      .describe('Free text matched against every attribute value (case-insensitive substring).'),
    bbox: bboxSchema.optional().describe('Only features inside this WGS84 [west, south, east, north].'),
    sort: z.string().optional().describe('Field to sort by (a layer field, or _created_at / _edited_at).'),
    dir: z.enum(['asc', 'desc']).optional().describe('Sort direction. Default asc.'),
    fields: z
      .array(z.string())
      .max(100)
      .optional()
      .describe('Only return these fields (saves space). Default: all of the layer\'s fields.'),
    limit: z.number().int().min(1).max(QUERY_MAX_LIMIT).optional(),
    geometry: geometryMode,
    at,
  }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    checkAt(args.at);
    const r = await resolveLayer(ctx.portal, args.itemId, args.layerKey);
    if (args.where) fail(unknownFieldError(r.layer, whereFieldNames(args.where), 'where'));
    if (args.fields) fail(unknownFieldError(r.layer, args.fields, 'fields', true));
    if (args.sort && !SORTABLE_BUILTINS.includes(args.sort)) {
      fail(unknownFieldError(r.layer, [args.sort], 'sort'));
    }
    const notes: string[] = [];
    let limit = args.limit ?? QUERY_DEFAULT_LIMIT;
    if (args.geometry === 'full' && !r.isTable && limit > QUERY_FULL_GEOMETRY_MAX_ROWS) {
      limit = QUERY_FULL_GEOMETRY_MAX_ROWS;
      notes.push(
        `limit was lowered to ${QUERY_FULL_GEOMETRY_MAX_ROWS} because whole geometries are large; use geometry "centroid" or "bbox" for more rows.`,
      );
    }
    const params = new URLSearchParams({ limit: String(limit) });
    if (args.where) params.set('where', whereToParam(args.where));
    if (args.q) params.set('q', args.q);
    if (args.bbox) params.set('bbox', args.bbox.join(','));
    if (args.sort) params.set('sort', args.sort);
    if (args.dir) params.set('dir', args.dir);
    if (args.fields) params.set('fields', args.fields.join(','));
    if (args.at) params.set('at', args.at);
    const geometry = args.geometry ?? 'none';
    if (geometry !== 'none' && !r.isTable) params.set('geometry', geometry);

    const page = await ctx.portal.get(`${layerPath(r)}/features-page?${params.toString()}`);
    const p = isRec(page) ? page : {};
    const rows = Array.isArray(p.features) ? p.features : [];
    const shaped = args.fields ? rows : stripAuditColumns(rows);
    const { kept: features, cut } = fitBudget(shaped, QUERY_OUTPUT_BUDGET_CHARS);
    if (cut) {
      notes.push(
        `The answer was cut to ${features.length} rows to stay within ${QUERY_OUTPUT_BUDGET_CHARS} characters. ` +
          'Ask for fewer rows, fewer fields, or a smaller geometry mode, or page with a narrower filter.',
      );
    }
    const truncated = p.truncated === true || cut;

    let totalMatching: number | undefined;
    if (p.truncated === true && !args.q) {
      // One cheap count, so "50 of 8,000" is a number and not a guess.
      const agg = new URLSearchParams({ agg: 'count' });
      if (args.where) agg.set('where', whereToParam(args.where));
      if (args.bbox) agg.set('bbox', args.bbox.join(','));
      if (args.at) agg.set('at', args.at);
      try {
        const out = await ctx.portal.get(`${layerPath(r)}/aggregate?${agg.toString()}`);
        const g = isRec(out) && Array.isArray(out.groups) ? out.groups[0] : undefined;
        const n = isRec(g) && isRec(g.values) ? g.values.count : undefined;
        if (typeof n === 'number') totalMatching = n;
      } catch {
        // The page is still a correct answer without the total.
      }
    }
    return toUntrustedContent('gratisgis:query_features', {
      itemId: r.itemId,
      layerKey: r.layer.id,
      url: await itemUrl(ctx.portal, r.itemId),
      count: features.length,
      truncated,
      ...(totalMatching !== undefined ? { totalMatching } : {}),
      ...(notes.length > 0 || (truncated && totalMatching === undefined) || (geometry !== 'none' && r.isTable)
        ? {
            note: [
              ...notes,
              ...(truncated && totalMatching === undefined
                ? ['More rows match than were returned. Narrow the filter or use aggregate_features.']
                : []),
              ...(geometry !== 'none' && r.isTable ? ['This layer is a table with no geometry.'] : []),
            ].join(' '),
          }
        : {}),
      features,
    });
  },
});

// ---------------------------------------------------------------- aggregate_features

const AGG_OPS = [
  'count',
  'countDistinct',
  'countValues',
  'sum',
  'avg',
  'min',
  'max',
  'wavg',
  'area',
  'length',
] as const;
const FIELDLESS = new Set<string>(['count', 'area', 'length']);

export const aggregateSpec = z.object({
  op: z
    .enum(AGG_OPS)
    .describe(
      'count: rows. countDistinct: distinct values of field. countValues: rows with a number in field. ' +
        'sum, avg, min, max: of a numeric field. wavg: average of field weighted by weight. ' +
        'area (square metres) and length (metres): of the features\' shapes, no field.',
    ),
  field: z.string().optional().describe('Required except for count, area and length.'),
  weight: z.string().optional().describe('Weight field, for wavg only.'),
});

export function aggSpecString(a: z.infer<typeof aggregateSpec>): string {
  if (FIELDLESS.has(a.op)) {
    if (a.field) {
      throw new Error(`${a.op} takes no field (it measures the rows or their shape). Remove "field".`);
    }
    return a.op;
  }
  if (!a.field) throw new Error(`${a.op} needs a field.`);
  if (a.op === 'wavg') {
    if (!a.weight) throw new Error('wavg needs a weight field.');
    return `wavg:${a.field}:${a.weight}`;
  }
  return `${a.op}:${a.field}`;
}

const binSchema = z
  .object({
    field: z.string().describe('Numeric field to bin.'),
    mode: z.enum(['count', 'width', 'edges']),
    count: z.number().int().min(2).max(200).optional().describe('mode=count: number of equal bars.'),
    width: z.number().positive().optional().describe('mode=width: bar width in the field\'s unit.'),
    edges: z.array(z.number()).min(1).max(199).optional().describe('mode=edges: ascending thresholds.'),
  })
  .describe('Histogram: group a numeric field into ranges instead of one group per value.');

export const aggregateFeatures = defineTool({
  name: 'aggregate_features',
  calls: [
    'GET /api/items/:id',
    'GET /api/items/:id/layers/:l/aggregate',
  ],
  title: 'Count, sum or average features',
  description:
    'Answer "how many", "total", "average", "largest" and "by category" questions in one call, ' +
    'computed by the portal under the caller\'s own access limits (no rows are downloaded). ' +
    'Give one or more aggregates, optionally grouped by fields, filtered by where/bbox, and as of a past ' +
    'instant. Returns {groups:[{key:{field:value}, values:{"sum:acres":123}}], truncated}. ' +
    'Ungrouped gives a single group with an empty key. Example: aggregates [{op:"count"},{op:"sum",field:"acres"}], ' +
    'groupBy ["county"].',
  input: z.object({
    itemId,
    layerKey,
    aggregates: z.array(aggregateSpec).min(1).max(10),
    groupBy: z.array(z.string()).max(3).optional().describe('Group results by these fields.'),
    where: whereSchema.optional(),
    bbox: bboxSchema.optional().describe('Only features inside this WGS84 [west, south, east, north].'),
    bin: binSchema.optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe('Most groups to return (the biggest by the first aggregate). Default 100.'),
    at,
  }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    checkAt(args.at);
    const r = await resolveLayer(ctx.portal, args.itemId, args.layerKey);
    const specs = args.aggregates.map(aggSpecString);
    const named = [
      ...(args.groupBy ?? []),
      ...args.aggregates.flatMap((a) => [a.field, a.weight].filter((x): x is string => !!x)),
      ...(args.where ? whereFieldNames(args.where) : []),
      ...(args.bin ? [args.bin.field] : []),
    ];
    fail(unknownFieldError(r.layer, named, 'aggregate_features'));
    const params = new URLSearchParams();
    for (const s of specs) params.append('agg', s);
    if (args.groupBy?.length) params.set('groupBy', args.groupBy.join(','));
    if (args.where) params.set('where', whereToParam(args.where));
    if (args.bbox) params.set('bbox', args.bbox.join(','));
    if (args.at) params.set('at', args.at);
    params.set('limit', String(args.limit ?? 100));
    if (args.bin) {
      const { field, mode, count, width, edges } = args.bin;
      const bin =
        mode === 'count'
          ? { field, mode, count }
          : mode === 'width'
            ? { field, mode, width }
            : { field, mode, edges };
      params.set('bin', JSON.stringify(bin));
    }
    const out = await ctx.portal.get(`${layerPath(r)}/aggregate?${params.toString()}`);
    return toUntrustedContent('gratisgis:aggregate_features', {
      itemId: r.itemId,
      layerKey: r.layer.id,
      url: await itemUrl(ctx.portal, r.itemId),
      ...(isRec(out) ? out : { result: out }),
    });
  },
});

// ---------------------------------------------------------------- find_features

export const findFeatures = defineTool({
  name: 'find_features',
  calls: [
    'GET /api/items/:id',
    'GET /api/items/:id/layers/:l/features-search',
  ],
  title: 'Find features by text',
  description:
    'Find features anywhere in a layer by a piece of text (a name, address, parcel id), matched ' +
    'against attribute values. Returns {results:[{id, properties, point, bbox}], truncated} where ' +
    'point is [lng, lat] on the feature. Use for "find the Smith parcel"; use query_features to filter ' +
    'by field values and aggregate_features to count.',
  input: z.object({
    itemId,
    layerKey,
    text: z.string().min(1).max(200).describe('Text to look for (case-insensitive substring).'),
    fields: z
      .array(z.string())
      .max(20)
      .optional()
      .describe('Only match in these fields. Default: every attribute.'),
    limit: z.number().int().min(1).max(50).optional().describe('Default 10.'),
  }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    const r = await resolveLayer(ctx.portal, args.itemId, args.layerKey);
    if (args.fields) fail(unknownFieldError(r.layer, args.fields, 'fields'));
    const params = new URLSearchParams({ q: args.text, limit: String(args.limit ?? 10) });
    if (args.fields) params.set('fields', args.fields.join(','));
    const out = await ctx.portal.get(`${layerPath(r)}/features-search?${params.toString()}`);
    const o = isRec(out) ? out : {};
    const results = Array.isArray(o.results) ? o.results : [];
    return toUntrustedContent('gratisgis:find_features', {
      itemId: r.itemId,
      layerKey: r.layer.id,
      url: await itemUrl(ctx.portal, r.itemId),
      count: results.length,
      truncated: o.truncated === true,
      results: stripAuditColumns(results),
    });
  },
});

// ---------------------------------------------------------------- get_feature

export const getFeature = defineTool({
  name: 'get_feature',
  calls: [
    'GET /api/items/:id',
    'GET /api/items/:id/layers/:l/features-page',
    'GET /api/items/:id/layers/:l/features/:f/related',
  ],
  title: 'Get one feature',
  description:
    'Fetch one feature by id (the `id` from query_features or find_features): its attributes, ' +
    'geometry, and when asked, its related records (child tables such as visits or samples, with ' +
    'a count and the newest few). Geometry is returned in full unless it is large, in which case ' +
    'its bounding box is returned with a note.',
  input: z.object({
    itemId,
    layerKey,
    featureId: z.string().uuid().describe('Feature id.'),
    includeRelated: z
      .boolean()
      .optional()
      .describe('Also return related records from child tables. Default false.'),
    geometry: z
      .enum(['none', 'centroid', 'bbox', 'full'])
      .optional()
      .describe('Default: full, but a very large shape is replaced by its bounding box with a note. Pass full to always get the whole shape.'),
    at,
  }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    checkAt(args.at);
    const r = await resolveLayer(ctx.portal, args.itemId, args.layerKey);
    const mode = args.geometry ?? 'full';
    const read = async (m: string): Promise<Rec | undefined> => {
      const params = new URLSearchParams({ entityIds: args.featureId, limit: '1' });
      if (m !== 'none' && !r.isTable) params.set('geometry', m);
      if (args.at) params.set('at', args.at);
      const page = await ctx.portal.get(`${layerPath(r)}/features-page?${params.toString()}`);
      const rows = isRec(page) && Array.isArray(page.features) ? page.features : [];
      return isRec(rows[0]) ? rows[0] : undefined;
    };
    let feature = await read(mode);
    if (!feature) {
      throw new Error(
        `No feature ${args.featureId} on layer "${r.layer.id}". It may not exist, may have been deleted, ` +
          'or may be outside what you are allowed to see.',
      );
    }
    let geometryNote: string | undefined;
    if (
      args.geometry === undefined &&
      JSON.stringify(feature.geometry ?? null).length > GET_FEATURE_GEOMETRY_MAX_CHARS
    ) {
      feature = (await read('bbox')) ?? feature;
      geometryNote = 'The full geometry is large, so its bounding box is shown. Pass geometry "full" to get the whole shape.';
    }
    let related: unknown;
    if (args.includeRelated) {
      related = await ctx.portal.get(
        `${layerPath(r)}/features/${args.featureId}/related`,
      );
    }
    return toUntrustedContent('gratisgis:get_feature', {
      itemId: r.itemId,
      layerKey: r.layer.id,
      url: await itemUrl(ctx.portal, r.itemId),
      feature,
      ...(geometryNote ? { geometryNote } : {}),
      ...(related !== undefined ? { related } : {}),
    });
  },
});

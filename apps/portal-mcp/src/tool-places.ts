// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Place tools: find an address, draw a travel-time area, and ask what
 * is at a place across many layers. Thin facades over portal routes.
 */
import { z } from 'zod';
import { itemUrl } from './layer-resolve.js';
import { PortalHttpError } from './safety.js';
import { READ_ONLY, defineTool, type ToolContext } from './registry.js';
import { toUntrustedContent } from './results.js';
import { aggSpecString, aggregateSpec } from './tool-query.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const lon = z.number().min(-180).max(180).describe('Longitude in degrees (WGS84).');
const lat = z.number().min(-90).max(90).describe('Latitude in degrees (WGS84).');
const ROUTING_MODES = ['auto', 'bicycle', 'pedestrian'] as const;
const mode = z.enum(ROUTING_MODES).describe('auto (drive), bicycle or pedestrian (walk).');

// ---------------------------------------------------------------- geocode

export const geocode = defineTool({
  name: 'geocode',
  calls: [
    'GET /api/items',
    'GET /api/geocode/:id',
  ],
  title: 'Find an address or place',
  description:
    'Turn an address or place name into coordinates using the portal\'s own geocoder (a ' +
    'geocoding_service item). Returns {geocoder, candidates:[...]} as the portal gives them. ' +
    'With no geocoderItemId, the first geocoder the caller can read is used and the others are ' +
    'listed so you can switch. Pass bbox [west, south, east, north] to prefer one area. ' +
    'Candidates are text matches, so check the name before you trust the point.',
  input: z.object({
    text: z.string().min(1).max(300).describe('The address or place name.'),
    geocoderItemId: z
      .string()
      .uuid()
      .optional()
      .describe('A geocoding_service item. Find one with list_items type=geocoding_service.'),
    bbox: z
      .array(z.number())
      .length(4)
      .optional()
      .describe('Prefer matches inside this WGS84 [west, south, east, north].'),
    limit: z.number().int().min(1).max(20).optional().describe('Most candidates. Default 5.'),
  }),
  annotations: { ...READ_ONLY, openWorldHint: false },
  async run(ctx, args) {
    let geocoderId = args.geocoderItemId;
    let others: Array<{ id: unknown; title: unknown }> = [];
    if (!geocoderId) {
      const list = await ctx.portal.get('/api/items?type=geocoding_service&limit=20');
      const rows = (Array.isArray(list) ? list : []).filter(isRec);
      if (rows.length === 0) {
        throw new Error(
          'This portal has no geocoder the caller can read. An admin adds one as a geocoding_service item.',
        );
      }
      geocoderId = String(rows[0]!.id);
      others = rows.slice(1, 6).map((r) => ({ id: r.id, title: r.title }));
    }
    const p = new URLSearchParams({ text: args.text, limit: String(args.limit ?? 5) });
    if (args.bbox) p.set('bbox', args.bbox.join(','));
    const out = await ctx.portal.get(`/api/geocode/${geocoderId}?${p.toString()}`);
    return toUntrustedContent('gratisgis:geocode', {
      geocoder: { itemId: geocoderId, url: await itemUrl(ctx.portal, geocoderId) },
      ...(others.length ? { otherGeocoders: others } : {}),
      ...(isRec(out) ? out : { result: out }),
    });
  },
});

// ---------------------------------------------------------------- isochrone

interface Ring {
  minutes: number;
  geometry: unknown;
}

async function drawRings(
  ctx: ToolContext,
  a: { lon: number; lat: number; mode: (typeof ROUTING_MODES)[number]; minutes: number[] },
): Promise<{ rings: Ring[]; cached: unknown }> {
  const out = await ctx.portal.post('/api/routing/isochrone', {
    lon: a.lon,
    lat: a.lat,
    mode: a.mode,
    minutes: a.minutes,
  });
  const rec = isRec(out) ? out : {};
  const rings = (Array.isArray(rec.rings) ? rec.rings : []).filter(isRec) as unknown as Ring[];
  return { rings, cached: rec.cached };
}

export const isochrone = defineTool({
  name: 'isochrone',
  calls: [
    'POST /api/routing/isochrone',
  ],
  title: 'Draw a travel-time area',
  description:
    'Draw the area reachable from a point within 1 to 4 trip times (the portal\'s own routing ' +
    'engine; it may not be set up on every portal). Returns {rings:[{minutes, geometry}]} with ' +
    'each geometry as GeoJSON, smallest first. The start point must be within about 750 m of a ' +
    'road. Up to 60 minutes. To count what is inside the area, call whats_here with ' +
    'area kind "drive_time" instead of passing these shapes around.',
  input: z.object({
    lon,
    lat,
    mode,
    minutes: z
      .array(z.number().int().min(1).max(60))
      .min(1)
      .max(4)
      .describe('Trip times in whole minutes, 1 to 4 of them.'),
  }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    const { rings } = await drawRings(ctx, args);
    return toUntrustedContent('gratisgis:isochrone', {
      start: { lon: args.lon, lat: args.lat },
      mode: args.mode,
      rings,
    });
  },
});

// ---------------------------------------------------------------- whats_here

const WHATS_HERE_MAX_LAYERS = 40;
const WHATS_HERE_CONCURRENCY = 4;

async function inBatches<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

/** The portal's own sentence from an error body, or the error text. */
function portalMessage(e: unknown): string {
  const raw = e instanceof PortalHttpError ? e.body : e instanceof Error ? e.message : String(e);
  try {
    const j = JSON.parse(raw) as { message?: unknown };
    if (typeof j.message === 'string') return j.message;
    if (Array.isArray(j.message)) return j.message.join('; ');
  } catch {
    /* not JSON */
  }
  return raw.slice(0, 300);
}

const areaSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('point'),
    lon,
    lat,
    distanceMeters: z
      .number()
      .positive()
      .max(100_000)
      .describe('Radius around the point, in metres (up to 100,000).'),
  }),
  z.object({
    kind: z.literal('geometry'),
    geometry: z
      .record(z.string(), z.unknown())
      .describe('A GeoJSON geometry (Polygon, MultiPolygon, LineString, Point...), WGS84.'),
    distanceMeters: z
      .number()
      .min(0)
      .max(100_000)
      .optional()
      .describe('Optional buffer around the shape, in metres. Required for a point or line.'),
  }),
  z.object({
    kind: z.literal('drive_time'),
    lon,
    lat,
    mode,
    minutes: z.number().int().min(1).max(60).describe('Trip time in whole minutes.'),
  }),
]);

type Area = z.infer<typeof areaSchema>;

interface LayerRef {
  itemId: string;
  layerKey: string;
  title?: string;
}

/** The data layers a saved map draws, once each, in map order. */
function mapLayerRefs(item: Rec): LayerRef[] {
  const data = isRec(item.data) ? item.data : {};
  const seen = new Set<string>();
  const out: LayerRef[] = [];
  for (const l of Array.isArray(data.layers) ? data.layers : []) {
    if (!isRec(l) || !isRec(l.source) || l.source.kind !== 'data-layer') continue;
    const { itemId, layerKey } = l.source;
    if (typeof itemId !== 'string' || typeof layerKey !== 'string') continue;
    const key = `${itemId}|${layerKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ itemId, layerKey, ...(typeof l.title === 'string' ? { title: l.title } : {}) });
  }
  return out;
}

async function areaGeometry(
  ctx: ToolContext,
  area: Area,
): Promise<{ geometry: Rec; distanceMeters: number; description: Rec }> {
  if (area.kind === 'point') {
    return {
      geometry: { type: 'Point', coordinates: [area.lon, area.lat] },
      distanceMeters: area.distanceMeters,
      description: { kind: 'point', lon: area.lon, lat: area.lat, distanceMeters: area.distanceMeters },
    };
  }
  if (area.kind === 'geometry') {
    const type = area.geometry.type;
    const d = area.distanceMeters ?? 0;
    if ((type === 'Point' || type === 'MultiPoint' || type === 'LineString' || type === 'MultiLineString') && d <= 0) {
      throw new Error(`A ${String(type)} has no area. Set distanceMeters to buffer it.`);
    }
    return { geometry: area.geometry, distanceMeters: d, description: { kind: 'geometry', type, distanceMeters: d } };
  }
  const { rings } = await drawRings(ctx, { ...area, minutes: [area.minutes] });
  const ring = rings.find((r) => r.minutes === area.minutes) ?? rings[0];
  if (!ring || !isRec(ring.geometry)) {
    throw new Error('The routing engine returned no area for that point.');
  }
  return {
    geometry: ring.geometry,
    distanceMeters: 0,
    description: { kind: 'drive_time', lon: area.lon, lat: area.lat, mode: area.mode, minutes: area.minutes },
  };
}

export const whatsHere = defineTool({
  name: 'whats_here',
  calls: [
    'GET /api/items/:id',
    'POST /api/areas-of-interest',
    'POST /api/routing/isochrone',
    'GET /api/items/:id/layers/:l/aggregate',
  ],
  title: "What's here",
  description:
    'Summarise many layers for one place in a single call: for a point and radius, a shape, or a ' +
    'drive-time area, count (or sum, average, area, length) what each layer holds inside it. Give ' +
    'either mapItemId (every data layer the map draws) or layers [{itemId, layerKey}]. ' +
    'aggregates default to a count; the same list is run on every layer, so fields must exist on ' +
    'all of them (use count, area or length for a mixed set). Returns one entry per layer with ' +
    'values or the reason it could not be read. Each layer is read with the caller\'s own access ' +
    '(geographic limit, boundary clip, own-rows scope), also with a read-only API key. ' +
    'Example: {mapItemId, area:{kind:"point", lon, lat, distanceMeters:1609}}.',
  input: z.object({
    area: areaSchema,
    mapItemId: z.string().uuid().optional().describe('A map item: summarise the data layers it draws.'),
    layers: z
      .array(
        z.object({
          itemId: z.string().uuid(),
          layerKey: z.string().min(1).max(128),
        }),
      )
      .max(WHATS_HERE_MAX_LAYERS)
      .optional()
      .describe('Specific layers to summarise. Use this or mapItemId.'),
    aggregates: z
      .array(aggregateSpec)
      .min(1)
      .max(8)
      .optional()
      .describe('Defaults to [{op:"count"}].'),
  }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    if (!!args.mapItemId === !!args.layers?.length) {
      throw new Error('Give either mapItemId or layers, not both and not neither.');
    }
    let refs: LayerRef[];
    let mapInfo: Rec | undefined;
    if (args.mapItemId) {
      const item = await ctx.portal.get(`/api/items/${args.mapItemId}`);
      if (!isRec(item) || item.type !== 'map') {
        throw new Error(
          `Item ${args.mapItemId} is not a map. Pass layers [{itemId, layerKey}] to summarise data layers directly.`,
        );
      }
      const all = mapLayerRefs(item);
      if (all.length === 0) throw new Error('That map draws no data layers this tool can summarise.');
      refs = all.slice(0, WHATS_HERE_MAX_LAYERS);
      mapInfo = {
        itemId: args.mapItemId,
        title: item.title,
        url: await itemUrl(ctx.portal, args.mapItemId),
        layersInMap: all.length,
        ...(all.length > refs.length ? { skipped: all.length - refs.length } : {}),
      };
    } else {
      refs = args.layers!;
    }
    const aggs = (args.aggregates ?? [{ op: 'count' as const }]).map(aggSpecString);

    const { geometry, distanceMeters, description } = await areaGeometry(ctx, args.area);
    const registered = await ctx.portal.post('/api/areas-of-interest', { geometry, distanceMeters });
    if (!isRec(registered) || typeof registered.id !== 'string') {
      throw new Error('The portal did not accept that area.');
    }
    // One read per layer, as the caller. The batch route is public and
    // would read as an anonymous visitor under a read-only key; the
    // per-layer route runs as the real person whatever the key's mode.
    const layers = await inBatches(refs, WHATS_HERE_CONCURRENCY, async (r) => {
      const base = { itemId: r.itemId, layerKey: r.layerKey, ...(r.title ? { title: r.title } : {}) };
      const p = new URLSearchParams({ area: registered.id as string });
      for (const a of aggs) p.append('agg', a);
      try {
        const res = await ctx.portal.get(
          `/api/items/${r.itemId}/layers/${encodeURIComponent(r.layerKey)}/aggregate?${p.toString()}`,
        );
        const groups = isRec(res) && Array.isArray(res.groups) ? res.groups : [];
        const first = isRec(groups[0]) ? groups[0] : {};
        return { ...base, ok: true, values: first.values ?? {} };
      } catch (e) {
        const status = e instanceof PortalHttpError ? e.status : undefined;
        return { ...base, ok: false, error: portalMessage(e), ...(status ? { status } : {}) };
      }
    });
    return toUntrustedContent('gratisgis:whats_here', {
      area: {
        ...description,
        squareMeters: registered.squareMeters,
        bbox: registered.bbox,
      },
      ...(mapInfo ? { map: mapInfo } : {}),
      aggregates: aggs,
      layers,
    });
  },
});

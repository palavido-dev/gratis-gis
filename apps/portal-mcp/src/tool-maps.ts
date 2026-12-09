// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from 'zod';
import { itemUrl } from './layer-resolve.js';
import { READ_ONLY, defineTool, type ToolContext } from './registry.js';
import { toUntrustedContent } from './results.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const MAP_LAYERS_MAX = 100;
const SOURCE_TITLES_MAX = 20;

const SECRET_PARAM = /key|token|secret|sig|auth|password|credential/i;

/** A URL with any credential-looking query parameter removed. */
export function stripUrlSecrets(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_PARAM.test(k)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return raw.split('?')[0];
  }
}

/** What a map layer draws from, with nothing inline and no secrets. */
function describeSource(source: unknown): Rec {
  if (!isRec(source)) return { kind: 'unknown' };
  switch (source.kind) {
    case 'data-layer':
      return {
        kind: 'data-layer',
        itemId: source.itemId,
        layerKey: source.layerKey,
        ...(source.via ? { relatedTo: source.via } : {}),
      };
    case 'arcgis-rest':
      return { kind: 'arcgis-rest', url: stripUrlSecrets(source.url), layerId: source.layerId, sourceItemId: source.sourceItemId };
    case 'geojson-url':
      return { kind: 'geojson-url', url: stripUrlSecrets(source.url) };
    case 'geojson-inline':
      return { kind: 'geojson-inline', note: 'features stored in the map itself' };
    case 'postgis-live':
      return { kind: 'postgis-live', serviceItemId: source.serviceItemId, table: source.tableName };
    case 'point-cloud':
      return { kind: 'point-cloud', itemId: source.itemId };
    default:
      return { kind: String(source.kind) };
  }
}

function sourceItemId(source: Rec): string | undefined {
  const id = source.itemId ?? source.serviceItemId ?? source.sourceItemId;
  return typeof id === 'string' ? id : undefined;
}

async function titles(ctx: ToolContext, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all(
    [...new Set(ids)].slice(0, SOURCE_TITLES_MAX).map(async (id) => {
      try {
        const item = await ctx.portal.get(`/api/items/${id}`);
        if (isRec(item) && typeof item.title === 'string') out.set(id, item.title);
      } catch {
        // A source the caller cannot read stays untitled.
      }
    }),
  );
  return out;
}

export const describeMap = defineTool({
  name: 'describe_map',
  calls: [
    'GET /api/items/:id',
  ],
  title: 'Describe a map',
  description:
    'Summarise a saved map: its title, view, basemap, and each layer with its source (the ' +
    'data_layer item and layer key it draws, with that item\'s title), whether it is visible, and ' +
    'any filter applied. Use it to find which data layers a map is built from, then query those ' +
    'with describe_layer, query_features and aggregate_features. Much smaller than get_item with include=full.',
  input: z.object({ itemId: z.string().uuid().describe('map item UUID (from list_items type=map).') }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    const item = await ctx.portal.get(`/api/items/${args.itemId}`);
    if (!isRec(item)) throw new Error('The portal answered in an unexpected shape.');
    if (item.type !== 'map') {
      throw new Error(
        `Item ${args.itemId} is a ${String(item.type)}, not a map. ` +
          (item.type === 'data_layer' ? 'Use describe_layer.' : 'Use get_item.'),
      );
    }
    const data = isRec(item.data) ? item.data : {};
    const layers = (Array.isArray(data.layers) ? data.layers.filter(isRec) : []).slice(0, MAP_LAYERS_MAX);
    const names = await titles(ctx, [
      ...layers.flatMap((l) => (isRec(l.source) ? [sourceItemId(l.source)] : [])).filter((x): x is string => !!x),
      ...(typeof data.basemap === 'string' && data.basemap ? [data.basemap] : []),
    ]);
    const basemapId = typeof data.basemap === 'string' && data.basemap ? data.basemap : undefined;
    return toUntrustedContent('gratisgis:describe_map', {
      itemId: args.itemId,
      url: await itemUrl(ctx.portal, args.itemId),
      title: item.title,
      description: item.description,
      access: item.access,
      view: { center: data.center, zoom: data.zoom },
      basemap: basemapId ? { itemId: basemapId, title: names.get(basemapId) } : null,
      clipBoundaryId: data.clipBoundaryId,
      layerCount: Array.isArray(data.layers) ? data.layers.length : 0,
      layers: layers.map((l) => {
        const sid = isRec(l.source) ? sourceItemId(l.source) : undefined;
        return {
          id: l.id,
          title: l.title,
          visible: l.visible,
          opacity: l.opacity,
          groupId: l.groupId,
          geometry: l.legendGeometry,
          source: describeSource(l.source),
          sourceTitle: sid ? names.get(sid) : undefined,
          filter: l.filter ?? null,
          timeFilter: l.timeFilter,
        };
      }),
      drawingSets: Array.isArray(data.drawings) ? data.drawings.length : 0,
    });
  },
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from 'zod';
import { shapeItem } from './item-summary.js';
import { ITEM_TYPES, ITEM_TYPE_HELP } from './item-types.js';
import {
  LIST_ITEMS_DEFAULT_LIMIT,
  LIST_ITEMS_MAX_LIMIT,
  buildListItemsPath,
} from './item-paths.js';
import { READ_ONLY, defineTool } from './registry.js';
import { toUntrustedContent } from './results.js';
import {
  SEARCH_CATALOG_DEFAULT_LIMIT,
  SEARCH_CATALOG_MAX_BBOX_AREA_DEG2,
  SEARCH_CATALOG_MAX_LIMIT,
  buildSearchCatalogPath,
  clientRejectSearchCatalog,
  type SearchCatalogArgs,
} from './search-catalog.js';

const itemType = z.enum(ITEM_TYPES).describe(ITEM_TYPE_HELP);

export const bboxSchema = z
  .array(z.number())
  .length(4)
  .describe('WGS84 bounding box [west, south, east, north].');

export const listItems = defineTool({
  name: 'list_items',
  calls: [
    'GET /api/items',
  ],
  title: 'List portal items',
  description:
    'List items the caller can read in the GratisGIS portal (maps, data layers, forms, ' +
    'dashboards, and so on). Filter by type, free text, bounding box, or "mine". Returns ' +
    '{items, total, offset, nextOffset}: `total` is how many match, and `nextOffset` is the ' +
    'offset for the next page (null when this is the last). Use this to find the item id ' +
    'that the other tools need.',
  input: z.object({
    type: itemType.optional(),
    types: z
      .array(itemType)
      .max(8)
      .optional()
      .describe('Match any of several item types.'),
    query: z
      .string()
      .max(200)
      .optional()
      .describe('Free text matched against title, description and tags.'),
    bbox: bboxSchema
      .optional()
      .describe('Only items whose extent intersects this WGS84 [west, south, east, north].'),
    mine: z.boolean().optional().describe('Only items the caller owns.'),
    ownerId: z.string().uuid().optional().describe('Only items owned by this user id.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(LIST_ITEMS_MAX_LIMIT)
      .optional()
      .describe(`Page size. Defaults to ${LIST_ITEMS_DEFAULT_LIMIT}.`),
    offset: z
      .number()
      .int()
      .min(0)
      .max(100_000)
      .optional()
      .describe('Skip this many matches (paging). Defaults to 0.'),
  }),
  annotations: READ_ONLY,
  async run({ portal }, args) {
    const { body, headers } = await portal.getWithHeaders(buildListItemsPath(args));
    const rows = Array.isArray(body) ? body : [];
    const items = await Promise.all(
      rows.map(async (row: unknown) => {
        const id = (row as { id?: unknown } | null)?.id;
        const url = typeof id === 'string' ? await portal.webUrl(`/items/${id}`) : undefined;
        return url && typeof row === 'object' && row ? { ...row, url } : row;
      }),
    );
    const totalHeader = Number.parseInt(headers.get('x-total-count') ?? '', 10);
    const total = Number.isFinite(totalHeader) ? totalHeader : items.length;
    const offset = args.offset ?? 0;
    const next = offset + items.length;
    return toUntrustedContent('gratisgis:list_items', {
      items,
      total,
      offset,
      nextOffset: items.length > 0 && next < total ? next : null,
    });
  },
});

export const getItem = defineTool({
  name: 'get_item',
  calls: [
    'GET /api/items/:id',
  ],
  title: 'Get one portal item',
  description:
    'Fetch metadata for one item by id: type, owner, sharing, description, tags. By default the ' +
    'type-specific `data` blob is replaced by a short outline (`dataSummary`); pass ' +
    'include="full" for the raw blob (large ones are trimmed to the outline with a note). ' +
    'For a data layer prefer describe_layer; for a map, describe_map.',
  input: z.object({
    id: z.string().uuid().describe('Item UUID.'),
    include: z
      .enum(['summary', 'full'])
      .optional()
      .describe('summary (default) or full.'),
  }),
  annotations: READ_ONLY,
  async run({ portal }, args) {
    const out = await portal.get(`/api/items/${args.id}`);
    const url = await portal.webUrl(`/items/${args.id}`);
    const shaped = shapeItem(out, args.include ?? 'summary');
    return toUntrustedContent(
      'gratisgis:get_item',
      url && typeof shaped === 'object' && shaped ? { ...shaped, url } : shaped,
    );
  },
});

export const searchCatalog = defineTool({
  name: 'search_catalog',
  calls: [
    'GET /api/public/ogc/collections/:c/items',
  ],
  title: 'Search the public catalog',
  description:
    'Search the portal public OGC API Records catalog ' +
    '(GET /api/public/ogc/collections/catalog/items). Returns only ' +
    'public data layers published as open data, as an OGC Records FeatureCollection (title, type, tags, links, optional ' +
    `bbox). Filter with q (free text), type, and optional WGS84 bbox. Limit default ` +
    `${SEARCH_CATALOG_DEFAULT_LIMIT}, max ${SEARCH_CATALOG_MAX_LIMIT}; bbox area at most ` +
    `${SEARCH_CATALOG_MAX_BBOX_AREA_DEG2} square degrees. Needs no credential. Private and ` +
    'org items are not returned: use list_items for those.',
  input: z.object({
    q: z.string().max(200).optional().describe('Free text against public item title, description and tags.'),
    type: itemType.optional(),
    bbox: bboxSchema
      .optional()
      .describe(
        `Optional WGS84 [west, south, east, north]. Max area ${SEARCH_CATALOG_MAX_BBOX_AREA_DEG2} square degrees.`,
      ),
    limit: z.number().int().min(1).max(SEARCH_CATALOG_MAX_LIMIT).optional(),
    offset: z.number().int().min(0).max(100_000).optional(),
  }),
  annotations: READ_ONLY,
  async run({ portal }, args) {
    const a = args as SearchCatalogArgs;
    const reject = clientRejectSearchCatalog(a);
    if (reject) throw new Error(reject);
    const out = await portal.getPublic(buildSearchCatalogPath(a));
    return toUntrustedContent('gratisgis:search_catalog', out);
  },
});

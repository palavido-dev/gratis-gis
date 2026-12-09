// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every route a remote assistant tool calls must be one an assistant
// may reach: a GET marked @McpReadable(), a GET that is @Public() (it
// answers as signed out, which is what a public catalog tool wants), or
// a POST that is @Public() and so takes no credential at all. A tool that calls an unmarked
// route fails only when someone uses it, so this fails the build
// instead. Adding a tool forces an entry here.

import { AppModule } from '../app.module.js';
import { discoverRoutes } from '../testing/isolation/route-discovery.js';

process.env.DATABASE_URL ??= 'postgresql://u:p@localhost:5432/db?schema=public';

/** What each remote tool asks the portal for, as `METHOD /api/path`. */
const TOOL_ROUTES: Record<string, string[]> = {
  list_items: ['GET /api/items'],
  get_item: ['GET /api/items/:id'],
  search_catalog: ['GET /api/public/ogc/collections/:collectionId/items'],
  read_layer_features: ['GET /api/items/:id/geojson', 'GET /api/items/:id/layers/:layerKey/geojson'],
  query_osm: ['GET /api/osm/query'],
  geocode: ['GET /api/items', 'GET /api/geocode/:id'],
  isochrone: ['POST /api/routing/isochrone'],
  whats_here: [
    'GET /api/items/:id',
    'POST /api/areas-of-interest',
    'GET /api/items/:id/layers/:layerKey/aggregate',
  ],
  describe_map: ['GET /api/items/:id'],
  describe_layer: ['GET /api/items/:id', 'GET /api/items/:id/layers/:layerKey/aggregate'],
  query_features: [
    'GET /api/items/:id/layers/:layerKey/features-page',
    'GET /api/items/:id/layers/:layerKey/aggregate',
  ],
  aggregate_features: ['GET /api/items/:id/layers/:layerKey/aggregate'],
  find_features: ['GET /api/items/:id/layers/:layerKey/features-search'],
  get_feature: [
    'GET /api/items/:id/layers/:layerKey/features-page',
    'GET /api/items/:id/layers/:layerKey/features/:featureId/related',
  ],
  list_tools_for_layer: ['GET /api/items', 'GET /api/items/:id'],
};

describe('routes the remote assistant tools call', () => {
  const routes = discoverRoutes(AppModule);
  // Parameter names differ between controllers; compare by shape.
  const shape = (key: string) => key.replace(/:[A-Za-z]+/g, ':p');
  const byShape = new Map(routes.map((r) => [shape(r.key), r]));

  it('lists every tool the remote endpoint offers, and only those', async () => {
    const mcp = await import('@gratis-gis/portal-mcp');
    const offered = mcp.describeTools(mcp.ALL_TOOLS, mcp.REMOTE_SAFETY).map((t) => t.name).sort();
    expect(Object.keys(TOOL_ROUTES).sort()).toEqual(offered);
  });

  it('only calls routes an assistant may reach', () => {
    const problems: string[] = [];
    for (const [tool, keys] of Object.entries(TOOL_ROUTES)) {
      for (const key of keys) {
        const route = byShape.get(shape(key));
        if (!route) {
          problems.push(`${tool}: ${key} is not a registered route`);
        } else if (route.method === 'GET' && !route.mcpReadable && !route.isPublic) {
          problems.push(`${tool}: ${key} is neither @McpReadable() nor @Public()`);
        } else if (route.method === 'POST' && (!route.isPublic || route.mcpReadable)) {
          problems.push(`${tool}: ${key} must be a @Public() POST that is not @McpReadable()`);
        } else if (route.method !== 'GET' && route.method !== 'POST') {
          problems.push(`${tool}: ${key} is not a GET or a public POST`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

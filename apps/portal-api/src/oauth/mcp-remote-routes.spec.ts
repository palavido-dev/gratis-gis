// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every route a remote assistant tool calls must be one an assistant
// may reach: a GET marked @McpReadable(), a GET that is @Public() (it
// answers as signed out, which is what a public catalog tool wants), or
// a POST that is @Public() and so takes no credential at all. A tool that calls an unmarked
// route fails only when someone uses it, so this fails the build
// instead. The routes come from each tool's own `calls` list, which the
// portal-mcp specs hold the tool to: a request outside it fails there.

import { AppModule } from '../app.module.js';
import { discoverRoutes } from '../testing/isolation/route-discovery.js';

process.env.DATABASE_URL ??= 'postgresql://u:p@localhost:5432/db?schema=public';

describe('routes the remote assistant tools call', () => {
  const routes = discoverRoutes(AppModule);
  // Parameter names differ between controllers; compare by shape.
  const shape = (key: string) => key.replace(/:[A-Za-z]+/g, ':p');
  const byShape = new Map<string, typeof routes>();
  for (const r of routes) byShape.set(shape(r.key), [...(byShape.get(shape(r.key)) ?? []), r]);

  it('gives every remote tool a list of the routes it calls', async () => {
    const mcp = await import('@gratis-gis/portal-mcp');
    const offered = new Set(mcp.describeTools(mcp.ALL_TOOLS, mcp.REMOTE_SAFETY).map((t) => t.name));
    const missing = mcp.ALL_TOOLS.filter((t) => offered.has(t.name) && !(t.calls && t.calls.length > 0)).map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it('only calls routes an assistant may reach', async () => {
    const mcp = await import('@gratis-gis/portal-mcp');
    const offered = new Set(mcp.describeTools(mcp.ALL_TOOLS, mcp.REMOTE_SAFETY).map((t) => t.name));
    const problems: string[] = [];
    for (const tool of mcp.ALL_TOOLS.filter((t) => offered.has(t.name))) {
      for (const key of tool.calls ?? []) {
        const matches = byShape.get(shape(key)) ?? [];
        if (matches.length === 0) problems.push(`${tool.name}: ${key} is not a registered route`);
        for (const route of matches) {
          if (route.method === 'GET' && !route.mcpReadable && !route.isPublic) {
            problems.push(`${tool.name}: ${route.key} is neither @McpReadable() nor @Public()`);
          } else if (route.method === 'POST' && (!route.isPublic || route.mcpReadable)) {
            problems.push(`${tool.name}: ${route.key} must be a @Public() POST that is not @McpReadable()`);
          } else if (route.method !== 'GET' && route.method !== 'POST') {
            problems.push(`${tool.name}: ${route.key} is not a GET or a public POST`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

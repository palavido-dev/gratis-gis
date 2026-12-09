#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GratisGIS MCP server, stdio entry point.
 *
 * Exposes a GratisGIS portal to Model Context Protocol clients
 * (Claude Desktop, Claude Code, Cursor) over the standard stdio
 * transport. The tools themselves live in the transport-free registry
 * (registry.ts and the tool-*.ts files); this file only reads the
 * environment, builds one portal client for the process, and connects
 * stdio.
 *
 * Auth: GRATIS_GIS_TOKEN should be a portal API key (`ggk_...`) minted
 * at Profile / API keys (#219). Session JWTs still work on the API but
 * expire quickly; we soft-detect them and point operators at API keys
 * instead. Read-only keys work for every read tool and are refused by
 * portal-api on write POSTs. `search_catalog` hits the public Records
 * mount and needs no token.
 *
 * Connectivity: GRATIS_GIS_BASE_URL points at the portal-api
 * deployment (default http://localhost:4000). GRATIS_GIS_WEB_URL, when
 * set, is the portal's web address used for the links in results; if
 * unset it is read from /api/portal-info.
 *
 * Writes: off unless GRATIS_MCP_ALLOW_WRITES=1 (see safety.ts).
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  TOKEN_SETUP_HINT,
  looksLikeJwt,
  looksLikePortalApiKey,
} from './auth-token.js';
import { SERVER_INSTRUCTIONS } from './instructions.js';
import { createPortalClient } from './portal-client.js';
import { parseSafetyConfig } from './safety.js';
import { createMcpServer } from './server.js';
import { ALL_TOOLS } from './tools.js';
import { readPackageVersion } from './version.js';

const VERSION = readPackageVersion();
const BASE_URL = (
  process.env.GRATIS_GIS_BASE_URL ?? 'http://localhost:4000'
).replace(/(?<!\/)\/+$/, '');
const TOKEN = process.env.GRATIS_GIS_TOKEN ?? '';

const MISSING_TOKEN_MESSAGE = [
  'GRATIS_GIS_TOKEN is not set.',
  TOKEN_SETUP_HINT,
  'Then:',
  '  export GRATIS_GIS_TOKEN=ggk_...',
  'Or configure it inside your MCP client (Claude Desktop, Cursor, etc.).',
].join('\n');

const JWT_TOKEN_MESSAGE = [
  'GRATIS_GIS_TOKEN looks like a session JWT, not a portal API key.',
  TOKEN_SETUP_HINT,
].join('\n');

if (!TOKEN) {
  // Warn, but do not exit. Exiting at import time means an MCP
  // client only ever sees "server disconnected" with no reason,
  // and it turns a missing optional env var into a hard failure
  // for anything that happens to spawn this process. The guard
  // lives in the portal client, so list_tools still answers and
  // every tool call returns a readable error instead.
  // eslint-disable-next-line no-console
  console.error(MISSING_TOKEN_MESSAGE);
} else if (looksLikeJwt(TOKEN) && !looksLikePortalApiKey(TOKEN)) {
  // eslint-disable-next-line no-console
  console.error(JWT_TOKEN_MESSAGE);
}

const SAFETY = parseSafetyConfig(process.env);
for (const w of SAFETY.warnings) {
  // eslint-disable-next-line no-console
  console.error(w);
}
// eslint-disable-next-line no-console
console.error(
  SAFETY.writesEnabled
    ? `gratis-gis-mcp: write tools enabled; new layers may be shared up to ${SAFETY.maxAccess}.`
    : 'gratis-gis-mcp: read-only (set GRATIS_MCP_ALLOW_WRITES=1 to enable write tools).',
);

async function main(): Promise<void> {
  const portal = createPortalClient({
    baseUrl: BASE_URL,
    token: TOKEN,
    userAgent: `gratis-gis-mcp/${VERSION}`,
    missingTokenMessage: MISSING_TOKEN_MESSAGE,
    webBaseUrl: process.env.GRATIS_GIS_WEB_URL,
  });
  const server = createMcpServer({
    name: 'gratis-gis-mcp',
    version: VERSION,
    instructions: SERVER_INSTRUCTIONS,
    tools: ALL_TOOLS,
    safety: SAFETY,
    context: () => ({ portal, safety: SAFETY }),
  });
  await server.connect(new StdioServerTransport());
  // eslint-disable-next-line no-console
  console.error(`gratis-gis-mcp ${VERSION} connected to ${BASE_URL}`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Fatal:', err);
  process.exit(1);
});

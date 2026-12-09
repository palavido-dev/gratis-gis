// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the remote endpoint in portal-api imports. The tools, schemas
 * and result shaping are the same ones the stdio server uses; this
 * file only picks what a host process needs and fixes the remote
 * policy: read-only, no write tools, whatever the environment says.
 */
import type { SafetyConfig } from './safety.js';

import { ALL_TOOLS as EVERY_TOOL } from './tools.js';
import type { ToolDef } from './registry.js';
import { describeLayer, queryFeatures, aggregateFeatures, findFeatures, getFeature } from './tool-query.js';

/**
 * Tools that need a POST to the portal (a routing calculation, a
 * registered area of interest). The remote endpoint reaches the portal
 * with GET-only credentials, so these stay stdio-only until a read
 * POST marker exists. A tool added later that needs POST must be listed.
 */
const NEEDS_POST: ReadonlySet<string> = new Set(['isochrone', 'whats_here']);

/** What the remote endpoint serves: the shared registry, minus the POST tools. */
export const ALL_TOOLS: readonly ToolDef[] = EVERY_TOOL.filter((t) => !NEEDS_POST.has(t.name));
/**
 * What the portal's own assistant may call in its first release: the
 * five tools that read one layer. Read only, nothing that needs POST.
 * Passed as `defs` to `callTool`, so a tool the model names that is not
 * on this list comes back as unknown.
 */
export const ASSISTANT_LAYER_TOOLS: readonly ToolDef[] = [
  describeLayer,
  queryFeatures,
  aggregateFeatures,
  findFeatures,
  getFeature,
];
export { callTool, describeTools } from './registry.js';
export type { ToolResult } from './results.js';
export { createMcpServer } from './server.js';
export { createPortalClient } from './portal-client.js';
export type { PortalClient } from './portal-client.js';
export { SERVER_INSTRUCTIONS } from './instructions.js';
export type { ToolDef, ToolContext } from './registry.js';

/** Remote assistants are read-only in v1. Write tools are hidden and refused. */
export const REMOTE_SAFETY: SafetyConfig = Object.freeze({
  writesEnabled: false,
  maxAccess: 'private',
  warnings: [],
}) as SafetyConfig;

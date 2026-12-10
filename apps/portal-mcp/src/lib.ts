// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the remote endpoint in portal-api imports. The tools, schemas
 * and result shaping are the same ones the stdio server uses; this
 * file only picks what a host process needs and fixes the remote
 * policy: read-only, no write tools, whatever the environment says.
 */
import { REMOTE_CREATE_TOOLS, REMOTE_EDIT_TOOLS, type SafetyConfig } from './safety.js';

export { ALL_TOOLS } from './tools.js';
import type { ToolDef } from './registry.js';
import { describeLayer, queryFeatures, aggregateFeatures, findFeatures, getFeature } from './tool-query.js';
import { listItems, getItem } from './tool-items.js';
import { describeMap } from './tool-maps.js';
import { readLayerFeatures } from './tool-layers.js';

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
/**
 * What the chat drawer may call: the layer tools plus reading the item
 * list, one item, a map's layers and a layer's rows. All are GET routes
 * an assistant credential may reach as the person. Left out on purpose:
 * geocode and query_osm (they send text to outside services, so they wait
 * for a per-org rate ceiling), search_catalog (public items only),
 * everything that needs POST, and every write tool.
 */
export const ASSISTANT_CHAT_TOOLS: readonly ToolDef[] = [
  ...ASSISTANT_LAYER_TOOLS,
  listItems,
  getItem,
  describeMap,
  readLayerFeatures,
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
  remote: true,
  writesEnabled: false,
  maxAccess: 'private',
  warnings: [],
}) as SafetyConfig;

/**
 * Remote policy for a connection that may create content: the create
 * tools, nothing else that writes. Chosen per request, only when the
 * grant has the create scope AND the org switch is on.
 */
export const REMOTE_CREATE_SAFETY: SafetyConfig = Object.freeze({
  remote: true,
  writesEnabled: true,
  writeAllow: REMOTE_CREATE_TOOLS,
  maxAccess: 'private',
  warnings: [],
}) as SafetyConfig;

/** Remote policy for a connection that may plan edits (and not create). */
export const REMOTE_EDIT_SAFETY: SafetyConfig = Object.freeze({
  remote: true,
  writesEnabled: true,
  writeAllow: REMOTE_EDIT_TOOLS,
  maxAccess: 'private',
  warnings: [],
}) as SafetyConfig;

/** Remote policy for a connection that may both create and plan edits. */
export const REMOTE_CREATE_EDIT_SAFETY: SafetyConfig = Object.freeze({
  remote: true,
  writesEnabled: true,
  writeAllow: new Set([...REMOTE_CREATE_TOOLS, ...REMOTE_EDIT_TOOLS]),
  maxAccess: 'private',
  warnings: [],
}) as SafetyConfig;

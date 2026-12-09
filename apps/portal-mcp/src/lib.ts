// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the remote endpoint in portal-api imports. The tools, schemas
 * and result shaping are the same ones the stdio server uses; this
 * file only picks what a host process needs and fixes the remote
 * policy: read-only, no write tools, whatever the environment says.
 */
import type { SafetyConfig } from './safety.js';

export { ALL_TOOLS } from './tools.js';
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

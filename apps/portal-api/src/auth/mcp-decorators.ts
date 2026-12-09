// SPDX-License-Identifier: AGPL-3.0-or-later
import { SetMetadata } from '@nestjs/common';

export const MCP_READABLE_KEY = 'mcpReadable';
export const MCP_CREDENTIAL_KEY = 'mcpCredential';

/**
 * Mark a read handler as one an assistant's tool may call (see
 * mcp-call-credential.ts). GET only. The handler must check the item
 * and the caller as it always does: the call runs as the person who
 * connected the assistant. Keep this list short, every handler marked
 * here is reachable from an assistant.
 */
export const McpReadable = () => SetMetadata(MCP_READABLE_KEY, true);

/**
 * Mark the one route that accepts an assistant's own access token
 * (`ggo_...`). Everywhere else that token is refused with 401.
 */
export const McpCredential = () => SetMetadata(MCP_CREDENTIAL_KEY, true);

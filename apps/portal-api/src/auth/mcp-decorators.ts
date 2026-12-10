// SPDX-License-Identifier: AGPL-3.0-or-later
import { SetMetadata } from '@nestjs/common';

export const MCP_READABLE_KEY = 'mcpReadable';
export const MCP_CREDENTIAL_KEY = 'mcpCredential';
export const MCP_CAPABILITY_KEY = 'mcpCapability';

/** What an assistant's per-call credential may do. `read` is GET on @McpReadable() handlers. */
export type McpCap = 'read' | 'create' | 'edit';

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

/**
 * Mark a handler as one an assistant may call to CREATE new content,
 * with a `create` call credential (POST only). Only the handlers of the
 * assistant-create controller carry it; the route table lists every one.
 * A handler that changes or deletes existing content must never carry
 * this. Other capabilities (editing) get their own marker and cap.
 */
export const McpCreatable = () => SetMetadata(MCP_CAPABILITY_KEY, 'create' satisfies McpCap);

/**
 * Mark a handler as one an assistant may call to PLAN an edit of existing
 * data, with an `edit` call credential (POST only). A plan writes nothing
 * to the data: a person approves it in the portal. Only the handlers of the
 * assistant-edit door controller carry it; the route table lists every one.
 * No handler that applies, approves, cancels or undoes may carry it.
 */
export const McpEditable = () => SetMetadata(MCP_CAPABILITY_KEY, 'edit' satisfies McpCap);

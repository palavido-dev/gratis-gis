// SPDX-License-Identifier: AGPL-3.0-or-later
import { wrapUntrusted } from './safety.js';

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/** For results this server wrote itself (ids, counts). Compact JSON:
 *  indentation is token cost with no meaning to a model. */
export function toContent(json: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(json) }] };
}

/** For results that carry portal or OSM content written by others. */
export function toUntrustedContent(source: string, json: unknown): ToolResult {
  return { content: [{ type: 'text', text: wrapUntrusted(source, json) }] };
}

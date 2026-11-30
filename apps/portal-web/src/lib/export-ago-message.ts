// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Render an ArcGIS-export server message in the reader's language (#958).
 *
 * The planner and runner store `{ code, params?, text }` (see
 * `apps/portal-api/src/export-ago/export-ago-msg.ts`). This is the one
 * place a code becomes text on the admin page. An unrecognised code, or
 * a plain English string from an older job, falls back to `text`.
 */

import type { Translator } from './i18n';

export interface ExportAgoMsg {
  code: string;
  params?: Record<string, string | number | boolean>;
  text: string;
}

type MsgInput = ExportAgoMsg | string | null | undefined;

function asMsg(input: MsgInput): ExportAgoMsg | null {
  if (input == null) return null;
  if (typeof input === 'string') return { code: 'legacy.text', params: { text: input }, text: input };
  if (typeof input.code === 'string' && typeof input.text === 'string') return input;
  return null;
}

function scalarParams(
  raw: Record<string, string | number | boolean> | undefined,
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'scope') continue;
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

/**
 * Translate `msg` through `adminExportAgo.msg.<code>`. Missing keys and
 * `legacy.text` use the stored English `text`. A `scope` param (layer or
 * "item / layer") is prefixed after translation; names stay as written.
 */
export function formatExportAgoMessage(t: Translator, input: MsgInput): string {
  const msg = asMsg(input);
  if (!msg) return '';
  if (msg.code === 'legacy.text') return msg.text || String(msg.params?.text ?? '');
  const key = `adminExportAgo.msg.${msg.code}`;
  const body = t(key, scalarParams(msg.params));
  // t() returns the key itself when no catalog entry exists.
  if (body === key) return msg.text;
  const scope = msg.params?.scope;
  if (typeof scope === 'string' && scope.length > 0) {
    // English fallback already baked scope into text; translated body does not.
    return `${scope}: ${body}`;
  }
  return body;
}

/** Translate a notSent item type, falling back to the raw type string. */
export function formatExportAgoItemType(t: Translator, type: string): string {
  const key = `adminExportAgo.itemType.${type}`;
  const label = t(key);
  return label === key ? type : label;
}

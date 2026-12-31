// SPDX-License-Identifier: AGPL-3.0-or-later
import { exportAgoMessageText } from '@gratis-gis/shared-types';

/**
 * Plan and run reports keep each message as a code, its values and the English sentence (#958).
 * A page loaded before that change (a tab left open through an update, or any page after a rollback)
 * puts these fields on screen as plain text, and an object there stops it drawing. So in a response the
 * old fields stay English text and the structured messages sit beside them:
 *
 *   notes: ['Sent before ...']          notesMessages: [{ code, params, text }]
 *   warnings, blockers                  warningsMessages, blockersMessages
 *   reason: 'Already sent ...'          reasonMessage: { code, text }
 *
 * A report saved before the change holds plain sentences already and passes through as it is.
 */
const LIST_KEYS = new Set(['notes', 'warnings', 'blockers']);
const ONE_KEYS = new Set(['reason']);

function isMessage(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { text?: unknown }).text === 'string'
  );
}

export function withEnglishText<T>(value: T): T {
  return walk(value) as T;
}

function walk(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(walk);
  if (typeof value !== 'object' || value === null || isMessage(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (LIST_KEYS.has(key) && Array.isArray(child) && child.some(isMessage)) {
      out[key] = child.map((m) => exportAgoMessageText(m as Parameters<typeof exportAgoMessageText>[0]));
      out[`${key}Messages`] = child;
    } else if (ONE_KEYS.has(key) && isMessage(child)) {
      out[key] = (child as { text: string }).text;
      out[`${key}Message`] = child;
    } else {
      out[key] = walk(child);
    }
  }
  return out;
}

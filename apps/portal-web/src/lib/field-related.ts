// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Related records in the field app: the order the rows show in, what
 * each row says, and how many show before "See all".
 *
 * The server's summary orders the same way (compareRelatedNewestFirst
 * in shared-types), so the web field app, the API and the native apps
 * agree on which record is "the latest".
 */
import { compareRelatedNewestFirst } from '@gratis-gis/shared-types';

/** Rows shown under a parent before "See all". */
export const RELATED_PREVIEW_COUNT = 3;

export interface RelatedRowLike {
  id: string;
  properties: Record<string, unknown>;
  /** Waiting in this device's outbox. */
  _pending?: boolean;
}

/**
 * Newest first: records still waiting on this device on top (they are
 * the ones just captured), then by the table's sort field, then by
 * created time. Does not change `rows`.
 */
export function orderRelatedRows<T extends RelatedRowLike>(
  rows: readonly T[],
  sortField: string | undefined,
): T[] {
  const byNewest = compareRelatedNewestFirst(sortField);
  const pending = rows.filter((r) => r._pending === true);
  const synced = rows.filter((r) => r._pending !== true).sort(byNewest);
  return [...pending, ...synced];
}

/**
 * The summary field's value as one short line, or null when the table
 * has none or the row leaves it blank. A date-time (ISO with a time)
 * reads in the device's own time; a plain date stays as written.
 */
export function relatedSummaryText(
  row: RelatedRowLike,
  summaryField: string | undefined,
  locale: string,
): string | null {
  if (summaryField === undefined) return null;
  const v = row.properties[summaryField];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
    }
  }
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * The record name as it reads after "Add": "Sampling visit" becomes
 * "sampling visit" so the button says "Add sampling visit". Left as
 * written in German, where nouns keep their capital, and when the
 * first word is an acronym ("NPDES sample").
 */
export function relatedAddName(recordName: string, locale: string): string {
  const name = recordName.trim();
  if (name.length === 0 || locale.toLowerCase().startsWith('de')) return name;
  const first = name.split(/\s+/)[0]!;
  if (first.length > 1 && first === first.toUpperCase() && first !== first.toLowerCase()) return name;
  return name.charAt(0).toLocaleLowerCase(locale) + name.slice(1);
}

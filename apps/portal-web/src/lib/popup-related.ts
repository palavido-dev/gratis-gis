// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The related records of a tapped feature, for the map popup: a short
 * list of the newest records of each related table (a request's work
 * log, a site's visits), read the way the popup reads the feature
 * itself. Signed-out visitors get them for a public layer through the
 * same /features route, which the public mirror answers.
 */
import {
  compareRelatedNewestFirst,
  relatedChildLinks,
  type RelatableLayer,
  type RelatedLink,
} from '@gratis-gis/shared-types';

/** Newest records listed per related table. */
export const POPUP_RELATED_SHOWN = 5;
/** Records read per related table: enough to name the newest and count. */
const POPUP_RELATED_READ = 50;

export interface PopupRelatedGroup {
  /** The related table's label ("Work log"). */
  label: string;
  /** Records read; `capped` when there may be more. */
  count: number;
  capped: boolean;
  /** One short line per record, newest first. */
  lines: string[];
}

interface ItemDoc {
  data?: { layers?: RelatableLayer[] };
}

const linkCache = new Map<string, Promise<RelatedLink[]>>();

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/** The related tables under one layer, cached per layer for the page's life. */
function linksFor(itemId: string, layerKey: string): Promise<RelatedLink[]> {
  const key = `${itemId}:${layerKey}`;
  let p = linkCache.get(key);
  if (!p) {
    p = fetchJson<ItemDoc>(`/api/portal/items/${encodeURIComponent(itemId)}`).then((doc) =>
      relatedChildLinks(doc?.data?.layers ?? [], layerKey),
    );
    linkCache.set(key, p);
  }
  return p;
}

const ISO_WITH_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function valueText(v: unknown, locale: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && ISO_WITH_TIME.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  }
  if (typeof v === 'object') return null;
  return String(v);
}

/** One record as a short line: its sort field (when set), then its summary field. */
export function relatedLine(
  properties: Record<string, unknown>,
  link: Pick<RelatedLink, 'sortField' | 'summaryField' | 'fkColumn'>,
  locale: string,
): string {
  const parts: string[] = [];
  const when = link.sortField ? valueText(properties[link.sortField], locale) : null;
  if (when) parts.push(when);
  const summary = link.summaryField ? valueText(properties[link.summaryField], locale) : null;
  if (summary) parts.push(summary);
  if (parts.length === 0) {
    // No summary field set: the first plain value the record has.
    for (const [k, v] of Object.entries(properties)) {
      if (k.startsWith('_') || k === link.fkColumn) continue;
      const t = valueText(v, locale);
      if (t) {
        parts.push(t);
        break;
      }
    }
  }
  return parts.join(' · ');
}

/**
 * The related records of one feature, or [] when the layer has no
 * related tables, the reader may not see them, or a read fails: the
 * popup then shows what it already has.
 */
export async function loadPopupRelated(
  itemId: string,
  layerKey: string,
  featureId: string,
  locale: string,
): Promise<PopupRelatedGroup[]> {
  try {
    const links = await linksFor(itemId, layerKey);
    const groups = await Promise.all(
      links.map(async (link): Promise<PopupRelatedGroup | null> => {
        const url =
          `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(link.childLayerId)}/features` +
          `?parentFk=${encodeURIComponent(link.fkColumn)}&parentId=${encodeURIComponent(featureId)}&limit=${POPUP_RELATED_READ}`;
        const fc = await fetchJson<{
          features?: Array<{ properties?: Record<string, unknown> }>;
          nextCursor?: string | null;
        }>(url);
        const rows = (fc?.features ?? []).map((f) => ({ properties: f.properties ?? {} }));
        if (rows.length === 0) return null;
        rows.sort(compareRelatedNewestFirst(link.sortField));
        return {
          label: link.label,
          count: rows.length,
          capped: Boolean(fc?.nextCursor),
          lines: rows
            .slice(0, POPUP_RELATED_SHOWN)
            .map((r) => relatedLine(r.properties, link, locale))
            .filter((l) => l.length > 0),
        };
      }),
    );
    return groups.filter((g): g is PopupRelatedGroup => g !== null);
  } catch {
    return [];
  }
}

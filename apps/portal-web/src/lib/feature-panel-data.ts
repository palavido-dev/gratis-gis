// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the feature panel reads beside the feature itself: the layer's
 * field schema (pick lists resolved), where the layer was imported
 * from, and a feature's attachments. Each read never rejects: a failure
 * gives less on the panel, never a broken one.
 */
import type { DataLayerSource, FeatureAttachment, FeatureField } from '@gratis-gis/shared-types';

export interface PanelLayerInfo {
  fields: FeatureField[];
  imported: { fileName?: string; importedAt?: string } | null;
}

interface ItemDoc {
  data?: {
    source?: DataLayerSource;
    layers?: Array<{ id?: string; fields?: FeatureField[]; source?: DataLayerSource }>;
  };
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

const cache = new Map<string, Promise<PanelLayerInfo>>();

/** `ok` is false when the schema or a pick list could not be read, so that answer is not remembered. */
async function load(itemId: string, layerKey: string | undefined): Promise<{ info: PanelLayerInfo; ok: boolean }> {
  const doc = await fetchJson<ItemDoc>(`/api/portal/items/${encodeURIComponent(itemId)}`);
  let ok = doc !== null;
  const layers = doc?.data?.layers ?? [];
  const sub = (layerKey ? layers.find((l) => l.id === layerKey) : undefined) ?? (layerKey ? undefined : layers[0]);
  const fields: FeatureField[] = [];
  for (const f of sub?.fields ?? []) {
    if (f.domain?.type === 'coded-value-ref') {
      const list = await fetchJson<{ data?: { entries?: Array<{ code?: unknown; label?: unknown }> } }>(
        `/api/portal/items/${encodeURIComponent(f.domain.pickListItemId)}`,
      );
      if (list === null) ok = false;
      const values: Array<{ code: string; label: string }> = [];
      for (const e of list?.data?.entries ?? []) {
        if (typeof e.code === 'string' && typeof e.label === 'string') values.push({ code: e.code, label: e.label });
      }
      fields.push(values.length ? { ...f, domain: { type: 'coded-value', values } } : { ...f });
    } else {
      fields.push(f);
    }
  }
  const src = sub?.source ?? doc?.data?.source;
  const imported =
    src && (src.fileName || src.importedAt)
      ? {
          ...(src.fileName ? { fileName: src.fileName } : {}),
          ...(src.importedAt ? { importedAt: src.importedAt } : {}),
        }
      : null;
  return { info: { fields, imported }, ok };
}

/** Field schema and import source for one data layer, cached for the page's life. */
export function loadPanelLayerInfo(itemId: string, layerKey: string | undefined): Promise<PanelLayerInfo> {
  const key = `${itemId}:${layerKey ?? ''}`;
  let p = cache.get(key);
  if (!p) {
    // Only a successful read is kept for the page's life; a failed one is tried again the next time.
    const pending: Promise<PanelLayerInfo> = load(itemId, layerKey)
      .then((r) => {
        if (!r.ok && cache.get(key) === pending) cache.delete(key);
        return r.info;
      })
      .catch(() => {
        if (cache.get(key) === pending) cache.delete(key);
        return { fields: [], imported: null };
      });
    p = pending;
    cache.set(key, p);
  }
  return p;
}

/** A feature's attachments, oldest first. Empty when none or unreadable. */
export async function loadPanelAttachments(
  itemId: string,
  layerKey: string,
  featureId: string,
): Promise<FeatureAttachment[]> {
  const rows = await fetchJson<FeatureAttachment[]>(
    `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(layerKey)}/features/${encodeURIComponent(featureId)}/attachments`,
  );
  return Array.isArray(rows) ? rows : [];
}

/** The download address of one attachment. */
export function panelAttachmentUrl(itemId: string, layerKey: string, featureId: string, attId: string): string {
  return `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(layerKey)}/features/${encodeURIComponent(featureId)}/attachments/${encodeURIComponent(attId)}/download`;
}

/** The attachment that fills the header, per the layer's setting; null for none or no image. */
export function pickHeaderPhoto(
  rows: FeatureAttachment[],
  which: 'first' | 'newest' | 'none',
): FeatureAttachment | null {
  if (which === 'none') return null;
  const images = rows
    .filter((r) => r.mime.startsWith('image/') && r.mime !== 'image/svg+xml')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (images.length === 0) return null;
  return which === 'newest' ? images[images.length - 1]! : images[0]!;
}

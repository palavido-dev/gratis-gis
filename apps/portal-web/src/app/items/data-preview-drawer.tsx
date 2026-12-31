// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import type {
  ArcgisServiceData,
  DataLayerData,
  ItemWithShares,
} from '@gratis-gis/shared-types';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import type { SupportedLocale } from '@/lib/i18n/locales';
import { mapAnswerText } from '@/lib/map-answer-text';
import { SkeletonRows } from '@/components/ui/skeleton';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';

/**
 * Right-side drawer that shows a quick preview of a layer's
 * attributes without leaving the items list (#82). Capped at
 * PREVIEW_LIMIT features so a large dataset doesn't lock up the
 * browser; an overflow notice points the user at the map editor
 * for the full table view.
 *
 * Two source paths:
 *   - data_layer (V3 only)  -> /api/portal/items/<id>/layers/<layerId>/geojson
 *   - arcgis_service        -> /api/portal/items/<id>/proxy/<sublayerId>/query?...
 *
 * The proxy path means a secured ArcGIS service previews the same
 * way as a public one: credential injection is handled server-side.
 */

const PREVIEW_LIMIT = 500;

type SublayerOption = {
  id: string | number;
  label: string;
  /** Truthy when the sublayer has no geometry (a "table"). */
  isTable: boolean;
};

interface Props {
  item: ItemWithShares;
  onClose: () => void;
}

export function DataPreviewDrawer({ item, onClose }: Props) {
  const t = useT();
  const locale = useLocale();
  // The items list ships without data_json by default now, but the
  // sublayer picker needs the item's layer manifest. Resolve the
  // full item by id at open time when the row arrived lite; rows
  // that still carry data (full=1 callers) skip the round-trip.
  const [resolved, setResolved] = useState<ItemWithShares>(item);
  useEffect(() => {
    setResolved(item);
    const needsData =
      (item.type === 'data_layer' || item.type === 'arcgis_service') &&
      (item.data === undefined || item.data === null);
    if (!needsData) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${item.id}`, {
          signal: controller.signal,
        });
        if (!res.ok) return;
        const full = (await res.json()) as ItemWithShares;
        setResolved(full);
      } catch {
        /* non-fatal: the drawer just shows no sublayers */
      }
    })();
    return () => controller.abort();
  }, [item]);
  const sublayers = useMemo(() => extractSublayers(resolved), [resolved]);
  const [activeId, setActiveId] = useState<string | number | null>(
    sublayers[0]?.id ?? null,
  );
  // Promote the first sublayer once the async resolve delivers the
  // manifest; on a lite row the initial render has none to pick.
  useEffect(() => {
    if (activeId == null && sublayers.length > 0) {
      setActiveId(sublayers[0]!.id);
    }
  }, [sublayers, activeId]);
  const [features, setFeatures] = useState<GeoJSON.Feature[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overflow, setOverflow] = useState(false);

  // Fetch the active sublayer's features when the drawer opens or
  // the sublayer pick changes. Aborts the prior request so a fast
  // sublayer-flip doesn't paint stale data. Escape + backdrop close
  // come from the shared Sheet primitive (#173).
  useEffect(() => {
    if (activeId == null) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setOverflow(false);
    setFeatures([]);
    void (async () => {
      try {
        const url = buildFetchUrl(item, activeId);
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(
            `${res.status} ${res.statusText}${body ? `: ${body.slice(0, 200)}` : ''}`,
          );
        }
        const json = (await res.json()) as
          | { features?: unknown; error?: { message?: unknown } }
          | unknown;
        if (controller.signal.aborted) return;
        // Detect the ArcGIS 200-with-error envelope so we surface
        // a meaningful message instead of "fetch returned 0
        // features".
        if (
          json &&
          typeof json === 'object' &&
          'error' in (json as Record<string, unknown>)
        ) {
          const err = (json as { error?: { message?: unknown } }).error;
          throw new Error(
            typeof err?.message === 'string'
              ? err.message
              : t('dataPreview.upstreamError'),
          );
        }
        const fc =
          json && typeof json === 'object' && 'features' in json
            ? ((json as { features: unknown[] }).features ?? [])
            : [];
        const list = Array.isArray(fc) ? (fc as GeoJSON.Feature[]) : [];
        if (list.length >= PREVIEW_LIMIT) setOverflow(true);
        setFeatures(list.slice(0, PREVIEW_LIMIT));
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
        setError(
          err instanceof Error
            ? err.message
            : t('dataPreview.loadFailed'),
        );
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [item, activeId, t]);

  const fields = useMemo(() => collectFields(features), [features]);
  const activeSublayer = sublayers.find((s) => s.id === activeId) ?? null;

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent side="right" size="lg" className="gap-0 p-0">
        <SheetHeader className="pr-12">
          <div className="min-w-0">
            <SheetDescription>{t('dataPreview.eyebrow')}</SheetDescription>
            <SheetTitle className="mt-0.5">{item.title}</SheetTitle>
            <Link
              href={`/items/${item.id}`}
              className="mt-1 inline-flex items-center gap-1 text-2xs text-muted hover:text-accent hover:underline"
            >
              {t('dataPreview.openItem')}
              <ExternalLink className="h-3 w-3" />
            </Link>
          </div>
        </SheetHeader>

        {/* Sublayer picker. Hidden when there's only one option;
            shown as a dropdown when multiple sublayers exist (V3
            multi-layer data_layer or multi-sublayer arcgis_service). */}
        {sublayers.length > 1 ? (
          <div className="border-b border-border bg-surface-2 px-4 py-2 text-xs">
            <label className="flex items-center gap-2">
              <span className="text-muted">{t('dataPreview.layer')}</span>
              <select
                value={String(activeId ?? '')}
                onChange={(e) => {
                  const next = e.target.value;
                  // Sublayer ids are either string (data_layer
                  // sublayer.id is a stable string) or number
                  // (arcgis_service sublayer.id is the integer
                  // ArcGIS layerId). We coerce based on the
                  // original entry's typeof.
                  const match = sublayers.find((s) => String(s.id) === next);
                  setActiveId(match?.id ?? null);
                }}
                className="h-7 min-w-0 flex-1 rounded border border-border bg-surface-1 px-2 text-xs"
              >
                {sublayers.map((s) => (
                  <option key={String(s.id)} value={String(s.id)}>
                    {s.label}
                    {s.isTable ? ` ${t('dataPreview.tableSuffix')}` : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {loading ? (
            // Content-shaped skeleton (#173): the preview is a table,
            // so telegraph rows rather than centering a spinner.
            <div className="p-4">
              <SkeletonRows rows={8} />
              <span className="sr-only">{t('common.loading')}</span>
            </div>
          ) : error ? (
            <div className="m-4 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
              {error}
            </div>
          ) : features.length === 0 ? (
            <div className="flex flex-1 items-center justify-center px-6 text-center text-xs text-muted">
              {t('dataPreview.noFeatures')}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="border-b border-border bg-surface-2 px-4 py-1.5 text-2xs text-muted">
                {overflow
                  ? t('dataPreview.featureCountOverflow', {
                      count: features.length,
                    })
                  : t('dataPreview.featureCount', { count: features.length })}
                {fields.length > 0
                  ? ` • ${t('dataPreview.fieldCount', { count: fields.length })}`
                  : ''}
              </div>
              {/* Compact, Excel-ish table: every row is a single
                  line with overflow ellipsised, so a long
                  "generalnotes" cell doesn't blow the row up to
                  six lines tall. table-fixed + per-column max-width
                  keeps the layout predictable; the user sees more
                  rows on screen and can hover for the full value
                  via the title attribute. Zebra rows for
                  readability. (#83) */}
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="min-w-full table-fixed text-2xs">
                  <thead className="sticky top-0 z-10 bg-surface-2 text-left">
                    <tr>
                      {fields.map((f) => (
                        <th
                          key={f}
                          title={f}
                          className="truncate border-b border-border px-2 py-1 font-medium text-muted"
                          style={{ maxWidth: '12rem', minWidth: '6rem' }}
                        >
                          {f}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {features.map((feat, i) => (
                      <tr
                        key={i}
                        className={`${
                          i % 2 === 1 ? 'bg-surface-2/40' : ''
                        } hover:bg-accent/5`}
                      >
                        {fields.map((f) => {
                          const value = formatCell(feat.properties?.[f], locale);
                          return (
                            <td
                              key={f}
                              title={value}
                              className="truncate border-b border-border/40 px-2 py-0.5 text-ink-1"
                              style={{ maxWidth: '12rem', minWidth: '6rem' }}
                            >
                              {value}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {overflow ? (
                <div className="border-t border-border bg-warn/5 px-4 py-2 text-2xs text-warn">
                  {t('dataPreview.overflowNotice', { limit: PREVIEW_LIMIT })}
                </div>
              ) : null}
            </div>
          )}
        </div>

        {activeSublayer ? (
          <footer className="border-t border-border bg-surface-2 px-4 py-2 text-2xs text-muted">
            {t('dataPreview.layerLabel')}{' '}
            <span className="text-ink-1">{activeSublayer.label}</span>
            {activeSublayer.isTable ? (
              <span className="ml-2 rounded border border-border bg-surface-1 px-1.5 py-0.5 uppercase tracking-wide">
                {t('dataPreview.table')}
              </span>
            ) : null}
          </footer>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function extractSublayers(item: ItemWithShares): SublayerOption[] {
  if (item.type === 'data_layer') {
    const data = item.data as DataLayerData | null | undefined;
    if (data === undefined || data === null) {
      // Lite list row: the component is resolving the full item by
      // id right now. Returning nothing (instead of the v1 'self'
      // fallback) keeps the drawer from firing a premature
      // item-level /geojson fetch at what may be a v3 item.
      return [];
    }
    if (data && 'version' in data && data.version === 3) {
      return data.layers.map((l) => ({
        id: l.id,
        label: l.label || l.name || `Layer ${l.id}`,
        isTable: l.geometryType === null,
      }));
    }
    // v1 / v2: a single implicit layer; we don't need a picker.
    return [{ id: 'self', label: 'Features', isTable: false }];
  }
  if (item.type === 'arcgis_service') {
    const data = item.data as ArcgisServiceData | null;
    const all = data?.layers ?? [];
    const selected = new Set(data?.selectedLayerIds ?? []);
    const filtered = all.filter((l) => selected.size === 0 || selected.has(l.id));
    return filtered.map((l) => ({
      id: l.id,
      label: l.name || `Layer ${l.id}`,
      // ArcGIS marks tables with no geometryType. We surfaced them
      // earlier with " (table)" appended; strip that for the option
      // label since we already badge separately.
      isTable: !l.geometryType,
    }));
  }
  return [];
}

function buildFetchUrl(
  item: ItemWithShares,
  sublayerId: string | number,
): string {
  if (item.type === 'data_layer') {
    if (sublayerId === 'self') {
      // The legacy read takes a row cap too, so a big v1/v2 layer is
      // not read in full just to show the first rows.
      return `/api/portal/items/${item.id}/geojson?limit=${PREVIEW_LIMIT}`;
    }
    return `/api/portal/items/${item.id}/layers/${encodeURIComponent(
      String(sublayerId),
    )}/geojson?limit=${PREVIEW_LIMIT}`;
  }
  // arcgis_service: query the sublayer through the per-item proxy
  // so credentials apply automatically. resultRecordCount caps the
  // server-side response; we slice client-side too as belt-and-
  // suspenders.
  const qs = new URLSearchParams({
    where: '1=1',
    outFields: '*',
    outSR: '4326',
    f: 'geojson',
    resultRecordCount: String(PREVIEW_LIMIT),
  });
  return `/api/portal/items/${item.id}/proxy/${encodeURIComponent(
    String(sublayerId),
  )}/query?${qs.toString()}`;
}

function collectFields(features: GeoJSON.Feature[]): string[] {
  const set = new Set<string>();
  for (const f of features) {
    const props = f.properties ?? {};
    for (const k of Object.keys(props)) set.add(k);
  }
  // Stable order: alphabetical with underscore-prefixed system
  // fields (created_at, created_by, etc.) at the end so the
  // user's own attributes lead.
  const sorted = Array.from(set).sort((a, b) => {
    const aSys = a.startsWith('_');
    const bSys = b.startsWith('_');
    if (aSys !== bSys) return aSys ? 1 : -1;
    return a.localeCompare(b);
  });
  return sorted;
}

function formatCell(v: unknown, locale: SupportedLocale): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  // Dates from ArcGIS come through as epoch millis. We can't tell
  // those apart from arbitrary numbers without schema context, so
  // just stringify here.
  if (typeof v === 'object') return mapAnswerText(v, undefined, locale) ?? JSON.stringify(v);
  return String(v);
}

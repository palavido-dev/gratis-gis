// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type {
  DataCollectionData,
  Item,
  OfflineArea,
  OfflineAreaWithPackage,
} from '@gratis-gis/shared-types';
import {
  OFFLINE_PACKAGE_DEFAULT_MAX_ZOOM,
  estimateTileCount,
  validateOfflineArea,
} from '@gratis-gis/shared-types';
import { formatBytes } from '@/lib/format-bytes';
import { clientUuid } from '@/lib/uuid';
import { toast } from '@/lib/toast';
import { useConfirm } from '@/components/dialog-provider';
import { useT } from '@/lib/i18n/locale-context';
import { useFormat } from '@/lib/i18n/format';
import { patchCollectionData } from './patch-collection-data';
import { SavedMark, useSavedFlash } from './saved-mark';

/**
 * Offline areas on a field deployment (#70).
 *
 * The portal cuts one map file per area and every collector
 * downloads that file. Before this, each collector's device fetched
 * map tiles one at a time, which for a county-sized deployment was
 * over a million requests and tens of gigabytes, aimed at map
 * servers that do not allow it.
 *
 * The author is never asked for coordinates. The extent comes from
 * the deployed map, which is the answer they would have typed
 * anyway, and the only real choice is how much detail to keep, so
 * that is the one control with plain-language options and a live
 * size estimate beside it.
 */

interface Props {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
}

/**
 * Detail levels, labelled by what you can make out at each. The
 * numbers are zoom levels; nobody outside GIS thinks in those, and
 * the size difference between them is what the author actually
 * cares about. Keys, not strings, so the catalog owns the words.
 */
const DETAIL_LEVELS: ReadonlyArray<{
  zoom: number;
  labelKey: string;
  hintKey: string | null;
}> = [
  { zoom: 12, labelKey: 'offlineAreas.detailRoads', hintKey: 'offlineAreas.detailRoadsHint' },
  { zoom: 13, labelKey: 'offlineAreas.detailStreets', hintKey: null },
  { zoom: 14, labelKey: 'offlineAreas.detailPaths', hintKey: 'offlineAreas.detailPathsHint' },
  { zoom: 15, labelKey: 'offlineAreas.detailBuildings', hintKey: 'offlineAreas.detailBuildingsHint' },
];

const REFRESH_OPTIONS: ReadonlyArray<{
  days: number | undefined;
  labelKey: string;
}> = [
  { days: undefined, labelKey: 'offlineAreas.refreshManual' },
  { days: 7, labelKey: 'offlineAreas.refreshWeekly' },
  { days: 30, labelKey: 'offlineAreas.refreshMonthly' },
  { days: 90, labelKey: 'offlineAreas.refreshQuarterly' },
];

/** ~5 KB per tile, measured against real extracts. */
function estimateBytes(tiles: number): number {
  return tiles * 5_200;
}

/** Rough width and height of an extent in miles, for the catalog's
 *  extent-summary string. */
function extentMiles(
  bbox: [number, number, number, number],
): { width: number; height: number } {
  const [w, s, e, n] = bbox;
  const midLat = ((s + n) / 2) * (Math.PI / 180);
  const kmPerDegLat = 111.32;
  const widthKm = (e - w) * kmPerDegLat * Math.cos(midLat);
  const heightKm = (n - s) * kmPerDegLat;
  const mi = (km: number) => Math.round(km * 0.621371);
  return { width: mi(widthKm), height: mi(heightKm) };
}

/** One line of the owner's checklist, from `POST .../offline-estimate`. */
interface BasemapOption {
  basemapId: string | null;
  name: string;
  allowed: boolean;
  reason: string | null;
  estimatedBytes: number;
  overLimit: boolean;
}

export function OfflineAreasPanel({ itemId, data, canEdit }: Props) {
  const t = useT();
  const fmt = useFormat();
  const confirm = useConfirm();
  const describeExtent = (bbox: [number, number, number, number]) => {
    const { width, height } = extentMiles(bbox);
    return t('offlineAreas.extentSummary', { width, height });
  };
  const [areas, setAreas] = useState<OfflineAreaWithPackage[]>([]);
  const [loading, setLoading] = useState(true);
  const [mapBbox, setMapBbox] = useState<
    [number, number, number, number] | null | undefined
  >(undefined);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [maxZoom, setMaxZoom] = useState(OFFLINE_PACKAGE_DEFAULT_MAX_ZOOM);
  const [refreshDays, setRefreshDays] = useState<number | undefined>(undefined);
  const [maxTiles, setMaxTiles] = useState(25_000);
  // True only while the list on screen came from a load that worked.
  // Add and Delete write the whole area list back, and the server
  // deletes the built package of every area missing from it. A failed
  // load (a 429, a deploy, a dropped request) leaves an empty or stale
  // list, so saving from it would wipe areas nobody meant to touch.
  const [listOk, setListOk] = useState(false);
  // The other basemaps (imagery) the author can add to a new area, with
  // size estimates from the server, and the ones ticked.
  const [options, setOptions] = useState<BasemapOption[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  // Editing the basemaps of an area that already exists.
  const [editing, setEditing] = useState<OfflineArea | null>(null);
  const [editOptions, setEditOptions] = useState<BasemapOption[]>([]);
  const [editChosen, setEditChosen] = useState<string[]>([]);
  // Whether collectors may choose their own area on the phone.
  const [collectorAreas, setCollectorAreas] = useState(
    data.allowCollectorOfflineAreas !== false,
  );

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/portal/items/${itemId}/offline-areas`);
      if (!res.ok) {
        setListOk(false);
        return;
      }
      const body = (await res.json()) as {
        areas: OfflineAreaWithPackage[];
        maxTiles: number;
      };
      setAreas(body.areas);
      setMaxTiles(body.maxTiles);
      setListOk(true);
    } catch {
      setListOk(false);
    } finally {
      setLoading(false);
    }
  }, [itemId]);
  const canWrite = canEdit && listOk;

  useEffect(() => {
    void load();
  }, [load]);

  // The deployed map's extent is the area extent. Reading it from
  // the map rather than asking the author for numbers is the whole
  // reason this panel has no coordinate fields.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${data.mapId}`);
        if (!res.ok) {
          if (!cancelled) setMapBbox(null);
          return;
        }
        const item = (await res.json()) as Item & { bbox?: number[] };
        const b = item.bbox;
        if (!cancelled) {
          setMapBbox(
            Array.isArray(b) && b.length === 4
              ? [b[0]!, b[1]!, b[2]!, b[3]!]
              : null,
          );
        }
      } catch {
        if (!cancelled) setMapBbox(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [data.mapId]);

  // Poll only while something is actually building. A panel that
  // polls forever is a request every few seconds per open tab, for
  // the whole time an author leaves the page sitting open.
  useEffect(() => {
    const anyPending = areas.some((a) => a.pending);
    if (!anyPending) return;
    const timer = setInterval(() => void load(), 4000);
    return () => clearInterval(timer);
  }, [areas, load]);

  // Sizes for the checklist. Asked again when the detail level changes,
  // because imagery grows quickly with detail.
  useEffect(() => {
    if (!adding || !mapBbox) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${itemId}/offline-estimate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bbox: mapBbox, minZoom: 0, maxZoom }),
        });
        if (!res.ok || cancelled) return;
        const body = (await res.json()) as { options: BasemapOption[] };
        setOptions(body.options.filter((o) => o.basemapId !== null));
      } catch {
        /* the checklist just stays empty */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [adding, mapBbox, maxZoom, itemId]);

  // Sizes for the area being edited, at that area's own extent and detail.
  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${itemId}/offline-estimate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bbox: editing.bbox,
            minZoom: editing.minZoom,
            maxZoom: editing.maxZoom,
          }),
        });
        if (!res.ok || cancelled) return;
        const body = (await res.json()) as { options: BasemapOption[] };
        setEditOptions(body.options.filter((o) => o.basemapId !== null));
      } catch {
        /* the checklist just stays empty */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editing, itemId]);

  // The estimate list, plus any basemap saved on the area that the list
  // no longer has (deleted since), so it can still be unticked.
  function editOptionsFor(area: OfflineArea): BasemapOption[] {
    if (editOptions.length === 0) return [];
    const missing = (area.basemapIds ?? []).filter(
      (id) => !editOptions.some((o) => o.basemapId === id),
    );
    return [
      ...editOptions,
      ...missing.map((id) => ({
        basemapId: id,
        name: t('offlineAreas.basemapGone'),
        allowed: false,
        reason: t('offlineAreas.basemapGoneHint'),
        estimatedBytes: 0,
        overLimit: false,
      })),
    ];
  }

  const [savedName, flashSaved] = useSavedFlash();

  async function toggleCollectorAreas(next: boolean) {
    const before = collectorAreas;
    setCollectorAreas(next);
    const res = await patchCollectionData(itemId, {
      allowCollectorOfflineAreas: next,
    });
    if (!res.ok) {
      setCollectorAreas(before);
      toast.error(t('offlineAreas.saveFailed', { status: res.status }));
      return;
    }
    flashSaved();
  }

  async function saveBasemaps() {
    if (!editing || !listOk) return;
    const before = editing.basemapIds ?? [];
    // A basemap already on the area may stay ticked even if it is now
    // flagged too big; only new picks must pass the checks.
    const next = editChosen.filter(
      (id) =>
        before.includes(id) ||
        editOptions.some((o) => o.basemapId === id && o.allowed && !o.overLimit),
    );
    const added = next.filter((id) => !before.includes(id));
    const updated: OfflineArea = { ...editing };
    if (next.length > 0) updated.basemapIds = next;
    else delete updated.basemapIds;
    setBusy(editing.id);
    try {
      const all = areas.map((a) => (a.area.id === editing.id ? updated : a.area));
      if (!(await saveAreas(all))) return;
      // Only the newly added imagery is built. Removed imagery is
      // cleaned up by the server when the area is saved.
      if (added.length > 0) {
        const res = await fetch(
          `/api/portal/items/${itemId}/offline-areas/${editing.id}/build`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ onlyBasemapIds: added }),
          },
        );
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          toast.error(
            text || t('offlineAreas.buildStartFailed', { status: res.status }),
          );
        }
      }
      setEditing(null);
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function saveAreas(next: OfflineArea[]): Promise<boolean> {
    const res = await patchCollectionData(itemId, { offlineAreas: next });
    if (!res.ok) {
      toast.error(t('offlineAreas.saveFailed', { status: res.status }));
      return false;
    }
    return true;
  }

  async function addArea() {
    if (!mapBbox || !listOk) return;
    const area: OfflineArea = {
      id: clientUuid(),
      name: name.trim(),
      bbox: mapBbox,
      minZoom: 0,
      maxZoom,
      ...(refreshDays === undefined ? {} : { refreshDays }),
      ...(pickable.length > 0 ? { basemapIds: pickable } : {}),
    };
    const problem = validateOfflineArea(area);
    if (problem) {
      toast.error(problem);
      return;
    }
    setBusy(area.id);
    let saved = false;
    try {
      const existing = areas.map((a) => a.area);
      if (!(await saveAreas([...existing, area]))) return;
      saved = true;
      // Build straight away. An area with no package is not a thing
      // anyone wanted; making the author press a second button just
      // adds a state where the feature looks broken.
      const res = await fetch(
        `/api/portal/items/${itemId}/offline-areas/${area.id}/build`,
        { method: 'POST' },
      );
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        toast.error(
          text || t('offlineAreas.buildStartFailed', { status: res.status }),
        );
      }
    } catch {
      toast.error(t('offlineAreas.buildNotStarted'));
    } finally {
      // Once the area is saved the form must close, whatever the build
      // did. Leaving it open invites a second Add, which saves a
      // second area with a new id and the same name.
      if (saved) {
        setAdding(false);
        setName('');
        setChosen([]);
        await load();
      }
      setBusy(null);
    }
  }

  async function rebuild(areaId: string) {
    setBusy(areaId);
    try {
      const res = await fetch(
        `/api/portal/items/${itemId}/offline-areas/${areaId}/build`,
        { method: 'POST' },
      );
      if (!res.ok) {
        const text = await res.text();
        toast.error(
          text || t('offlineAreas.buildStartFailed', { status: res.status }),
        );
        return;
      }
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function remove(areaId: string, areaName: string) {
    const ok = await confirm({
      title: t('offlineAreas.deleteTitle'),
      message: t('offlineAreas.deleteBody', { name: areaName }),
      confirmLabel: t('common.delete'),
      variant: 'danger',
    });
    if (!ok || !listOk) return;
    setBusy(areaId);
    try {
      const next = areas.map((a) => a.area).filter((a) => a.id !== areaId);
      if (await saveAreas(next)) await load();
    } finally {
      setBusy(null);
    }
  }

  const estimate = mapBbox ? estimateTileCount(mapBbox, 0, maxZoom) : 0;
  const overCap = estimate > maxTiles;
  // Ticked basemaps that can still be built at this detail level.
  const pickable = chosen.filter((id) =>
    options.some((o) => o.basemapId === id && o.allowed && !o.overLimit),
  );
  const extraBytes = options
    .filter((o) => pickable.includes(o.basemapId ?? ''))
    .reduce((sum, o) => sum + o.estimatedBytes, 0);

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <div className="mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
            <Download className="h-3.5 w-3.5" />
            {t('offlineAreas.title')}
          </h3>
          <p className="mt-1 text-xs text-muted">{t('offlineAreas.intro')}</p>
        </div>
        {canWrite && !adding && mapBbox ? (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2.5 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            <Plus className="h-3.5 w-3.5" />
            {t('offlineAreas.addArea')}
          </button>
        ) : null}
      </div>

      {canWrite ? (
        <label className="mb-2 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={collectorAreas}
            onChange={(e) => void toggleCollectorAreas(e.target.checked)}
          />
          <span className="min-w-0">
            <span className="text-ink-0">{t('offlineAreas.collectorAreas')}</span>
            <SavedMark show={savedName !== null} />
            <span className="block text-2xs text-muted">
              {t('offlineAreas.collectorAreasHint')}
            </span>
          </span>
        </label>
      ) : null}

      {loading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('offlineAreas.loading')}
        </div>
      ) : null}

      {!loading && !listOk ? (
        <div className="flex items-center gap-2 py-2 text-xs text-danger">
          <AlertTriangle className="h-3.5 w-3.5" />
          <span>{t('offlineAreas.loadFailed')}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            <RefreshCw className="h-3 w-3" />
            {t('offlineAreas.retry')}
          </button>
        </div>
      ) : null}

      {!loading && listOk && areas.length === 0 && !adding ? (
        <p className="py-2 text-xs text-muted">
          {t('offlineAreas.noneYet')}{' '}
          {mapBbox === null
            ? t('offlineAreas.noneYetNoExtent')
            : t('offlineAreas.noneYetHint')}
        </p>
      ) : null}

      {areas.length > 0 ? (
        <ul className="divide-y divide-border rounded-md border border-border">
          {areas.map(({ area, current, pending, lastFailure, extras }) => (
            <li key={area.id} className="flex flex-wrap items-start gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-ink-0">
                  {area.name}
                </p>
                <p className="mt-0.5 text-2xs text-muted">
                  {describeExtent(area.bbox)} &middot;{' '}
                  {(() => {
                    const level = DETAIL_LEVELS.find(
                      (l) => l.zoom === area.maxZoom,
                    );
                    return level ? t(level.labelKey) : `z${area.maxZoom}`;
                  })()}
                  {area.refreshDays
                    ? ` · ${t('offlineAreas.rebuildsEvery', { days: area.refreshDays })}`
                    : ''}
                </p>
                <p className="mt-1 flex items-center gap-1.5 text-2xs">
                  {pending ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-accent" />
                      <span className="text-muted">
                        {pending.status === 'queued'
                          ? t('offlineAreas.waiting')
                          : pending.tileCount
                            ? t('offlineAreas.preparingCount', {
                                count: fmt.number(pending.tileCount),
                              })
                            : t('offlineAreas.preparing')}
                      </span>
                    </>
                  ) : current ? (
                    <>
                      <CheckCircle2 className="h-3 w-3 text-success" />
                      <span className="text-muted">
                        {t('offlineAreas.ready')}
                        {current.sizeBytes
                          ? `, ${formatBytes(current.sizeBytes)}`
                          : ''}
                        {current.finishedAt
                          ? ` · ${t('offlineAreas.builtOn', { date: fmt.date(current.finishedAt) })}`
                          : ''}
                      </span>
                    </>
                  ) : lastFailure ? (
                    <>
                      <AlertTriangle className="h-3 w-3 text-danger" />
                      <span className="text-danger">
                        {lastFailure.error ?? t('offlineAreas.buildFailed')}
                      </span>
                    </>
                  ) : (
                    <span className="text-muted">
                      {t('offlineAreas.notPrepared')}
                    </span>
                  )}
                </p>
                {extras.map((x) => (
                  <p
                    key={x.id}
                    className="mt-0.5 flex items-center gap-1.5 text-2xs"
                  >
                    {x.status === 'ready' ? (
                      <CheckCircle2 className="h-3 w-3 text-success" />
                    ) : x.status === 'failed' ? (
                      <AlertTriangle className="h-3 w-3 text-danger" />
                    ) : (
                      <Loader2 className="h-3 w-3 animate-spin text-accent" />
                    )}
                    <span className={x.status === 'failed' ? 'text-danger' : 'text-muted'}>
                      {x.basemapName ?? t('offlineAreas.imagery')}
                      {x.status === 'ready' && x.sizeBytes
                        ? `, ${formatBytes(x.sizeBytes)}`
                        : x.status === 'failed'
                          ? `: ${x.error ?? t('offlineAreas.buildFailed')}`
                          : ` · ${t('offlineAreas.preparing')}`}
                      {x.status === 'ready' && x.skippedTiles > 0
                        ? `. ${t('offlineAreas.skippedTiles', { count: x.skippedTiles })}`
                        : ''}
                    </span>
                  </p>
                ))}
              </div>
              {canEdit ? (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setEditOptions([]);
                      setEditChosen(area.basemapIds ?? []);
                      setEditing(editing?.id === area.id ? null : area);
                    }}
                    disabled={busy === area.id || !listOk}
                    title={t('offlineAreas.editBasemaps')}
                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted transition-colors hover:bg-surface-2 hover:text-ink-1 disabled:opacity-40"
                  >
                    <Layers className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void rebuild(area.id)}
                    disabled={!!pending || busy === area.id}
                    title={
                      current
                        ? t('offlineAreas.prepareAgain')
                        : t('offlineAreas.prepareNow')
                    }
                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted transition-colors hover:bg-surface-2 hover:text-ink-1 disabled:opacity-40"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(area.id, area.name)}
                    disabled={busy === area.id || !listOk}
                    title={t('offlineAreas.deleteArea')}
                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-surface-1 text-muted transition-colors hover:bg-surface-2 hover:text-danger disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : null}
              {editing?.id === area.id ? (
                <div className="mt-2 w-full basis-full rounded-md border border-border bg-surface-2 p-3">
                  <p className="mb-1 block text-2xs font-medium uppercase tracking-wide text-muted">
                    {t('offlineAreas.basemapsLabel')}
                  </p>
                  {editOptionsFor(area).length === 0 ? (
                    <p className="text-2xs text-muted">
                      {t('offlineAreas.noOtherBasemaps')}
                    </p>
                  ) : (
                    <ul className="space-y-1">
                      {editOptionsFor(area).map((o) => {
                        const id = o.basemapId ?? '';
                        const saved = (area.basemapIds ?? []).includes(id);
                        const blocked = !saved && (!o.allowed || o.overLimit);
                        return (
                          <li key={id}>
                            <label
                              className={`flex items-start gap-2 text-sm ${blocked ? 'opacity-60' : ''}`}
                            >
                              <input
                                type="checkbox"
                                className="mt-1"
                                disabled={blocked}
                                checked={editChosen.includes(id) && !blocked}
                                onChange={(e) =>
                                  setEditChosen((c) =>
                                    e.target.checked
                                      ? [...c, id]
                                      : c.filter((x) => x !== id),
                                  )
                                }
                              />
                              <span className="min-w-0">
                                <span className="text-ink-0">{o.name}</span>
                                <span className="block text-2xs text-muted">
                                  {!o.allowed
                                    ? (o.reason ?? t('offlineAreas.basemapNotAllowed'))
                                    : o.overLimit
                                      ? t('offlineAreas.basemapTooBig')
                                      : t('offlineAreas.basemapSize', {
                                          size: formatBytes(o.estimatedBytes),
                                        })}
                                </span>
                              </span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <p className="mt-1 text-2xs text-muted">
                    {t('offlineAreas.editBasemapsHint')}
                  </p>
                  <div className="mt-2 flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="inline-flex h-8 items-center rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2"
                    >
                      {t('offlineAreas.cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void saveBasemaps()}
                      disabled={busy !== null || !listOk}
                      className="inline-flex h-8 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
                    >
                      {busy === area.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : null}
                      {t('offlineAreas.saveBasemaps')}
                    </button>
                  </div>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {adding && mapBbox && listOk ? (
        <div className="mt-3 space-y-3 rounded-md border border-border bg-surface-2 p-3">
          <div>
            <label
              htmlFor="offline-area-name"
              className="mb-1 block text-2xs font-medium uppercase tracking-wide text-muted"
            >
              Name
            </label>
            <input
              id="offline-area-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('offlineAreas.namePlaceholder')}
              maxLength={120}
              className="h-9 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
          </div>
          <div>
            <label
              htmlFor="offline-area-detail"
              className="mb-1 block text-2xs font-medium uppercase tracking-wide text-muted"
            >
              {t('offlineAreas.detailLabel')}
            </label>
            <select
              id="offline-area-detail"
              value={maxZoom}
              onChange={(e) => setMaxZoom(Number(e.target.value))}
              className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            >
              {DETAIL_LEVELS.map((l) => (
                <option key={l.zoom} value={l.zoom}>
                  {t(l.labelKey)}
                  {l.hintKey ? ` (${t(l.hintKey)})` : ''}
                </option>
              ))}
            </select>
            <p className="mt-1 text-2xs text-muted">
              {t('offlineAreas.detailHint')}
            </p>
          </div>
          <div>
            <label
              htmlFor="offline-area-refresh"
              className="mb-1 block text-2xs font-medium uppercase tracking-wide text-muted"
            >
              {t('offlineAreas.refreshLabel')}
            </label>
            <select
              id="offline-area-refresh"
              value={refreshDays ?? ''}
              onChange={(e) =>
                setRefreshDays(
                  e.target.value === '' ? undefined : Number(e.target.value),
                )
              }
              className="h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            >
              {REFRESH_OPTIONS.map((o) => (
                <option key={o.labelKey} value={o.days ?? ''}>
                  {t(o.labelKey)}
                </option>
              ))}
            </select>
          </div>
          {options.length > 0 ? (
            <div>
              <p className="mb-1 block text-2xs font-medium uppercase tracking-wide text-muted">
                {t('offlineAreas.basemapsLabel')}
              </p>
              <ul className="space-y-1">
                {options.map((o) => {
                  const id = o.basemapId ?? '';
                  const blocked = !o.allowed || o.overLimit;
                  return (
                    <li key={id}>
                      <label
                        className={`flex items-start gap-2 text-sm ${blocked ? 'opacity-60' : ''}`}
                      >
                        <input
                          type="checkbox"
                          className="mt-1"
                          disabled={blocked}
                          checked={chosen.includes(id) && !blocked}
                          onChange={(e) =>
                            setChosen((c) =>
                              e.target.checked ? [...c, id] : c.filter((x) => x !== id),
                            )
                          }
                        />
                        <span className="min-w-0">
                          <span className="text-ink-0">{o.name}</span>
                          <span className="block text-2xs text-muted">
                            {!o.allowed
                              ? (o.reason ?? t('offlineAreas.basemapNotAllowed'))
                              : o.overLimit
                                ? t('offlineAreas.basemapTooBig')
                                : t('offlineAreas.basemapSize', {
                                    size: formatBytes(o.estimatedBytes),
                                  })}
                          </span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
              <p className="mt-1 text-2xs text-muted">
                {t('offlineAreas.basemapsHint')}
              </p>
            </div>
          ) : null}
          <div
            className={`rounded border px-2 py-1.5 text-2xs ${
              overCap
                ? 'border-danger/40 bg-danger/10 text-danger'
                : 'border-border bg-surface-1 text-muted'
            }`}
          >
            {overCap
              ? t('offlineAreas.tooBig')
              : t('offlineAreas.sizeEstimate', {
                  extent: describeExtent(mapBbox),
                  size: formatBytes(estimateBytes(estimate) + extraBytes),
                })}
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setAdding(false);
                setName('');
                setChosen([]);
              }}
              className="inline-flex h-8 items-center rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2"
            >
              {t('offlineAreas.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void addArea()}
              disabled={!name.trim() || overCap || busy !== null || !listOk}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Plus className="h-3.5 w-3.5" />
              )}
              {t('offlineAreas.addAndPrepare')}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  ClipboardList,
  CloudOff,
  Loader2,
  Map as MapIcon,
  MapPin,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type { PickListData } from '@gratis-gis/shared-types';
import type { FormSchema } from '@gratis-gis/form-schema';
import { useT } from '@/lib/i18n/locale-context';
import { useIsOnline } from '@/lib/use-is-online';
import { listQueue } from '@/lib/offline-store';
import { newGlobalId, syncQueue } from '@/lib/offline-sync';
import { addToLog, groupByDay, mergeLogs, readLog, writeLog } from '@/lib/submission-log';
import { type EditableLayer, FormModal } from './field-runtime';
import type { FormModalState } from './field-surfaces';
import { formAfterClose, formAfterSubmit, relatedParentOf } from './related-parent';
import { useGeolocation } from './use-geolocation';
import { GpsRequirementControl, useGpsRequirement } from './gps-requirement';

interface Props {
  dataCollectionId: string;
  title: string;
  description: string | null;
  editableLayers: EditableLayer[];
  pickLists: Record<string, PickListData>;
  boundForms: Record<string, FormSchema>;
  currentUserId: string;
  /** The collection's GPS accuracy requirement in metres, or null. */
  collectionAccuracyM: number | null;
  /** Link to the map entry, when the collection has a map. */
  mapHref: string | null;
}

interface SentRow {
  featureId: string;
  dataLayerId: string;
  layerKey: string;
  at: number;
}

/**
 * The form-first entry to a data collection (Survey123 style): no map.
 *
 * It shows the forms the collection collects into, starts a new
 * survey, and lists what was sent. The form itself is the same sheet
 * the map runtime uses, so submitting, attachments, the offline queue
 * and the sync all behave the same; only the way in differs.
 *
 * A table needs no location. A layer with points asks for the
 * device's location before the form opens. Lines and polygons need a
 * map, so they are offered only as a link to the map entry.
 *
 * Not here yet: drafts (the map runtime has none on the web either),
 * picking a point on a map, and the collection-level GPS accuracy
 * rule. See plan/form-first-collection-design.md.
 */
export function FormFirstRuntime({
  dataCollectionId,
  title,
  description,
  editableLayers,
  pickLists,
  boundForms,
  currentUserId,
  collectionAccuracyM,
  mapHref,
}: Props) {
  const t = useT();
  const gpsReq = useGpsRequirement(dataCollectionId, collectionAccuracyM);
  const isOnline = useIsOnline();
  const gps = useGeolocation();
  const [formModal, setFormModal] = useState<FormModalState>(null);
  // The layer waiting for a location fix before its form opens.
  const [locating, setLocating] = useState<EditableLayer | null>(null);
  const [sent, setSent] = useState<SentRow[]>([]);
  const [waiting, setWaiting] = useState(0);
  // Records of this person still in the queue, so the list can say which ones are not sent yet.
  const [waitingIds, setWaitingIds] = useState<Set<string>>(new Set());
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A related table is reached from its parent record, not from here.
  const childKeys = new Set(
    editableLayers.flatMap((l) =>
      (l.childLayers ?? []).map((c) => `${l.dataLayerId}:${c.layerKey}`),
    ),
  );
  const forms = editableLayers.filter(
    (l) =>
      l.addable !== false &&
      l.isRelatedChild !== true &&
      !childKeys.has(`${l.dataLayerId}:${l.layerKey}`),
  );
  const canAdd = currentUserId !== '';

  const refreshWaiting = useCallback(async () => {
    try {
      const rows = await listQueue(dataCollectionId, currentUserId);
      if (mounted.current) {
        const unsent = rows.filter((r) => r.syncStatus !== 'synced');
        setWaiting(unsent.length);
        setWaitingIds(new Set(unsent.map((r) => r.globalId)));
      }
    } catch {
      /* IndexedDB unavailable: show no badge rather than a wrong one */
    }
  }, [dataCollectionId, currentUserId]);

  useEffect(() => {
    void refreshWaiting();
  }, [refreshWaiting]);

  // What this person submitted in the last two weeks, kept on this device across visits.
  useEffect(() => {
    if (!currentUserId) return;
    // Merge, so a submission made before the user id loaded is not dropped.
    const now = Date.now();
    setSent((rows) => {
      const merged = mergeLogs(readLog(currentUserId, dataCollectionId, now), rows, now);
      writeLog(currentUserId, dataCollectionId, merged);
      return merged;
    });
  }, [currentUserId, dataCollectionId]);

  // A sent record opens in its form to view, or to edit where the collection allows it.
  async function openSubmission(row: SentRow) {
    const layer = forms.find((l) => l.dataLayerId === row.dataLayerId && l.layerKey === row.layerKey);
    if (!layer || opening) return;
    setOpening(row.featureId);
    setOpenError(false);
    try {
      const res = await fetch(
        `/api/portal/items/${encodeURIComponent(row.dataLayerId)}/layers/${encodeURIComponent(row.layerKey)}/features?entity=${encodeURIComponent(row.featureId)}`,
        { headers: { 'x-data-collection-id': dataCollectionId } },
      );
      if (!res.ok) throw new Error(String(res.status));
      const fc = (await res.json()) as GeoJSON.FeatureCollection;
      const f = fc.features?.[0];
      if (!f) throw new Error('missing');
      setFormModal({
        layer,
        mode: 'edit',
        featureId: row.featureId,
        properties: (f.properties ?? {}) as Record<string, unknown>,
        geometry: f.geometry ?? null,
      });
    } catch {
      if (mounted.current) setOpenError(true);
    } finally {
      if (mounted.current) setOpening(null);
    }
  }

  const sync = useCallback(
    async (manual: boolean) => {
      setSyncing(true);
      try {
        await syncQueue(dataCollectionId, { currentUserId, manual });
      } catch {
        /* syncQueue isolates each record; a failure here is the queue read */
      } finally {
        if (mounted.current) setSyncing(false);
        await refreshWaiting();
      }
    },
    [dataCollectionId, currentUserId, refreshWaiting],
  );

  // Send what is waiting as soon as the device is online.
  useEffect(() => {
    if (isOnline && canAdd) void sync(false);
  }, [isOnline, canAdd, sync]);

  const open = useCallback((layer: EditableLayer, geometry: GeoJSON.Geometry | null) => {
    setFormModal({
      layer,
      mode: 'add',
      featureId: newGlobalId(),
      geometry,
      presetAttributes: {},
    });
  }, []);

  function start(layer: EditableLayer) {
    if (layer.geometryType === null) {
      // A point still waiting for a fix is abandoned: its late fix must
      // not open a form over this one.
      setLocating(null);
      open(layer, null);
    } else if (layer.geometryType === 'point') {
      setLocating(layer);
      gps.start();
    }
  }

  // A point layer opens its form once the first fix arrives.
  useEffect(() => {
    // Never replace a form that is already open: it holds answers.
    if (!locating || !gps.position || formModal) return;
    open(locating, {
      type: 'Point',
      coordinates: [gps.position.lon, gps.position.lat],
    });
    setLocating(null);
  }, [locating, gps.position, formModal, open]);

  const gpsFailed =
    gps.status === 'denied' || gps.status === 'unavailable' || gps.status === 'error';

  function describe(layer: EditableLayer): string {
    if (layer.geometryType === null) return t('formFirst.table');
    if (layer.geometryType === 'point') return t('formFirst.usesLocation');
    return t('formFirst.needsMap');
  }

  return (
    <div className="relative mx-auto flex h-dvh w-full max-w-2xl flex-col overflow-hidden bg-surface-0">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-2">
        <Link
          href="/field"
          aria-label={t('formFirst.back')}
          className="inline-flex h-11 w-11 items-center justify-center rounded-full text-accent hover:bg-surface-2"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-semibold text-ink-0">{title}</h1>
          {description ? <p className="truncate text-xs text-muted">{description}</p> : null}
        </div>
        {waiting > 0 ? (
          isOnline ? (
            <button
              type="button"
              disabled={syncing}
              onClick={() => void sync(true)}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-warn/40 bg-warn/15 px-3 text-sm font-semibold text-warn disabled:opacity-60"
            >
              {syncing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {t('formFirst.waiting', { count: waiting })}
            </button>
          ) : (
            <span className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-2 px-3 text-sm font-semibold text-ink-1">
              <CloudOff className="h-4 w-4" />
              {t('formFirst.waiting', { count: waiting })}
            </span>
          )
        ) : null}
      </header>

      <main className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 py-4">
        {!canAdd ? (
          <p role="alert" className="rounded-md border border-border bg-surface-1 p-3 text-sm">
            {t('formFirst.signIn')}
          </p>
        ) : null}

        {forms.length === 0 ? (
          <p className="text-sm text-muted">{t('formFirst.noForms')}</p>
        ) : (
          <ul className="space-y-3">
            {forms.map((layer) => {
              const single = forms.length === 1;
              const needsMap = layer.geometryType !== null && layer.geometryType !== 'point';
              return (
                <li
                  key={`${layer.dataLayerId}:${layer.layerKey}`}
                  className={`rounded-lg border border-border bg-surface-1 ${
                    single ? 'p-6 text-center' : 'p-4'
                  }`}
                >
                  <div className={single ? 'space-y-1' : 'flex items-center gap-3'}>
                    <span
                      aria-hidden="true"
                      className={`flex shrink-0 items-center justify-center rounded-md bg-violet-700/90 text-white ${
                        single ? 'mx-auto h-12 w-12' : 'h-10 w-10'
                      }`}
                    >
                      <ClipboardList className="h-5 w-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate text-base font-semibold text-ink-0">
                        {layer.layerLabel}
                      </h2>
                      <p className="flex items-center justify-center gap-1 text-xs text-muted sm:justify-start">
                        {layer.geometryType === 'point' ? <MapPin className="h-3 w-3" /> : null}
                        {describe(layer)}
                      </p>
                    </div>
                  </div>
                  {needsMap ? (
                    mapHref ? (
                      <Link
                        href={mapHref}
                        className="mt-3 inline-flex h-11 items-center gap-2 rounded-md border border-border px-4 text-sm font-medium text-accent hover:bg-surface-2"
                      >
                        <MapIcon className="h-4 w-4" />
                        {t('formFirst.openMap')}
                      </Link>
                    ) : null
                  ) : (
                    <button
                      type="button"
                      disabled={!canAdd || (locating !== null && !gpsFailed)}
                      onClick={() => start(layer)}
                      className={`mt-3 inline-flex h-11 items-center justify-center gap-2 rounded-md bg-accent px-4 text-sm font-semibold text-accent-foreground hover:opacity-90 disabled:opacity-50 ${
                        single ? 'w-full' : ''
                      }`}
                    >
                      {locating === layer ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Plus className="h-4 w-4" />
                      )}
                      {t('formFirst.newSurvey')}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {locating ? (
          <div role="status" className="space-y-2 text-sm text-muted">
            <p>{gpsFailed ? t('formFirst.locationFailed') : t('formFirst.locating')}</p>
            <div className="flex gap-2">
              {gpsFailed ? (
                <button
                  type="button"
                  onClick={() => gps.start()}
                  className="inline-flex h-9 items-center rounded-md border border-border px-3 text-sm font-medium text-accent hover:bg-surface-2"
                >
                  {t('formFirst.retry')}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setLocating(null)}
                className="inline-flex h-9 items-center rounded-md border border-border px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
              >
                {t('formFirst.cancel')}
              </button>
            </div>
          </div>
        ) : null}

        <section>
          <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">
            {t('formFirst.sentRecent')}
          </h2>
          {openError ? (
            <p role="alert" className="mb-2 text-sm text-danger">
              {t('formFirst.openFailed')}
            </p>
          ) : null}
          {sent.length === 0 ? (
            <p className="text-sm text-muted">{t('formFirst.sentNone')}</p>
          ) : (
            <div className="space-y-3" data-testid="form-first-submissions">
              {groupByDay(sent, Date.now()).map((day) => (
                <div key={day.date}>
                  <h3 className="mb-1 text-sm font-medium text-ink-0">
                    {day.kind === 'today'
                      ? t('formFirst.sentToday')
                      : day.kind === 'yesterday'
                        ? t('formFirst.sentYesterday')
                        : new Date(`${day.date}T12:00:00`).toLocaleDateString()}
                  </h3>
                  <ul className="divide-y divide-border rounded-md border border-border bg-surface-1">
                    {day.entries.map((row) => {
                      const layer = forms.find(
                        (l) => l.dataLayerId === row.dataLayerId && l.layerKey === row.layerKey,
                      );
                      const unsent = waitingIds.has(row.featureId);
                      return (
                        <li key={row.featureId}>
                          <button
                            type="button"
                            disabled={unsent || opening !== null}
                            onClick={() => void openSubmission(row)}
                            aria-label={`${layer?.layerLabel ?? row.layerKey}, ${t('formFirst.openSubmission')}`}
                            className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-surface-2 disabled:cursor-default disabled:hover:bg-transparent"
                          >
                            <span className="truncate">{layer?.layerLabel ?? row.layerKey}</span>
                            <span className="flex shrink-0 items-center gap-2 text-xs text-muted">
                              {opening === row.featureId ? (
                                <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                              ) : null}
                              <span>{unsent ? t('formFirst.stateWaiting') : t('formFirst.stateSent')}</span>
                              <span>{new Date(row.at).toLocaleTimeString()}</span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>

        {collectionAccuracyM !== null ? (
          <GpsRequirementControl
            collectionM={collectionAccuracyM}
            userM={gpsReq.userM}
            onChange={gpsReq.setUserM}
          />
        ) : null}

        {mapHref ? (
          <Link
            href={mapHref}
            className="inline-flex items-center gap-2 text-sm text-accent hover:underline"
          >
            <MapIcon className="h-4 w-4" />
            {t('formFirst.openMap')}
          </Link>
        ) : null}
      </main>

      {formModal ? (
        <FormModal
          key={`${formModal.mode}:${formModal.layer.dataLayerId}:${formModal.layer.layerKey}:${formModal.featureId}`}
          dataCollectionId={dataCollectionId}
          modal={formModal}
          pickLists={pickLists}
          boundForms={boundForms}
          currentUserId={currentUserId}
          isOnline={isOnline}
          gpsPosition={gps.position}
          requiredAccuracyM={gpsReq.requiredM}
          editableLayers={editableLayers}
          onAddRelated={(childLayer, parentFkColumn, parentFeatureId) =>
            setFormModal({
              layer: childLayer,
              mode: 'add',
              featureId: newGlobalId(),
              // A point child is captured at the current fix, as on the
              // map; a table child has no location.
              geometry:
                childLayer.geometryType === 'point' && gps.position
                  ? {
                      type: 'Point',
                      coordinates: [gps.position.lon, gps.position.lat],
                    }
                  : null,
              presetAttributes: { [parentFkColumn]: parentFeatureId },
              relatedParent: relatedParentOf(formModal),
            })
          }
          onOpenRelated={(childLayer, feature) =>
            setFormModal({
              layer: childLayer,
              mode: 'edit',
              featureId: feature.id,
              properties: feature.properties,
              geometry: feature.geometry,
              relatedParent: relatedParentOf(formModal),
            })
          }
          onClose={() => setFormModal(formAfterClose(formModal))}
          onSubmitted={() => {
            const done = formModal;
            // A submitted edit of an earlier record moves it to the top; a new one is added.
            const entry = {
              featureId: done.featureId,
              dataLayerId: done.layer.dataLayerId,
              layerKey: done.layer.layerKey,
              at: Date.now(),
            };
            setSent((rows) => {
              // Re-read storage first so another tab's entries are not overwritten.
              const base = currentUserId
                ? mergeLogs(readLog(currentUserId, dataCollectionId, entry.at), rows, entry.at)
                : rows;
              const next = addToLog(base, entry, entry.at);
              if (currentUserId) writeLog(currentUserId, dataCollectionId, next);
              return next;
            });
            setFormModal((cur) => formAfterSubmit(cur, done));
            void refreshWaiting();
          }}
          onLocalWriteApplied={() => void refreshWaiting()}
          onBlobUploadFailed={() => void refreshWaiting()}
          onCoveredHeightChange={() => {}}
          onUpdatePoint={() => {
            // Move the new point to the latest fix, which is still being
            // watched. Only a point being added has a place to move.
            const fix = gps.position;
            if (!fix) return;
            setFormModal((prev) =>
              prev && prev.mode === 'add' && prev.layer.geometryType === 'point'
                ? {
                    ...prev,
                    geometry: { type: 'Point', coordinates: [fix.lon, fix.lat] },
                  }
                : prev,
            );
          }}
        />
      ) : null}
    </div>
  );
}

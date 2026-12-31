// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ClipboardList,
  ExternalLink,
  Loader2,
  Map as MapIcon,
  Printer,
  Smartphone,
} from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import type { DataCollectionData, Item } from '@gratis-gis/shared-types';
import { FieldHandoff } from '@/components/field-handoff';
import { OfflineAreasPanel } from './offline-areas-panel';
import { CollectorAccessPanel } from './collector-access-panel';
import { EntryPanel } from './entry-panel';
import { FormsPanel } from './forms-panel';
import { GpsAccuracyPanel } from './gps-accuracy-panel';
import { NetworkPanel } from './network-panel';
import { TapButtonsPanel } from './tap-buttons-panel';
import { ConfirmLocationPanel } from './confirm-location-panel';
import { collectorActionsOf, LayerAccessSummary, type LayerAccessSummaryData } from './layer-access-summary';

/**
 * Detail body for a `data_collection` item (#141).
 *
 * Sections, in the order an author reads them: which map is
 * deployed, which layers have custom forms bound, how to get the
 * runtime onto a phone, and which areas are prepared for offline
 * use.
 *
 * This docstring used to describe a Slice 1 surface where the field
 * route "404s until Slice 2" and the link "sits ghosted". Both the
 * runtime and offline collection have shipped since; the note
 * outlived them and was describing a page nobody had seen for
 * months.
 */
export function DataCollectionDetail({
  itemId,
  initial,
  canEdit,
  switchedOff = false,
  inherited = false,
  layersWaiting = 0,
  waitingLayers = [],
  hiddenLayers = 0,
  viewerIsOwner = false,
  lendNarrowed = null,
  layerSummary = null,
  title = '',
}: {
  itemId: string;
  initial: DataCollectionData;
  canEdit: boolean;
  /** The server reports collecting is off until the owner saves the settings again. */
  switchedOff?: boolean;
  /** The collector settings were last chosen by someone other than the owner viewing them. */
  inherited?: boolean;
  /** Map layers added since the settings were last saved, closed to collectors until the owner saves. */
  layersWaiting?: number;
  waitingLayers?: { ref: string; title: string }[];
  hiddenLayers?: number;
  viewerIsOwner?: boolean;
  /** The person who set the collection holds a limited edit right, so crews can edit only that much. */
  lendNarrowed?: { setterName: string; ownRecords: boolean; area: boolean; closed: boolean; closedSome: boolean } | null;
  /** What crews can do on each layer, for the people who manage the collection. */
  layerSummary?: LayerAccessSummaryData | null;
  /** The collection's name, shown on the card that opens it. */
  title?: string;
}) {
  const t = useT();
  const [mapItem, setMapItem] = useState<Item | null | undefined>(undefined);
  const [showLink, setShowLink] = useState(false);

  const hasMap = typeof initial.mapId === 'string' && initial.mapId.length > 0;
  const targets = initial.targets ?? [];

  useEffect(() => {
    if (!hasMap) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${initial.mapId}`);
        if (!res.ok) {
          if (!cancelled) setMapItem(null);
          return;
        }
        const item = (await res.json()) as Item;
        if (!cancelled) setMapItem(item);
      } catch {
        if (!cancelled) setMapItem(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasMap, initial.mapId]);

  const bindings = Object.entries(initial.formBindings ?? {});
  // A collection with no layer that draws shapes has nothing to place on a map: no location settings or Tap buttons.
  // A value that is still set stays visible even then, so it can be cleared.
  const locationSet =
    initial.gpsAccuracy != null ||
    initial.confirmLocation === true ||
    (initial.tapButtons?.buttons?.length ?? 0) > 0 ||
    initial.tapButtons?.defaultView === true;
  const noShapes = !!layerSummary && !layerSummary.hasShape;
  const showLocation = !noShapes || locationSet;

  const mapSection = !hasMap ? (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <ClipboardList className="h-3.5 w-3.5" />
        {t('collectorAccess.collectsInto')}
      </h3>
      <ul className="space-y-1 text-sm">
        {layerSummary
          ? layerSummary.rows.map((r) => (
              <li key={r.ref}>
                <Link href={`/items/${r.ref.split('|')[0]}`} className="text-accent hover:underline">
                  {r.title}
                </Link>
              </li>
            ))
          : targets.map((tg) => (
              <li key={`${tg.dataLayerId}:${tg.layerKey ?? ''}`}>
                <Link href={`/items/${tg.dataLayerId}`} className="text-accent hover:underline">
                  {tg.layerKey ?? tg.dataLayerId}
                </Link>
              </li>
            ))}
      </ul>
    </section>
  ) : (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <MapIcon className="h-3.5 w-3.5" />
        {t('collectorAccess.mapTitle')}
      </h3>
      {mapItem === undefined ? (
        <div className="flex items-center gap-2 text-xs text-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('collectorAccess.mapLoading')}
        </div>
      ) : mapItem === null ? (
        <p className="text-xs text-danger">{t('collectorAccess.mapMissing')}</p>
      ) : (
        <Link
          href={`/items/${mapItem.id}`}
          className="inline-flex items-center gap-2 text-sm text-accent hover:underline"
        >
          {mapItem.title || 'Untitled map'}
          <ExternalLink className="h-3.5 w-3.5" />
        </Link>
      )}
    </section>
  );

  return (
    <div className="space-y-4">
      {viewerIsOwner && canEdit && (layersWaiting > 0 || switchedOff) && (
        <p role="status" className="rounded-md border border-warn/40 bg-warn/10 p-3 text-sm">
          {t('collectorAccess.pageBanner')}{' '}
          <a href="#collector-access" className="font-medium underline">
            {t('collectorAccess.pageBannerLink')}
          </a>
        </p>
      )}

      {lendNarrowed && (
        <p role="status" className="rounded-md border border-warn/40 bg-warn/10 p-3 text-sm">
          {lendNarrowed.closed || lendNarrowed.closedSome
            ? t(lendNarrowed.closed ? 'collectorAccess.narrowedClosedBanner' : 'collectorAccess.narrowedClosedSomeBanner', {
                name: lendNarrowed.setterName || t('collectorAccess.narrowedUnknownName'),
              })
            : t('collectorAccess.narrowedBanner', {
                name: lendNarrowed.setterName || t('collectorAccess.narrowedUnknownName'),
                what: t(
                  lendNarrowed.ownRecords && lendNarrowed.area
                    ? 'collectorAccess.narrowedBoth'
                    : lendNarrowed.area
                      ? 'collectorAccess.narrowedArea'
                      : 'collectorAccess.narrowedOwn',
                ),
              })}
          {viewerIsOwner && canEdit && (
            <>
              {' '}
              {t('collectorAccess.narrowedOwnerHint')}{' '}
              <a href="#collector-access" className="font-medium underline">
                {t('collectorAccess.pageBannerLink')}
              </a>
            </>
          )}
        </p>
      )}

      <section className="rounded-md border border-border bg-surface-1 p-4">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-violet-700/90 text-white"
          >
            <ClipboardList className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-2xs font-medium uppercase tracking-wide text-muted">{t('collectorAccess.openKind')}</p>
            {title ? <h2 className="text-base font-semibold text-ink-0">{title}</h2> : null}
            <p className="mt-0.5 text-sm text-muted">{t('collectorAccess.openIntro')}</p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Link
            href={`/items/${itemId}/field`}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90"
          >
            {t('collectorAccess.openButton')}
          </Link>
          <button
            type="button"
            aria-expanded={showLink}
            aria-controls="collection-link-qr"
            onClick={() => setShowLink((v) => !v)}
            className="inline-flex h-9 items-center gap-2 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium hover:bg-surface-2"
          >
            <Smartphone className="h-4 w-4" />
            {t(showLink ? 'collectorAccess.hideLink' : 'collectorAccess.getLink')}
          </button>
          <Link
            href={`/items/${itemId}/voice-card`}
            className="inline-flex h-9 items-center gap-2 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium hover:bg-surface-2"
          >
            <Printer className="h-4 w-4" />
            {t('collectorAccess.voiceCardButton')}
          </Link>
        </div>
        {showLink && (
          <div id="collection-link-qr" className="mt-4 space-y-4 border-t border-border pt-4">
            <div>
              <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted">{t('collectorAccess.qrBrowserTitle')}</h3>
              <FieldHandoff path={`/items/${itemId}/field`} />
            </div>
            <div>
              <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted">{t('field.appQrTitle')}</h3>
              <p className="mb-3 text-xs text-muted">{t('field.appQrIntro')}</p>
              <FieldHandoff path={`/open-in-app/${itemId}`} hint={t('field.appQrHint')} note="" />
            </div>
          </div>
        )}
      </section>

      <CollectorAccessPanel
        itemId={itemId}
        data={initial}
        canEdit={canEdit}
        switchedOff={switchedOff}
        inherited={inherited}
        layersWaiting={layersWaiting}
        waitingLayers={waitingLayers}
        hiddenLayers={hiddenLayers}
        viewerIsOwner={viewerIsOwner}
        layerList={
          layerSummary ? (
            <LayerAccessSummary
              summary={layerSummary}
              actions={collectorActionsOf(initial)}
              mapId={hasMap ? (initial.mapId as string) : undefined}
            />
          ) : null
        }
      />

      {layerSummary || bindings.length > 0 || Object.keys(initial.layerForms ?? {}).length > 0 ? (
        <FormsPanel
          itemId={itemId}
          data={initial}
          canEdit={canEdit}
          layers={
            layerSummary
              ? layerSummary.rows
                  .filter((r) => r.state !== 'view-only' || (r.ownEditors ?? 0) > 0)
                  .map((r) => ({ ref: r.ref, title: r.title }))
              : [
                  ...bindings.map(([key]) => ({ ref: `|${key}`, title: key })),
                  ...Object.keys(initial.layerForms ?? {}).map((ref) => ({ ref, title: ref.split('|')[1] ?? ref })),
                ]
          }
        />
      ) : null}

      <EntryPanel itemId={itemId} data={initial} canEdit={canEdit} />

      {showLocation ? (
        <>
          {noShapes ? (
            <p className="rounded-md border border-border bg-surface-1 p-3 text-xs text-muted">{t('collectorAccess.noShapeNote')}</p>
          ) : null}

          <GpsAccuracyPanel itemId={itemId} data={initial} canEdit={canEdit} />

          <ConfirmLocationPanel itemId={itemId} data={initial} canEdit={canEdit} />

          <TapButtonsPanel itemId={itemId} data={initial} canEdit={canEdit} />
        </>
      ) : null}

      {mapSection}

      {hasMap ? <NetworkPanel itemId={itemId} data={initial} canEdit={canEdit} /> : null}

      {hasMap ? <OfflineAreasPanel itemId={itemId} data={initial} canEdit={canEdit} /> : null}
    </div>
  );
}

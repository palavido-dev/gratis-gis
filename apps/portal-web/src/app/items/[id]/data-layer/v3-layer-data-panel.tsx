// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useFormat } from '@/lib/i18n/format';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  parseAnalyzeToolId,
  type AnalyzeToolId,
} from '@/lib/analyze-tool-ids';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Database,
  FlaskConical,
  Map as MapIcon,
  Plus,
  Table2,
  Upload,
} from 'lucide-react';
import type { DataLayerSublayer } from '@gratis-gis/shared-types';
import {
  UploadProgressPanel,
  uploadWithProgress,
  type UploadBusy,
} from '@/components/upload-progress-panel';
import { useT } from '@/lib/i18n/locale-context';
import { StorageFullError } from '@/lib/storage-limit';
import {
  importStreamErrorText,
  readImportStreamResult,
  type ImportStreamDone,
} from '@/lib/import-stream-result';
import { needsServerGdalStage } from '@/lib/server-gdal-stage';
import { detectFormat } from '@/lib/spatial-import';
import {
  resumableUpload,
  resumableUploadErrorText,
} from '@/lib/resumable-upload';
import { V3FeatureBrowser } from './v3-feature-browser';
import { SyncConflictsPanel } from './sync-conflicts-panel';
import { LayerFeedPanel } from './layer-feed-panel';
import { AddToMapButton } from '../add-to-map-button';

/** Layer schema preview returned by `/ingest/stage` (same shape as the wizard). */
interface ProbedLayer {
  name: string;
  geometryType: string | null;
  fields: Array<{ name: string; type: string }>;
  featureCount: number;
}

interface SourceLayerPick {
  stagingId: string;
  fileName: string;
  driver: string;
  layers: ProbedLayer[];
  mode: 'replace' | 'append';
  selected: string;
}

/**
 * Files at least this big use the resumable staged upload even when
 * the direct import could read them. Smaller files keep the direct
 * path, which answers with the inserted row count right away.
 */
const RESUMABLE_MIN_BYTES = 64 * 1024 * 1024;

// Analyze (#175) lazy-loads: the DuckDB-WASM chunk is multiple MB
// and must cost nothing on detail pages where nobody analyzes.
// ssr:false because the module boots a Worker at first use.
const LayerAnalyzePanel = dynamic(
  () => import('./layer-analyze-panel').then((m) => m.LayerAnalyzePanel),
  { ssr: false },
);

// Map tab (#223): MapLibre + basemap are a real payload; only load
// when the user opens the tab. Same dynamic() treatment as Analyze.
const LayerMapPreview = dynamic(
  () => import('./layer-map-preview').then((m) => m.LayerMapPreview),
  { ssr: false },
);

/** Exclusive view inside a layer row (#223). Replaces the old
 *  Browse/Analyze toggles that could both be open at once. */
type LayerTab = 'attributes' | 'map' | 'analyze';

/**
 * Per-layer data panel for a v3 data_layer item on the detail
 * page. Lists each layer with an "Import features" button that POSTs
 * a spatial file to /items/:id/layers/:layerId/import. The server's
 * ingest controller parses via GDAL and bulk-inserts into the layer's
 * observation log, keyed by scope.
 *
 * File Geodatabase (.gdb / .gdb.zip) uses the create-wizard dialect:
 * stage via `/ingest/stage`, pick a source layer when the archive
 * has more than one, then enqueue `import-jobs` with stagingId +
 * sourceLayerName. Direct multipart import remains for single-file
 * formats (GeoJSON, KML, shapefile zip, …).
 */
interface Props {
  itemId: string;
  layers: DataLayerSublayer[];
  canEdit: boolean;
  /** Download tier (#32); hides the feature browser's export
   *  affordances for view-only shares. */
  canDownload: boolean;
}

export function V3LayerDataPanel({ itemId, layers, canEdit, canDownload }: Props) {
  const t = useT();
  if (layers.length === 0) {
    return null;
  }
  return (
    <section className="rounded-lg border border-border bg-surface-1">
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Database className="h-4 w-4 text-muted" />
        <h2 className="text-sm font-semibold text-ink-0">{t('v3Editor.dataTitle')}</h2>
        {/* Named one of the three things this panel does, and not
            the one most people arrive for. You come to the Data tab
            to look at the rows; importing is what you did once, at
            the start. */}
        <p className="text-xs text-muted">{t('v3Editor.dataIntro')}</p>
      </header>
      <ul className="divide-y divide-border">
        {layers.map((layer) => (
          <LayerRow
            key={layer.id}
            itemId={itemId}
            layer={layer}
            allLayers={layers}
            canEdit={canEdit}
            canDownload={canDownload}
          />
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------

interface RowProps {
  itemId: string;
  layer: DataLayerSublayer;
  /** Full sibling layer list -- threaded down so the feature
   *  browser's Export menu can offer a bundle that includes
   *  related tables (#109). */
  allLayers: DataLayerSublayer[];
  canEdit: boolean;
  canDownload: boolean;
}

function LayerRow({ itemId, layer, allLayers, canEdit, canDownload }: RowProps) {
  const t = useT();
  const fmt = useFormat();
  const router = useRouter();
  const searchParams = useSearchParams();
  // Busy carries the prominent upload-progress state. The previous
  // tiny inline spinner on the Import features button was easy to
  // miss while a 200 MB shapefile uploaded; now the row expands to
  // show file name, file size, real upload bytes, and a phase label
  // that flips through Uploading X% / Importing features so the user
  // can see what's happening at every step.
  const [busy, setBusy] = useState<UploadBusy | null>(null);
  // Single active tab (or null = collapsed). Tabs replace the old
  // independent Browse/Analyze toggles so only one view is open.
  const [activeTab, setActiveTab] = useState<LayerTab | null>(null);
  // Deep-link tool is captured once on mount so dismissing the guide
  // (or switching tabs) does not keep re-forcing it from the URL.
  const [deepLinkTool, setDeepLinkTool] = useState<AnalyzeToolId | null>(
    null,
  );
  const deepLinkConsumed = useRef(false);

  useEffect(() => {
    if (deepLinkConsumed.current || !canDownload) return;
    const tool = parseAnalyzeToolId(searchParams.get('tool'));
    if (!tool) return;
    const layerParam = searchParams.get('layer');
    const targetsThisRow =
      layerParam === layer.id ||
      (!layerParam && allLayers.length === 1);
    if (!targetsThisRow) return;
    deepLinkConsumed.current = true;
    setDeepLinkTool(tool);
    setActiveTab('analyze');
  }, [allLayers.length, canDownload, layer.id, searchParams]);
  const [message, setMessage] = useState<
    | { kind: 'success'; text: string }
    | { kind: 'error'; text: string }
    | null
  >(null);
  // Multi-layer GDB (and similar) after /ingest/stage: pick which
  // source layer feeds this target sublayer.
  const [sourcePick, setSourcePick] = useState<SourceLayerPick | null>(null);
  // Table-mode sublayers have no geometry column — hide Map entirely
  // rather than show an empty basemap (#223).
  const hasGeometry = Boolean(layer.geometryType);

  function selectTab(tab: LayerTab) {
    setActiveTab((prev) => (prev === tab ? null : tab));
  }
  const inputRef = useRef<HTMLInputElement | null>(null);
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  // #573: the resumable staged upload cancels through this instead.
  const uploadAbortRef = useRef<AbortController | null>(null);
  // #248: remember which import mode the user chose when they opened
  // the file picker. The native <input type="file"> dialog can't carry
  // arbitrary state in its onChange event, so we stash the mode on a
  // ref and read it back when the file is selected. Defaults to
  // 'replace' so an unexpected open (e.g. system shortcut) still
  // produces a safe re-import.
  const pendingModeRef = useRef<'replace' | 'append'>('replace');

  function cancelUpload() {
    xhrRef.current?.abort();
    xhrRef.current = null;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setBusy(null);
    setMessage(null);
  }

  async function enqueueImportJob(
    stagingId: string,
    sourceLayerName: string,
    mode: 'replace' | 'append',
  ): Promise<void> {
    const res = await fetch(
      `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(layer.id)}/import-jobs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stagingId, sourceLayerName, mode }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        text.trim() ||
          t('layerDataPanel.importJobFailed', { status: res.status }),
      );
    }
    setMessage({
      kind: 'success',
      text: t('layerDataPanel.importJobQueued', {
        sourceLayer: sourceLayerName,
        mode,
      }),
    });
    setSourcePick(null);
    router.refresh();
  }

  /**
   * File Geodatabase and large-file path: stage once (wizard dialect)
   * with the resumable upload, auto-import when the archive has a
   * single layer, otherwise ask which source layer to pull into this
   * target. Falls back to direct multipart
   * import when staging is forbidden (edit-share without publish).
   */
  async function handleStagedGdalImport(
    file: File,
    mode: 'replace' | 'append',
  ): Promise<void> {
    setBusy({
      phase: 'uploading',
      fileName: file.name,
      fileSize: file.size,
      bytesUploaded: 0,
      copy: {
        reading: {
          headline: t('layerDataPanel.probingHeadline'),
          subhead: t('layerDataPanel.probingDesc'),
        },
      },
    });
    // #573: straight to storage in parts, resumable after a drop.
    const controller = new AbortController();
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = controller;
    try {
      const out = await resumableUpload<{
        stagingId: string;
        driver: string;
        layers: ProbedLayer[];
      }>(
        file,
        (e) => {
          setBusy((prev) =>
            prev
              ? {
                  ...prev,
                  phase: e.phase,
                  bytesUploaded: e.bytesUploaded,
                  resuming: e.resumed === true,
                }
              : null,
          );
        },
        { signal: controller.signal },
      );
      uploadAbortRef.current = null;
      if (!out.layers.length) {
        setMessage({
          kind: 'error',
          text: t('layerDataPanel.probeNoLayers'),
        });
        return;
      }
      if (out.layers.length === 1) {
        setBusy({
          phase: 'reading',
          fileName: file.name,
          fileSize: file.size,
          bytesUploaded: file.size,
          copy: {
            reading: {
              headline: t('layerDataPanel.importingHeadline'),
              subhead: t('layerDataPanel.importJobEnqueueDesc'),
            },
          },
        });
        await enqueueImportJob(out.stagingId, out.layers[0]!.name, mode);
        return;
      }
      setSourcePick({
        stagingId: out.stagingId,
        fileName: file.name,
        driver: out.driver,
        layers: out.layers,
        mode,
        selected: out.layers[0]!.name,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      const msg = (err as Error).message || t('layerDataPanel.uploadFailed');
      // Staging requires can_publish_items. An edit-share that can
      // still POST .../import may succeed for single-layer archives.
      if (/\b403\b|Forbidden|contributor or admin/i.test(msg)) {
        setBusy(null);
        await handleDirectImport(file, mode);
        return;
      }
      setMessage({
        kind: 'error',
        text: resumableUploadErrorText(err, t) || t('layerDataPanel.uploadFailed'),
      });
    } finally {
      setBusy(null);
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
    }
  }

  // #248: import mode threaded through handleFile. Default is replace
  // (the safe re-import-the-truth flow from #244). Append is opt-in
  // via the split-button dropdown -- mostly useful when stitching
  // monthly drops into a growing layer or merging two source files
  // with non-overlapping content.
  async function handleDirectImport(file: File, mode: 'replace' | 'append') {
    setBusy({
      phase: 'uploading',
      fileName: file.name,
      fileSize: file.size,
      bytesUploaded: 0,
      // Subhead copy is tuned for the ingest phase (PostGIS bulk
      // insert, possibly hundreds of thousands of rows) rather than
      // the wizard's "GDAL is listing layers" probe phase.
      copy: {
        reading: {
          headline:
            mode === 'append'
              ? t('layerDataPanel.appendingHeadline')
              : t('layerDataPanel.importingHeadline'),
          subhead:
            mode === 'append'
              ? t('layerDataPanel.appendingDesc')
              : t('layerDataPanel.importingDesc'),
        },
      },
    });
    try {
      // #244: replace is the default; #248: append is the opt-in
      // split-button dropdown choice. The endpoint accepts both; we
      // just forward whichever mode the caller picked.
      // The endpoint streams NDJSON and reports a failure after the
      // first line only as an `error` event under status 200, so the
      // result is read from the terminal event, not the status.
      const out = await uploadWithProgress<ImportStreamDone>(
        `/api/portal/items/${itemId}/layers/${layer.id}/import?mode=${mode}`,
        file,
        (e) => {
          setBusy((prev) =>
            prev
              ? { ...prev, phase: e.phase, bytesUploaded: e.bytesUploaded }
              : null,
          );
        },
        xhrRef,
        readImportStreamResult,
        importStreamErrorText,
      );
      xhrRef.current = null;
      const replacedSuffix =
        out.mode === 'replace' && typeof out.replaced === 'number' && out.replaced > 0
          ? ` (replaced ${fmt.number(out.replaced)})`
          : '';
      setMessage({
        kind: 'success',
        text: `${fmt.number(out.inserted)} feature${
          out.inserted === 1 ? '' : 's'
        } ${out.mode === 'append' ? 'appended' : 'imported'} from ${file.name} (${out.driver})${replacedSuffix}`,
      });
      // Refresh the server-rendered detail page so featureCount /
      // bbox on the header match the new state.
      router.refresh();
    } catch (err) {
      // Cancellations come through here; don't tag those as errors.
      if ((err as Error).name === 'AbortError') {
        // No-op; cancelUpload already cleared state.
      } else {
        setMessage({
          kind: 'error',
          text:
            err instanceof StorageFullError
              ? t('storageLimit.uploadRefused')
              : (err as Error).message || t('layerDataPanel.uploadFailed'),
        });
      }
    } finally {
      setBusy(null);
      xhrRef.current = null;
    }
  }

  async function handleFile(file: File, mode: 'replace' | 'append') {
    setMessage(null);
    setSourcePick(null);
    // A large spatial file also takes the staged path, so it goes
    // straight to storage and can resume. The direct path posts the
    // whole file through the web proxy in one request (#573). CSV and
    // other tabular files keep the direct path.
    if (
      needsServerGdalStage(file.name) ||
      (detectFormat(file.name) !== 'unknown' && file.size >= RESUMABLE_MIN_BYTES)
    ) {
      await handleStagedGdalImport(file, mode);
      return;
    }
    await handleDirectImport(file, mode);
  }

  async function confirmSourcePick() {
    if (!sourcePick) return;
    setMessage(null);
    setBusy({
      phase: 'reading',
      fileName: sourcePick.fileName,
      fileSize: 0,
      bytesUploaded: 0,
      copy: {
        reading: {
          headline: t('layerDataPanel.importingHeadline'),
          subhead: t('layerDataPanel.importJobEnqueueDesc'),
        },
      },
    });
    try {
      await enqueueImportJob(
        sourcePick.stagingId,
        sourcePick.selected,
        sourcePick.mode,
      );
    } catch (err) {
      setMessage({
        kind: 'error',
        text: (err as Error).message || t('layerDataPanel.uploadFailed'),
      });
    } finally {
      setBusy(null);
    }
  }

  // The stored featureCount is stamped by the importer and a nightly
  // pass, so it drifts after edits and submissions. The data table
  // below counts live rows, so this heading asks for the same live
  // count and only falls back to the stored one while it loads or if
  // the request fails.
  const [liveCount, setLiveCount] = useState<number | null>(null);
  const [liveFailed, setLiveFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(
          `/api/portal/items/${itemId}/layers/${encodeURIComponent(layer.id)}/aggregate?agg=count`,
          { headers: { accept: 'application/json' } },
        );
        if (!res.ok) {
          if (!cancelled) setLiveFailed(true);
          return;
        }
        const body = (await res.json()) as {
          groups?: Array<{ values?: Record<string, number> }>;
        };
        const value = body.groups?.[0]?.values?.count;
        if (!cancelled && typeof value === 'number') setLiveCount(value);
      } catch {
        if (!cancelled) setLiveFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [itemId, layer.id]);
  // Nothing is shown until the live count answers: the stored number
  // is the whole layer's, which is wrong for someone limited to their
  // own rows or an area. It is only a fallback if the request fails.
  const shownCount = liveCount ?? (liveFailed ? layer.featureCount : undefined);
  // The import choice (Append or Replace) is about whether the layer
  // holds rows at all, not about how many this person may see. A
  // scoped editor with none of their own must still be offered Append,
  // so Replace is never the only way to add to other people's rows.
  const layerHasRows = Math.max(layer.featureCount ?? 0, liveCount ?? 0) > 0;

  return (
    <li className="px-3 py-2.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-ink-0">
            {layer.label}
          </p>
          <p className="text-2xs text-muted">
            <span className="uppercase">
              {layer.geometryType ?? 'table'}
            </span>
            {' · '}
            <span className="font-mono">{layer.name}</span>
            {typeof shownCount === 'number' ? (
              <>
                {' · '}
                {fmt.number(shownCount)} feature
                {shownCount === 1 ? '' : 's'}
              </>
            ) : null}
          </p>
        </div>
        {/* One sublayer onto a map. The header's "Add to map" takes
            the whole item, which is the wrong grain for a service of
            unrelated layers; only shown when there is a choice to make
            and the layer has shapes to draw. */}
        {allLayers.length > 1 && layer.geometryType ? (
          <AddToMapButton itemId={itemId} layerKey={layer.id} compact />
        ) : null}
        {/* #223: Attributes / Map / Analyze as exclusive tabs. Click
            the active tab again to collapse. Map is omitted for
            table-mode sublayers (no geometry). Analyze still gated
            on the download tier (#175 GeoParquet path). */}
        <div
          role="tablist"
          aria-label={t('layerDataPanel.tablistAria', { label: layer.label })}
          className="inline-flex h-8 overflow-hidden rounded-md border border-border"
        >
          <TabButton
            selected={activeTab === 'attributes'}
            onClick={() => selectTab('attributes')}
            title={t('layerDataPanel.attributesTabTitle')}
          >
            <Table2 className="h-3.5 w-3.5" />
            {t('layerDataPanel.attributesTab')}
          </TabButton>
          {hasGeometry ? (
            <TabButton
              selected={activeTab === 'map'}
              onClick={() => selectTab('map')}
              title={t('layerDataPanel.mapTabTitle')}
            >
              <MapIcon className="h-3.5 w-3.5" />
              {t('layerDataPanel.mapTab')}
            </TabButton>
          ) : null}
          {canDownload ? (
            <TabButton
              selected={activeTab === 'analyze'}
              onClick={() => selectTab('analyze')}
              title={t('layerDataPanel.analyzeTabTitle')}
            >
              <FlaskConical className="h-3.5 w-3.5" />
              {t('layerDataPanel.analyzeTab')}
            </TabButton>
          ) : null}
        </div>
        {canEdit ? (
          <>
            <input
              ref={inputRef}
              type="file"
              accept=".csv,.tsv,.txt,.geojson,.json,.parquet,.geoparquet,.kml,.kmz,.zip,.gdb"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f, pendingModeRef.current);
                e.target.value = '';
              }}
            />
            <ImportButtonCluster
              hasFeatures={layerHasRows}
              busy={busy !== null}
              onPickFile={(mode) => {
                pendingModeRef.current = mode;
                inputRef.current?.click();
              }}
            />
          </>
        ) : null}
      </div>
      {busy ? (
        <div className="mt-2">
          <UploadProgressPanel busy={busy} onCancel={cancelUpload} />
        </div>
      ) : null}
      {sourcePick && !busy ? (
        <div className="mt-2 rounded-md border border-border bg-surface-0 px-2.5 py-2">
          <p className="text-2xs text-ink-1">
            {t('layerDataPanel.sourceLayerPickIntro', {
              fileName: sourcePick.fileName,
              count: sourcePick.layers.length,
              driver: sourcePick.driver,
            })}
          </p>
          <label className="mt-1.5 block text-2xs font-medium text-ink-0">
            {t('layerDataPanel.sourceLayerLabel')}
            <select
              className="mt-0.5 w-full rounded border border-border bg-surface-1 px-1.5 py-1 text-xs text-ink-0"
              value={sourcePick.selected}
              onChange={(e) =>
                setSourcePick((prev) =>
                  prev ? { ...prev, selected: e.target.value } : prev,
                )
              }
            >
              {sourcePick.layers.map((pl) => (
                <option key={pl.name} value={pl.name}>
                  {pl.name}
                  {pl.geometryType ? ` · ${pl.geometryType}` : ''}
                  {typeof pl.featureCount === 'number'
                    ? ` · ${fmt.number(pl.featureCount)}`
                    : ''}
                </option>
              ))}
            </select>
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className="inline-flex items-center rounded border border-border bg-accent px-2 py-1 text-2xs font-medium text-accent-foreground hover:opacity-90"
              onClick={() => void confirmSourcePick()}
            >
              {t('layerDataPanel.sourceLayerConfirm')}
            </button>
            <button
              type="button"
              className="inline-flex items-center rounded border border-border bg-surface-1 px-2 py-1 text-2xs text-ink-1 hover:bg-surface-2"
              onClick={() => setSourcePick(null)}
            >
              {t('layerDataPanel.sourceLayerCancel')}
            </button>
          </div>
        </div>
      ) : null}
      {message ? (
        <p
          role={message.kind === 'error' ? 'alert' : undefined}
          className={`mt-1.5 inline-flex items-center gap-1 text-2xs ${
            message.kind === 'error' ? 'text-danger' : 'text-success'
          }`}
        >
          {message.kind === 'error' ? (
            <AlertTriangle className="h-3 w-3" />
          ) : (
            <Check className="h-3 w-3" />
          )}
          {message.text}
        </p>
      ) : null}
      <SyncConflictsPanel
        conflicts={layer.syncConflicts ?? []}
        itemId={itemId}
        layerId={layer.id}
        canEdit={canEdit}
      />
      {canEdit ? (
        <LayerFeedPanel itemId={itemId} layerId={layer.id} fields={layer.fields ?? []} />
      ) : null}
      {activeTab === 'attributes' ? (
        <div role="tabpanel" className="mt-2">
          <V3FeatureBrowser
            itemId={itemId}
            layer={layer}
            allLayers={allLayers}
            canEdit={canEdit}
            canDownload={canDownload}
            onRefreshCounts={() => router.refresh()}
          />
        </div>
      ) : null}
      {activeTab === 'map' && layer.geometryType ? (
        <div role="tabpanel">
          <LayerMapPreview
            itemId={itemId}
            layerId={layer.id}
            geometryType={layer.geometryType}
            bbox={layer.bbox}
            featureCount={shownCount}
          />
        </div>
      ) : null}
      {activeTab === 'analyze' ? (
        <div role="tabpanel">
          <LayerAnalyzePanel
            itemId={itemId}
            layer={layer}
            initialTool={deepLinkTool}
          />
        </div>
      ) : null}
    </li>
  );
}

function TabButton({
  selected,
  onClick,
  title,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  title: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      title={title}
      className={`inline-flex h-8 items-center gap-1.5 border-r border-border px-2 text-xs font-medium last:border-r-0 ${
        selected
          ? 'bg-surface-2 text-ink-0'
          : 'bg-surface-1 text-ink-1 hover:bg-surface-2'
      }`}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------

/**
 * #248: Import features button cluster. When the layer is empty
 * (featureCount === 0 or unknown) it's a single button -- replace
 * and append are equivalent on an empty table, so the dropdown
 * would just be noise. Once the layer has any rows the cluster
 * grows a chevron that opens a small menu offering "Append instead",
 * with replace remaining the default action of the main button.
 *
 * The cluster owns the menu open/close state but the file picker
 * itself + the upload-mode ref live in the parent LayerRow -- one
 * <input type="file"> covers both modes via pendingModeRef. Keeps
 * this component small + stateless beyond the chevron toggle.
 */
function ImportButtonCluster({
  hasFeatures,
  busy,
  onPickFile,
}: {
  hasFeatures: boolean;
  busy: boolean;
  onPickFile: (mode: 'replace' | 'append') => void;
}) {
  const t = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRootRef = useRef<HTMLDivElement | null>(null);

  // Close on outside-click so the menu doesn't linger after the user
  // drifts away. mousedown rather than click so the menu shuts before
  // a tap on the canvas registers as a click somewhere else.
  useEffect(() => {
    if (!menuOpen) return undefined;
    function onDoc(e: MouseEvent) {
      if (!menuRootRef.current) return;
      if (menuRootRef.current.contains(e.target as Node)) return;
      setMenuOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [menuOpen]);

  if (!hasFeatures) {
    return (
      <button
        type="button"
        onClick={() => onPickFile('replace')}
        disabled={busy}
        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
      >
        <Upload className="h-3.5 w-3.5" />
        {t('layerDataPanel.importFeatures')}
      </button>
    );
  }

  return (
    <div ref={menuRootRef} className="relative inline-flex">
      {/* Main button = replace (the default since #244). The
          chevron sits flush to its right and opens the alternate-mode
          menu. Border treatment matches button-group conventions:
          the main button's right edge is squared, the chevron's left
          edge is squared, so the two read as one widget. */}
      <button
        type="button"
        onClick={() => onPickFile('replace')}
        disabled={busy}
        className="inline-flex h-8 items-center gap-1.5 rounded-l-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        title={t('layerDataPanel.importReplaceTitle')}
      >
        <Upload className="h-3.5 w-3.5" />
        {t('layerDataPanel.importFeatures')}
      </button>
      <button
        type="button"
        onClick={() => setMenuOpen((v) => !v)}
        disabled={busy}
        aria-label={t('layerDataPanel.moreImportOptions')}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        className="inline-flex h-8 items-center justify-center rounded-r-md border border-l-0 border-border bg-surface-1 px-1 text-ink-1 hover:bg-surface-2 disabled:opacity-50"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      {menuOpen ? (
        <div
          role="menu"
          className="absolute right-0 top-9 z-20 w-56 rounded-md border border-border bg-surface-1 p-1 text-xs shadow-overlay"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onPickFile('append');
            }}
            className="flex w-full items-start gap-2 rounded px-2 py-1.5 text-left hover:bg-surface-2"
          >
            <Plus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-ink-0">
                {t('layerDataPanel.appendInstead')}
              </span>
              <span className="block text-2xs text-muted">
                {t('layerDataPanel.appendInsteadHint')}
              </span>
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import { ensureRasterProtocols } from '@/lib/custom-basemap';
import { ensureMapLibreWorker } from '@/lib/maplibre-runtime';
import {
  Check,
  Copy,
  Download,
  Loader2,
  RefreshCw,
  Upload as UploadIcon,
} from 'lucide-react';
import type {
  MergeCostCoefficients,
  TileLayerData,
  TileLayerOriginalFormat,
} from '@gratis-gis/shared-types';
import {
  estimateMergeSeconds,
  formatRoughDuration,
  isTileLayerData,
  sanitizeAttributionHtml,
} from '@gratis-gis/shared-types';
import { formatBytes } from '@/lib/format-bytes';
import { formatDateTime, formatRelativeTime } from '@/lib/i18n/format';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import type { SupportedLocale } from '@/lib/i18n/locales';
import { UploadError, fileKey, uploadBatch } from '@/lib/batch-upload';
import { isStorageFullFetch } from '@/lib/storage-limit';
import {
  presignErrorText,
  presignUpload,
  PresignUploadError,
  type PresignResponse,
} from '@/lib/presign-upload';
import { DemAnalysisSection } from './dem-analysis';
import { itemDataFromBody } from '@/lib/item-response';

/** What one presigned-PUT source upload produces (#199); the shape
 *  mosaic-build / mosaic-add-sources take per source. */
interface SourceDescriptor {
  storageKey: string;
  fileName: string;
  sizeBytes: number;
}

/** Raster-only extensions eligible for mosaicking. Pre-tiled
 *  packages (.pmtiles / .mbtiles / .zip) stay single-file: there
 *  is no raster to compose. */
function isMosaicSource(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.tif') ||
    lower.endsWith('.tiff') ||
    lower.endsWith('.geotiff') ||
    lower.endsWith('.cog') ||
    lower.endsWith('.jp2')
  );
}

/**
 * Detail-page editor for tile_layer items (#179). Three states:
 *
 *   1. No file uploaded yet: shows an upload affordance + the
 *      list of supported formats (PMTiles in v1).
 *   2. Upload in progress: shows the file name + a progress bar.
 *   3. File uploaded and metadata extracted: shows the metadata
 *      (file size, zoom range, bbox, tile type, attribution) +
 *      a map preview rendered through the pmtiles protocol +
 *      a copyable tile URL for use in basemaps.
 *
 * Replace-file: the existing item can have its bytes swapped by
 * uploading a new file. The old MinIO object is left in place;
 * we'd want a cleanup pass eventually but for v1 the orphan
 * accounting on the storage card surfaces it.
 *
 * Map preview uses MapLibre GL's pmtiles protocol plugin
 * (registered once per page load). For raster tile types we add a
 * raster source + layer; for vector (mvt) we add a vector source
 * and a thin debug fill layer so the user at least sees that
 * tiles are being served, even if they haven't authored a style
 * yet. A future iteration could probe the vector layers and
 * render a meaningful default style.
 */
interface Props {
  itemId: string;
  initial: TileLayerData;
  canEdit: boolean;
}

export function TileLayerEditor({ itemId, initial, canEdit }: Props) {
  const locale = useLocale();
  const t = useT();
  const [data, setData] = useState<TileLayerData>(initial);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // #199 mosaic state: worker ETA for the running build, resumable
  // uploads (keyed by name|size|mtime), and the partial-failure
  // recovery offer. Mirrors the point-cloud panel.
  const [buildEta, setBuildEta] = useState<string | null>(null);
  const uploadedRef = useRef(new Map<string, SourceDescriptor>());
  const limitsRef = useRef<MergeCostCoefficients | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [pendingRetry, setPendingRetry] = useState<{
    files: File[];
    endpoint: 'mosaic-build' | 'mosaic-add-sources';
    uploadedCount: number;
  } | null>(null);

  const building = data.processingState === 'building';
  const buildFailed = data.processingState === 'failed';

  // Poll the item while the pyramid build is in flight.  States
  // that should trigger refresh: 'cog-ready' (waiting for the
  // worker to pick it up), 'tiling' (job is running), and #199
  // 'building' (the mosaic worker is composing sources).
  // Terminal states ('pmtiles-ready', 'tiling-failed', 'failed')
  // don't trigger polling.  Polling stops when the component
  // unmounts OR when the state advances out of a transient value.
  const transientState =
    data.processingState === 'cog-ready' ||
    data.processingState === 'tiling' ||
    data.processingState === 'building';
  useEffect(() => {
    if (!transientState) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await fetch(`/api/portal/items/${itemId}`, {
          credentials: 'include',
        });
        if (!res.ok) return;
        const next = itemDataFromBody(await res.json());
        if (cancelled) return;
        if (next && isTileLayerData(next)) {
          // Most ticks return a payload identical to what we already
          // hold, just as a fresh object.  Adopting that new identity
          // re-rendered everything keyed on `data`, most painfully the
          // TilePreview effect, which tears down and recreates its
          // whole MapLibre map, so the preview flashed every 5s for
          // the duration of a pyramid build.  Keep the old object when
          // the content is unchanged; stableStringify makes the
          // comparison independent of server key ordering.
          setData((prev) =>
            stableStringify(prev) === stableStringify(next) ? prev : next,
          );
        }
      } catch {
        /* network blips are fine; next tick will retry */
      }
    };
    // Poll every 5s while transient; the worker's own loop is
    // 10s so we'll sometimes refresh just after a state change.
    const id = window.setInterval(() => void tick(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [itemId, transientState]);

  async function retryPyramid() {
    setRetrying(true);
    setRetryError(null);
    try {
      const res = await fetch(
        `/api/portal/items/${itemId}/tile-layer/retry-pyramid`,
        { method: 'POST', credentials: 'include' },
      );
      if (!res.ok) {
        // A refused retry used to look exactly like nothing happened.
        setRetryError(t('tileLayerEditor.errRetryHttp', { status: res.status }));
        return;
      }
      const body = (await res.json()) as { data?: unknown };
      if (body.data && isTileLayerData(body.data)) {
        setData(body.data);
      }
    } catch {
      setRetryError(t('tileLayerEditor.errNetwork'));
    } finally {
      setRetrying(false);
    }
  }

  // Register the pmtiles and cog protocols through the shared
  // helper.  Registration is global state on the maplibregl
  // singleton, idempotent, and must OUTLIVE this editor: an unmount
  // cleanup used to call removeProtocol here while the global
  // registration guards elsewhere (map-canvas, custom-basemap)
  // stayed set, so after visiting a tile-layer page every later map
  // surface in the same SPA session failed with "URL scheme not
  // supported" until a hard reload.  Leaving the schemes registered
  // matches every other map surface.
  useEffect(() => {
    ensureRasterProtocols();
  }, []);

  async function pickFile() {
    fileInputRef.current?.click();
  }

  async function onFileChange(ev: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(ev.target.files ?? []);
    // Reset the input so the same file can be selected twice (a
    // re-upload of the same name shouldn't be silently ignored).
    ev.target.value = '';
    if (files.length === 0) return;
    // #199: several files picked at once become one mosaic. One
    // file keeps the original single-upload path untouched.
    if (files.length > 1) {
      await runMosaic(files, 'mosaic-build');
      return;
    }
    const file = files[0]!;
    const lower = file.name.toLowerCase();
    // Supported: pre-tiled containers + raw raster inputs that
    // the api converts to COG at ingest (then a background
    // worker bakes a PMTiles pyramid).
    const supported =
      lower.endsWith('.pmtiles') ||
      lower.endsWith('.mbtiles') ||
      lower.endsWith('.zip') ||
      lower.endsWith('.tif') ||
      lower.endsWith('.tiff') ||
      lower.endsWith('.geotiff') ||
      lower.endsWith('.cog') ||
      lower.endsWith('.jp2');
    if (!supported) {
      if (lower.endsWith('.tpk') || lower.endsWith('.tpkx')) {
        setUploadError(t('tileLayerEditor.errTpkRoadmap'));
      } else if (lower.endsWith('.ecw') || lower.endsWith('.sid')) {
        setUploadError(
          t('tileLayerEditor.errProprietaryFormat', {
            format: lower.endsWith('.ecw') ? 'ECW' : 'MrSID',
          }),
        );
      } else {
        setUploadError(t('tileLayerEditor.errSupportedFormats'));
      }
      return;
    }
    // Pre-flight space check before bothering with the presigned
    // URL.  The api reports back whether the upload + COG
    // conversion + (eventual) PMTiles pyramid will fit on the
    // host's free disk.  Failing here saves megabytes of wasted
    // PUT traffic.
    setUploadError(null);
    try {
      const spaceRes = await fetch('/api/portal/tile-layer/check-space', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: file.name,
          sizeBytes: file.size,
        }),
      });
      if (spaceRes.ok) {
        const body = (await spaceRes.json()) as {
          ok: boolean;
          reason?: string;
        };
        if (!body.ok) {
          setUploadError(
            body.reason ?? t('tileLayerEditor.errDiskSpace'),
          );
          return;
        }
      }
      // 4xx / 5xx: fail-open and let the real upload surface the
      // error.  The space check is best-effort.
    } catch {
      /* network / parse failure - fail-open, real upload will catch issues */
    }
    await runUpload(file);
  }

  async function runUpload(file: File) {
    setUploadError(null);
    setUploadProgress(0);
    setUploading(true);
    try {
      // 1) Ask the api for a presigned PUT. The declared size is what
      // the server checks against the per-kind cap and signs into the
      // URL, so an over-cap file is refused here with the server's own
      // message rather than compared client-side afterwards. A refusal
      // throws and is shown by the catch below.
      const presign = await presignUpload({
        kind: 'item-tile-layer',
        contentType: 'application/octet-stream',
        sizeBytes: file.size,
      });

      // 2) PUT the bytes to MinIO, tracking progress through an
      // XHR (fetch doesn't expose upload progress). XHR is the
      // baseline; we'd switch to fetch+stream if the browser
      // matrix ever drops XHR.
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            setUploadProgress(Math.round((e.loaded / e.total) * 100));
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else {
            reject(
              new Error(
                t('tileLayerEditor.errUploadHttp', {
                  status: xhr.status,
                }),
              ),
            );
          }
        };
        xhr.onerror = () =>
          reject(new Error(t('tileLayerEditor.errUploadNetwork')));
        xhr.open('PUT', presign.uploadUrl);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.send(file);
      });

      // 3) Tell the api to finalize: read the PMTiles header
      // from the uploaded file, extract metadata, persist on the
      // item. This is where the slow header-parse happens; we
      // already showed 100% so the user sees that the bytes are
      // done and we're just reading the header.
      setUploadProgress(100);
      const finalizeRes = await fetch(
        `/api/portal/items/${itemId}/tile-layer/finalize`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            storageKey: presign.key,
            storageUrl: presign.publicUrl,
            fileName: file.name,
            sizeBytes: file.size,
          }),
        },
      );
      if (!finalizeRes.ok) {
        let msg = t('tileLayerEditor.errFinalizeHttp', {
          status: finalizeRes.status,
        });
        if (await isStorageFullFetch(finalizeRes)) {
          setUploadError(t('storageLimit.uploadRefused'));
          return;
        }
        try {
          const body = (await finalizeRes.json()) as { message?: unknown };
          if (typeof body.message === 'string') msg = body.message;
        } catch {
          /* keep fallback */
        }
        setUploadError(msg);
        return;
      }
      const body = (await finalizeRes.json()) as { data: TileLayerData };
      setData(body.data);
    } catch (err) {
      setUploadError(
        err instanceof Error
          ? err.message
          : t('tileLayerEditor.errUploadFailed'),
      );
    } finally {
      setUploading(false);
      setUploadProgress(0);
    }
  }

  // ---------------------- imagery mosaic (#199) ----------------------

  function onAddImages(ev: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(ev.target.files ?? []);
    ev.target.value = '';
    if (files.length === 0) return;
    void runMosaic(files, 'mosaic-add-sources');
  }

  /** Deployment-wide cost coefficients, fetched once per mount.
   *  Failure is non-fatal: the server re-checks at enqueue. */
  async function mosaicLimits(): Promise<MergeCostCoefficients | null> {
    if (limitsRef.current) return limitsRef.current;
    try {
      const res = await fetch('/api/portal/tile-layer/mosaic-limits');
      if (!res.ok) return null;
      limitsRef.current = (await res.json()) as MergeCostCoefficients;
      return limitsRef.current;
    } catch {
      return null;
    }
  }

  /** Total bytes + image count the build will actually process:
   *  adding to an existing mosaic re-composes over the FULL set,
   *  and a single-file layer's original counts as one source. */
  function mosaicWorkload(
    files: File[],
    endpoint: 'mosaic-build' | 'mosaic-add-sources',
  ): { bytes: number; tiles: number } {
    let bytes = files.reduce((n, f) => n + f.size, 0);
    let tiles = files.length;
    if (endpoint === 'mosaic-add-sources') {
      const existing = data.sources ?? [];
      if (existing.length > 0) {
        bytes += existing.reduce((n, s) => n + s.sizeBytes, 0);
        tiles += existing.length;
      } else if (data.cogStorageKey || data.storageKey) {
        bytes += data.cogSizeBytes ?? data.sizeBytes ?? 0;
        tiles += 1;
      }
    }
    return { bytes, tiles };
  }

  /** One presigned PUT, mirroring the single-file path but with
   *  batch-friendly error semantics: terminal refusals are
   *  non-retryable UploadErrors, network blips retry. */
  async function mosaicUploadOne(file: File): Promise<SourceDescriptor> {
    // Over-cap refusal happens server-side against the declared size;
    // it arrives as a non-retryable 400 with the cap in the message.
    let presign: PresignResponse;
    try {
      presign = await presignUpload({
        kind: 'item-tile-layer',
        contentType: 'application/octet-stream',
        sizeBytes: file.size,
      });
    } catch (err) {
      if (err instanceof PresignUploadError) {
        throw new UploadError(presignErrorText(err, t, err.message), err.retryable);
      }
      throw new UploadError(
        presignErrorText(err, t, t('tileLayerEditor.errCouldNotStartUpload')),
        true,
      );
    }
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else
          reject(
            new Error(
              t('tileLayerEditor.errUploadHttp', { status: xhr.status }),
            ),
          );
      };
      xhr.onerror = () =>
        reject(new Error(t('tileLayerEditor.errUploadNetwork')));
      xhr.open('PUT', presign.uploadUrl);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.send(file);
    });
    return { storageKey: presign.key, fileName: file.name, sizeBytes: file.size };
  }

  /** Upload N images (resumable, continue-on-failure) and queue the
   *  mosaic build. Mirrors the point-cloud panel's runBuild. */
  async function runMosaic(
    files: File[],
    endpoint: 'mosaic-build' | 'mosaic-add-sources',
  ) {
    setUploadError(null);
    setPendingRetry(null);
    const bad = files.find((f) => !isMosaicSource(f.name));
    if (bad) {
      setUploadError(
        t('tileLayerEditor.errMosaicNotImagery', { name: bad.name }),
      );
      return;
    }
    // #205 rule: refuse an impossible build BEFORE uploading
    // gigabytes. The server enforces the same model at enqueue.
    const limits = await mosaicLimits();
    if (limits) {
      const { bytes, tiles } = mosaicWorkload(files, endpoint);
      const sec = estimateMergeSeconds(bytes, tiles, limits);
      if (sec > limits.ceilingSec) {
        setUploadError(
          t('tileLayerEditor.errMosaicTooLarge', {
            tiles,
            bytes: formatBytes(bytes),
            duration: formatRoughDuration(sec),
          }),
        );
        return;
      }
    }
    setUploading(true);
    setProgressLabel(
      t('tileLayerEditor.progressUploadingImages', {
        count: files.length,
      }),
    );
    try {
      const outcome = await uploadBatch(files, {
        uploadOne: mosaicUploadOne,
        alreadyDone: uploadedRef.current,
        concurrency: 3,
        retries: 3,
        onFileDone: (done, total) =>
          setProgressLabel(
            t('tileLayerEditor.progressUploadedOf', { done, total }),
          ),
      });
      for (const s of outcome.succeeded) {
        uploadedRef.current.set(fileKey(s.file), s.descriptor);
      }
      if (outcome.failed.length > 0) {
        const names = outcome.failed
          .slice(0, 3)
          .map((f) => `"${f.file.name}"`)
          .join(', ');
        setUploadError(
          t('tileLayerEditor.errPartialUpload', {
            failed: outcome.failed.length,
            total: files.length,
            names: `${names}${outcome.failed.length > 3 ? ', ...' : ''}`,
          }) +
            ' ' +
            outcome.failed[0]!.error,
        );
        setPendingRetry({
          files,
          endpoint,
          uploadedCount: outcome.succeeded.length,
        });
        return;
      }
      // Descriptors in picked-file order: where images overlap, the
      // LAST one wins in the composed mosaic.
      const sources = files
        .map((f) => uploadedRef.current.get(fileKey(f)))
        .filter((s): s is SourceDescriptor => Boolean(s));
      await startMosaic(sources, endpoint, files);
    } finally {
      setUploading(false);
      setProgressLabel(null);
    }
  }

  async function startMosaic(
    sources: SourceDescriptor[],
    endpoint: 'mosaic-build' | 'mosaic-add-sources',
    /** The picked files, when known, so a failed start can be retried
     *  from the uploaded cache instead of leaving the page idle. */
    files?: File[],
  ) {
    const offerRetry = () => {
      if (files) {
        setPendingRetry({ files, endpoint, uploadedCount: sources.length });
      }
    };
    let res: Response;
    try {
      res = await fetch(
        `/api/portal/items/${itemId}/tile-layer/${endpoint}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sources }),
        },
      );
    } catch {
      // Callers run this with `void`, so a rejection here used to be
      // unhandled: the spinner stopped with no message and no retry.
      setUploadError(t('tileLayerEditor.errNetwork'));
      offerRetry();
      return;
    }
    if (!res.ok) {
      let msg = t('tileLayerEditor.errMosaicStartHttp', {
        status: res.status,
      });
      try {
        const body = (await res.json()) as { message?: unknown };
        if (typeof body.message === 'string') msg = body.message;
      } catch {
        /* keep fallback */
      }
      setUploadError(msg);
      offerRetry();
      return;
    }
    const body = (await res.json()) as { humanEstimate?: unknown };
    setBuildEta(
      typeof body.humanEstimate === 'string' ? body.humanEstimate : null,
    );
    uploadedRef.current.clear();
    setPendingRetry(null);
    await refreshItem();
  }

  /** Re-run the whole batch; already-uploaded files resume via the
   *  uploadedRef cache, so only the failures transfer again. */
  async function retryFailedUploads() {
    const p = pendingRetry;
    if (!p) return;
    await runMosaic(p.files, p.endpoint);
  }

  /** Start the build with just the images that made it. */
  async function buildWithUploaded() {
    const p = pendingRetry;
    if (!p) return;
    const sources = p.files
      .map((f) => uploadedRef.current.get(fileKey(f)))
      .filter((s): s is SourceDescriptor => Boolean(s));
    if (sources.length === 0) return;
    setUploadError(null);
    setPendingRetry(null);
    await startMosaic(sources, p.endpoint, p.files);
  }

  /** Failed-build retry over the retained sources; addedAt is
   *  preserved server-side for already-registered keys. */
  async function retryMosaicBuild() {
    const sources = (data.sources ?? []).map((s) => ({
      storageKey: s.storageKey,
      fileName: s.fileName,
      sizeBytes: s.sizeBytes,
    }));
    if (sources.length === 0) return;
    setRetrying(true);
    try {
      await startMosaic(sources, 'mosaic-build');
    } finally {
      setRetrying(false);
    }
  }

  async function refreshItem() {
    try {
      const res = await fetch(`/api/portal/items/${itemId}`, {
        credentials: 'include',
      });
      if (!res.ok) return;
      const next = itemDataFromBody(await res.json());
      if (next && isTileLayerData(next)) {
        setData(next);
      }
    } catch {
      /* the poll will catch up */
    }
  }

  async function copyTileUrl() {
    if (!data.tileUrl) return;
    try {
      await navigator.clipboard.writeText(data.tileUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard not allowed; the input field is still selectable */
    }
  }

  const ready = isTileLayerData(data) && data.storageUrl.length > 0;

  return (
    <div className="space-y-4">
      {/* File / upload card */}
      <section className="overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card">
        <div className="border-b border-border bg-surface-2 px-4 py-3">
          <h3 className="text-sm font-medium text-ink-0">Imagery or tile file</h3>
          <p className="mt-0.5 text-xs text-muted">
            Upload map imagery or a ready-made tile package.
            Accepted: <strong>.pmtiles</strong>,{' '}
            <strong>.mbtiles</strong>, a <strong>.zip</strong> of
            map tiles, or plain imagery as <strong>.tif</strong> /{' '}
            <strong>.tiff</strong> / <strong>.geotiff</strong>,{' '}
            <strong>.cog</strong>, <strong>.jp2</strong>.
            Pick several images at once and they become one
            seamless mosaic. Everything is prepared automatically
            so maps can display it quickly. TPK / TPKX, ECW, and
            MrSID aren&rsquo;t supported.
          </p>
        </div>
        <div className="space-y-3 p-4 text-sm">
          {ready ? (
            <div className="space-y-1.5">
              <div className="flex items-baseline gap-2 text-ink-0">
                <span className="font-medium">{data.fileName}</span>
                <span className="text-xs text-muted">
                  {formatBytes(data.sizeBytes)}
                </span>
              </div>
              {(data.sources?.length ?? 0) > 0 ? (
                <p className="text-xs text-muted">
                  Built by combining {data.sources!.length} images.
                  The originals are kept, so more can be added.
                </p>
              ) : null}
              {data.name || data.description ? (
                <p className="text-xs text-muted">
                  {data.name ? <strong>{data.name}</strong> : null}
                  {data.name && data.description ? ' — ' : ''}
                  {data.description ?? null}
                </p>
              ) : null}
            </div>
          ) : building ? null : (
            <p className="text-xs text-muted">
              No tile file uploaded yet.
            </p>
          )}
          {/* #199: mosaic build lifecycle. Lives here rather than
              in the pyramid card because a FRESH mosaic has no
              served file yet (ready is false) and the pyramid card
              only exists after one. */}
          {building ? (
            <div className="flex items-start gap-2 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs text-ink-1">
              <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-info" />
              <span className="text-info/80">
                <span className="font-medium text-info">
                  {t('tileLayerEditor.progressCombining', {
                    count: data.sources?.length ?? '',
                  })}
                </span>{' '}
                {buildEta
                  ? `${t('tileLayerEditor.progressEstimated', { eta: buildEta })} `
                  : ''}
                {ready
                  ? t('tileLayerEditor.progressKeepCurrent')
                  : t('tileLayerEditor.progressPageUpdates')}
              </span>
            </div>
          ) : null}
          {buildFailed ? (
            <div className="space-y-2">
              <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-ink-1">
                <span className="font-medium text-warn">
                  {t('tileLayerEditor.statusMosaicFailedLead')}
                </span>
                <span className="text-warn/80">
                  {data.processingError ??
                    t('tileLayerEditor.statusMosaicFailedFallback')}{' '}
                  {t('tileLayerEditor.statusMosaicFailedKept')}
                </span>
              </div>
              {canEdit && (data.sources?.length ?? 0) > 0 ? (
                <button
                  type="button"
                  onClick={() => void retryMosaicBuild()}
                  disabled={retrying || uploading}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 py-1.5 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-40"
                >
                  {retrying
                    ? t('tileLayerEditor.retryStarting')
                    : t('tileLayerEditor.retryTryBuildAgain')}
                </button>
              ) : null}
            </div>
          ) : null}
          {ready ? (
            /* Download for desktop GIS (QGIS, others): the same
               bytes maps stream, served as a named file. Raster
               items offer the GeoTIFF (the archival master, ideal
               for desktop use); pre-tiled uploads offer the tile
               package itself. */
            <div className="flex flex-wrap items-center gap-2">
              {data.cogStorageKey ? (
                <a
                  href={`/api/portal/tile-layer/${itemId}/file.cog?download=1`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2"
                >
                  <Download className="h-4 w-4" />
                  Download image (GeoTIFF)
                </a>
              ) : (
                <a
                  href={`/api/portal/tile-layer/${itemId}/file?download=1`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2"
                >
                  <Download className="h-4 w-4" />
                  Download file
                </a>
              )}
            </div>
          ) : null}
          {canEdit ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void pickFile()}
                disabled={uploading || building}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
              >
                {uploading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : ready ? (
                  <RefreshCw className="h-4 w-4" />
                ) : (
                  <UploadIcon className="h-4 w-4" />
                )}
                {uploading
                  ? (progressLabel ??
                    t('tileLayerEditor.progressUploadingPct', {
                      pct: uploadProgress,
                    }))
                  : ready
                    ? 'Replace file'
                    : 'Upload file'}
              </button>
              {/* #199: extend an existing raster layer with more
                  images. Hidden for vector packages (nothing to
                  compose) and elevation layers (terrain composes
                  per map through the elevation stack instead). */}
              {ready &&
              !data.dem &&
              data.kind !== 'vector' &&
              (data.cogStorageKey || (data.sources?.length ?? 0) > 0) ? (
                <button
                  type="button"
                  onClick={() => addInputRef.current?.click()}
                  disabled={uploading || building}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2 disabled:opacity-50"
                >
                  <UploadIcon className="h-4 w-4" />
                  Add more images
                </button>
              ) : null}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".pmtiles,.mbtiles,.zip,.tif,.tiff,.geotiff,.cog,.jp2"
                onChange={(e) => void onFileChange(e)}
                className="hidden"
              />
              <input
                ref={addInputRef}
                type="file"
                multiple
                accept=".tif,.tiff,.geotiff,.cog,.jp2"
                onChange={onAddImages}
                className="hidden"
              />
            </div>
          ) : null}
          {uploadError ? (
            <p className="text-xs text-danger" role="alert">
              {uploadError}
            </p>
          ) : null}
          {pendingRetry ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void retryFailedUploads()}
                disabled={uploading}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 py-1.5 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-40"
              >
                {t('tileLayerEditor.retryFailedImages')}
              </button>
              {pendingRetry.uploadedCount > 0 ? (
                <button
                  type="button"
                  onClick={() => void buildWithUploaded()}
                  disabled={uploading}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 py-1.5 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-40"
                >
                  {t('tileLayerEditor.retryStartWithUploaded', {
                    count: pendingRetry.uploadedCount,
                  })}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      {/* Pyramid build status (only present for raster-uploaded
          items that go through the COG -> PMTiles bridge).      */}
      {ready && data.processingState ? (
        <section className="overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card">
          <div className="border-b border-border bg-surface-2 px-4 py-3">
            <h3 className="text-sm font-medium text-ink-0">
              Processing status
            </h3>
            <p className="mt-0.5 text-xs text-muted">
              Your image works on maps right away. In the
              background we also prepare a faster version for
              smooth panning and zooming; maps switch to it
              automatically when it&rsquo;s ready.
            </p>
          </div>
          <div className="space-y-2 p-4 text-sm">
            {data.processingState === 'ready' ? (
              <div className="flex items-start gap-2 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-xs text-ink-1">
                <span className="font-medium text-success">
                  {t('tileLayerEditor.statusReadyLead')}
                </span>
                <span className="text-success/80">
                  {data.dem
                    ? t('tileLayerEditor.statusReadyDemBody')
                    : t('tileLayerEditor.statusReadyBody')}
                </span>
              </div>
            ) : null}
            {data.processingState === 'cog-ready' ? (
              <div className="flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-xs text-ink-1">
                <span className="font-medium">
                  {t('tileLayerEditor.statusWaitingLead')}
                </span>
                <span className="text-muted">
                  {t('tileLayerEditor.statusWaitingBody')}
                </span>
              </div>
            ) : null}
            {data.processingState === 'tiling' ? (
              <div className="flex items-start gap-2 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs text-ink-1">
                <span className="font-medium text-info">
                  {t('tileLayerEditor.statusOptimizingLead')}
                </span>
                <span className="text-info/80">
                  {t('tileLayerEditor.statusOptimizingBody')}
                  {data.tilingStartedAt
                    ? t('tileLayerEditor.statusOptimizingStarted', {
                        when: humanDate(data.tilingStartedAt, locale),
                      })
                    : ''}
                </span>
              </div>
            ) : null}
            {data.processingState === 'pmtiles-ready' ? (
              <div className="flex items-start gap-2 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-xs text-ink-1">
                <span className="font-medium text-success">
                  {t('tileLayerEditor.statusReadyLead')}
                </span>
                <span className="text-success/80">
                  {t('tileLayerEditor.statusOptimizedBody', {
                    finished: data.tilingCompletedAt
                      ? t('tileLayerEditor.statusOptimizedFinished', {
                          when: humanDate(
                            data.tilingCompletedAt,
                            locale,
                          ),
                        })
                      : '',
                    size:
                      data.cogSizeBytes !== undefined
                        ? formatBytes(data.cogSizeBytes)
                        : t('tileLayerEditor.statusSizeUnknown'),
                  })}
                </span>
              </div>
            ) : null}
            {data.processingState === 'tiling-failed' ? (
              <div className="space-y-2">
                <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-ink-1">
                  <span className="font-medium text-warn">
                    {t('tileLayerEditor.statusSpeedupFailedLead')}
                  </span>
                  <span className="text-warn/80">
                    {t('tileLayerEditor.statusSpeedupFailedBody')}
                  </span>
                </div>
                {data.tilingError ? (
                  <pre className="overflow-x-auto rounded border border-border bg-surface-2 p-2 text-2xs text-muted">
                    {data.tilingError}
                  </pre>
                ) : null}
                {canEdit ? (
                  <button
                    type="button"
                    onClick={() => void retryPyramid()}
                    disabled={retrying}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 py-1.5 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-40"
                  >
                    {retrying
                      ? t('tileLayerEditor.retryRetrying')
                      : t('tileLayerEditor.retryTryAgain')}
                  </button>
                ) : null}
                {retryError ? (
                  <p className="text-xs text-danger" role="alert">
                    {retryError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Terrain analysis: only elevation (dem) layers, once the
          file is in place. */}
      {ready && data.dem ? (
        <DemAnalysisSection itemId={itemId} canEdit={canEdit} />
      ) : null}

      {/* Metadata card */}
      {ready ? (
        <section className="overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card">
          <div className="border-b border-border bg-surface-2 px-4 py-3">
            <h3 className="text-sm font-medium text-ink-0">File details</h3>
            <p className="mt-0.5 text-xs text-muted">
              Read from the file when it was uploaded. Re-upload to
              refresh.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 p-4 text-xs sm:grid-cols-2">
            <Metric
              label="Type"
              value={`${data.format === 'pmtiles' ? 'Tile package' : 'Web-ready image'} (${data.kind === 'vector' ? 'vector' : 'imagery'})`}
            />
            <Metric
              label="Tile type"
              value={data.tileType ? data.tileType.toUpperCase() : 'unknown'}
            />
            <Metric
              label="Zoom range"
              value={
                data.minZoom !== undefined && data.maxZoom !== undefined
                  ? `${data.minZoom} – ${data.maxZoom}`
                  : '(not listed in the file)'
              }
            />
            <Metric label="Size on disk" value={formatBytes(data.sizeBytes)} />
            {data.originalFormat && data.originalFormat !== 'pmtiles' ? (
              <Metric
                label="Original upload"
                value={`${originalFormatLabel(data.originalFormat)}${
                  data.originalFileName ? ` (${data.originalFileName})` : ''
                }${
                  typeof data.conversionMs === 'number'
                    ? ` · converted in ${(data.conversionMs / 1000).toFixed(1)}s`
                    : ''
                }`}
              />
            ) : null}
            <Metric
              label="Coverage (west, south, east, north)"
              value={
                data.bbox
                  ? `${data.bbox[0].toFixed(3)}, ${data.bbox[1].toFixed(3)}, ${data.bbox[2].toFixed(3)}, ${data.bbox[3].toFixed(3)}`
                  : '(not listed in the file)'
              }
            />
            <Metric
              label="Center"
              value={
                data.centerLng !== undefined && data.centerLat !== undefined
                  ? `${data.centerLng.toFixed(3)}, ${data.centerLat.toFixed(3)}${data.centerZoom !== undefined ? ` (z${data.centerZoom})` : ''}`
                  : '(not listed in the file)'
              }
            />
            {data.attribution ? (
              <div className="sm:col-span-2">
                <Metric label="Attribution" value={data.attribution} />
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Tile URL + use-as-basemap card */}
      {ready && data.tileUrl ? (
        <section className="overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card">
          <div className="border-b border-border bg-surface-2 px-4 py-3">
            <h3 className="text-sm font-medium text-ink-0">
              Use as basemap
            </h3>
            <p className="mt-0.5 text-xs text-muted">
              To use this layer as a map background, copy this
              address and paste it into a Basemap item&rsquo;s
              source field.
            </p>
          </div>
          <div className="flex gap-2 p-4">
            <input
              type="text"
              value={data.tileUrl}
              readOnly
              onFocus={(e) => e.target.select()}
              className="h-9 min-w-0 flex-1 rounded-md border border-border bg-surface-2 px-2 font-mono text-xs"
            />
            <button
              type="button"
              onClick={() => void copyTileUrl()}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
            >
              {copied ? (
                <Check className="h-4 w-4 text-accent" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </section>
      ) : null}

      {/* Preview map */}
      {ready ? <TilePreview data={data} /> : null}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-surface-2 p-3">
      <p className="text-2xs uppercase tracking-wide text-muted">{label}</p>
      <p className="mt-1 font-mono text-ink-0">{value}</p>
    </div>
  );
}

/**
 * Small MapLibre preview rendering the tile layer via the
 * pmtiles:// protocol. For raster caches it adds a raster source
 * + layer; for vector caches it adds a vector source + a
 * placeholder fill layer (vector content needs a real style to
 * render meaningfully; this surfaces "tiles are served" without
 * pretending to know the source-layer schema).
 */
function TilePreview({ data }: { data: TileLayerData }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;
    const center: [number, number] =
      data.centerLng !== undefined && data.centerLat !== undefined
        ? [data.centerLng, data.centerLat]
        : data.bbox
          ? [
              (data.bbox[0] + data.bbox[2]) / 2,
              (data.bbox[1] + data.bbox[3]) / 2,
            ]
          : [0, 0];
    const initialZoom =
      data.centerZoom ??
      (data.minZoom !== undefined ? data.minZoom : 1);

    // Build a minimal style that includes a neutral backdrop +
    // the pmtiles layer. The backdrop is OSM raster so the user
    // can see geography even when the cache covers a small region
    // (a county-level cache against a black background reads as
    // "nothing here"; the OSM context fixes that).
    const isRaster = data.kind === 'raster';
    // Read out of the uploaded PMTiles header by the finalize step, so
    // it is author-supplied data arriving through a file rather than a
    // form. portal-api cleans it on write; this covers items finalized
    // before that landed. MapLibre renders attribution as HTML through
    // a sanitizer that is bypassable on 5.24 (GHSA-jrc7-96c5-q579).
    const attribution = sanitizeAttributionHtml(data.attribution);
    const style: maplibregl.StyleSpecification = {
      version: 8,
      sources: {
        backdrop: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          attribution: '(c) OpenStreetMap contributors',
        },
        ...(isRaster
          ? ({
              tilecache: {
                type: 'raster',
                url: data.tileUrl ?? '',
                tileSize: 256,
                ...(data.minZoom !== undefined
                  ? { minzoom: data.minZoom }
                  : {}),
                ...(data.maxZoom !== undefined
                  ? { maxzoom: data.maxZoom }
                  : {}),
                ...(attribution ? { attribution } : {}),
              },
            } as maplibregl.StyleSpecification['sources'])
          : ({
              tilecache: {
                type: 'vector',
                url: data.tileUrl ?? '',
                ...(data.minZoom !== undefined
                  ? { minzoom: data.minZoom }
                  : {}),
                ...(data.maxZoom !== undefined
                  ? { maxzoom: data.maxZoom }
                  : {}),
                ...(attribution ? { attribution } : {}),
              },
            } as maplibregl.StyleSpecification['sources'])),
      },
      // A vector layer must name its source-layer; an empty one fails
      // style validation and MapLibre then drops the whole style,
      // backdrop included. The names are only known once the source's
      // TileJSON has loaded, so vector debug layers are added below.
      layers: [
        { id: 'backdrop', type: 'raster', source: 'backdrop' },
        ...(isRaster
          ? [
              {
                id: 'tilecache-raster',
                type: 'raster',
                source: 'tilecache',
                paint: { 'raster-opacity': 0.9 },
              } as maplibregl.LayerSpecification,
            ]
          : []),
      ],
    };

    ensureMapLibreWorker();
    const map = new maplibregl.Map({
      container: containerRef.current,
      style,
      center,
      zoom: initialZoom,
      attributionControl: { compact: true },
    });
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }));
    if (!isRaster) {
      // One outline layer per source-layer the package declares
      // (vector_layers in its metadata). Enough to see that tiles are
      // served and where; a real style is the consumer's job.
      let added = false;
      map.on('sourcedata', (e) => {
        if (added || e.sourceId !== 'tilecache') return;
        const src = map.getSource('tilecache') as
          | { vectorLayerIds?: string[] }
          | undefined;
        const ids = src?.vectorLayerIds;
        if (!Array.isArray(ids) || ids.length === 0) return;
        added = true;
        ids.forEach((id, i) => {
          map.addLayer({
            id: `tilecache-vector-debug-${i}`,
            type: 'line',
            source: 'tilecache',
            'source-layer': id,
            paint: { 'line-color': '#7c3aed', 'line-width': 1 },
          });
        });
      });
    }
    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, [data]);

  return (
    <section className="overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card">
      <div className="border-b border-border bg-surface-2 px-4 py-3">
        <h3 className="text-sm font-medium text-ink-0">Preview</h3>
        <p className="mt-0.5 text-xs text-muted">
          Rendered through the API&rsquo;s pmtiles proxy. Pan and zoom
          to verify the cache covers what you expect.
        </p>
      </div>
      <div ref={containerRef} className="h-[420px] w-full bg-surface-0" />
    </section>
  );
}

function originalFormatLabel(fmt: TileLayerOriginalFormat): string {
  switch (fmt) {
    case 'pmtiles':
      return 'PMTiles';
    case 'mbtiles':
      return 'MBTiles';
    case 'xyz-zip':
      return 'XYZ tile directory (zip)';
    case 'geotiff':
      return 'GeoTIFF';
    case 'cog':
      return 'GeoTIFF image';
    case 'jp2':
      return 'JPEG 2000';
  }
}

/** Friendly relative-time renderer for tilingStartedAt /
 *  tilingCompletedAt timestamps in the status block.  Falls back
 *  to the raw ISO string when the value isn't a parseable date. */
function humanDate(iso: string, locale: SupportedLocale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = Date.now();
  const diffSec = Math.round((now - d.getTime()) / 1000);
  if (diffSec < 86400) return formatRelativeTime(d, locale);
  return formatDateTime(d, locale);
}

/**
 * JSON.stringify with object keys sorted at every level, so two
 * structurally equal payloads serialize identically regardless of
 * the key order the server happened to emit.  Used by the status
 * poll to detect "nothing actually changed" ticks.  Both operands
 * are JSON-derived (RSC-serialized prop or res.json()), so
 * undefined never appears in practice; objects drop undefined
 * members to mirror JSON.stringify semantics anyway.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(',')}}`;
}


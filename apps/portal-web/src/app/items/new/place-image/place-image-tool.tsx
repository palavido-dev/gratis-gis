// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * "Place an image on the map": pick a picture, pin matching spots on the
 * picture and on the map, watch the picture settle onto the map, save.
 *
 * The words here avoid GIS jargon on purpose. Users see pins, a picture
 * and a map; the math lives in shared-types and the real build runs on
 * the server (POST /items/:id/tile-layer/georeference).
 *
 * Coordinates: pins on the picture are in pixels of the picture that is
 * uploaded (after any shrinking or re-encoding done here), so what the
 * server solves is exactly what the user saw.
 */
import 'maplibre-gl/dist/maplibre-gl.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type * as maplibregl from 'maplibre-gl';
import { Minus, Plus, Search, Trash2, Upload } from 'lucide-react';
import { DEFAULT_TILE_LAYER } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';
import { presignUpload } from '@/lib/presign-upload';
import { parseApiError } from '@/lib/api-error';
import {
  PREVIEW_MAX_SIDE,
  UPLOAD_MAX_SIDE,
  fitWithin,
  fitWithinArea,
  CANVAS_MAX_PIXELS,
  screenToPicture,
  titleFromFileName,
  viewPlacement,
  zoomAround,
  type Pin,
  type Size,
} from '@/lib/place-image-math';

const OSM_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '© OpenStreetMap contributors',
      maxzoom: 19,
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

/** Only a blob URL made in this page is ever shown as the picture. */
function blobUrlOnly(url: string): string {
  return url.startsWith('blob:') ? url : '';
}

interface Loaded {
  /** What gets uploaded. */
  blob: Blob;
  fileName: string;
  /** Pixel size of `blob`. */
  size: Size;
  /** Small copy for the screen. */
  previewUrl: string;
}

interface Pending {
  px: number;
  py: number;
}

type Stage = 'pick' | 'place';

/** Decode any picture the browser can show and prepare the upload copy. */
async function loadPicture(file: File): Promise<Loaded> {
  const srcUrl = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = srcUrl;
    await img.decode();
    const natural = { w: img.naturalWidth, h: img.naturalHeight };
    if (!natural.w || !natural.h) throw new Error('empty');
    const target = fitWithinArea(natural, UPLOAD_MAX_SIDE, CANVAS_MAX_PIXELS);
    const isPng = file.type === 'image/png';
    const keepOriginal = isPng && target.w === natural.w && target.h === natural.h;

    const draw = (size: Size): HTMLCanvasElement => {
      const c = document.createElement('canvas');
      c.width = size.w;
      c.height = size.h;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('canvas');
      ctx.drawImage(img, 0, 0, size.w, size.h);
      return c;
    };
    const toBlob = (c: HTMLCanvasElement, type: string, q?: number) =>
      new Promise<Blob>((resolve, reject) =>
        c.toBlob((b) => (b ? resolve(b) : reject(new Error('encode'))), type, q),
      );

    // JPEG goes through a canvas so a phone photo's rotation flag is
    // baked in: the server ignores it, the screen would not.
    let blob: Blob = file;
    let fileName = file.name;
    if (!keepOriginal) {
      const asJpeg = file.type === 'image/jpeg';
      blob = await toBlob(draw(target), asJpeg ? 'image/jpeg' : 'image/png', asJpeg ? 0.92 : undefined);
      fileName = file.name.replace(/\.[^.]+$/, '') + (asJpeg ? '.jpg' : '.png');
    }
    const small = fitWithin(target, PREVIEW_MAX_SIDE);
    // PNG sources keep a PNG preview so transparent areas stay transparent.
    const previewBlob = await (isPng
      ? toBlob(draw(small), 'image/png')
      : toBlob(draw(small), 'image/jpeg', 0.85));
    return { blob, fileName, size: target, previewUrl: URL.createObjectURL(previewBlob) };
  } finally {
    URL.revokeObjectURL(srcUrl);
  }
}

/** An already-placed image being adjusted. */
export interface ExistingPlacement {
  itemId: string;
  title: string;
  sourceKey: string;
  sourceFileName: string;
  points: { px: number; py: number; lng: number; lat: number }[];
}

export function PlaceImageTool({ existing }: { existing?: ExistingPlacement }) {
  const t = useT();
  const router = useRouter();
  const [stage, setStage] = useState<Stage>('pick');
  const [picture, setPicture] = useState<Loaded | null>(null);
  const [pins, setPins] = useState<Pin[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [opacity, setOpacity] = useState(0.6);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | 'loading' | 'saving'>(null);
  const [mapFailed, setMapFailed] = useState(false);
  const nextId = useRef(1);
  const createdItemId = useRef<string | null>(existing?.itemId ?? null);
  const uploadedKey = useRef<string | null>(existing?.sourceKey ?? null);
  const createdHere = useRef(false);
  const pictureName = useRef<string | null>(existing?.sourceFileName ?? null);
  const [opening, setOpening] = useState(existing !== undefined);

  // Adjusting: bring back the original picture and the pins.
  useEffect(() => {
    if (!existing) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${existing.itemId}/tile-layer/georef-source`);
        if (!res.ok) throw new Error('fetch');
        const blob = await res.blob();
        const type = /\.png$/i.test(existing.sourceFileName)
          ? 'image/png'
          : /\.jpe?g$/i.test(existing.sourceFileName)
            ? 'image/jpeg'
            : blob.type;
        const loaded = await loadPicture(new File([blob], existing.sourceFileName, { type }));
        if (cancelled) return;
        setPicture(loaded);
        setTitle(existing.title);
        const restored = existing.points.map((p, i) => ({ id: i + 1, ...p }));
        nextId.current = restored.length + 1;
        setPins(restored);
        setStage('place');
      } catch {
        if (!cancelled) setError(t('placeImage.errCannotReopen'));
      } finally {
        if (!cancelled) setOpening(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Runs once for the page that was opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const placement = useMemo(
    () => (picture ? viewPlacement(pins, picture.size) : null),
    [pins, picture],
  );

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setBusy('loading');
    try {
      const loaded = await loadPicture(file);
      setPicture(loaded);
      if (!existing) setTitle(titleFromFileName(file.name));
      setPins([]);
      setPending(null);
      // A different picture is a new upload; the item (if adjusting) stays.
      uploadedKey.current = null;
      pictureName.current = null;
      setStage('place');
    } catch {
      setError(t('placeImage.errCannotRead'));
    } finally {
      setBusy(null);
    }
  }

  const pendingRef = useRef<Pending | null>(null);
  pendingRef.current = pending;
  const addMapPoint = useCallback((lng: number, lat: number) => {
    const p = pendingRef.current;
    if (!p) return;
    const id = nextId.current++;
    setPins((cur) => [...cur, { id, px: p.px, py: p.py, lng, lat }]);
    setPending(null);
  }, []);

  async function save() {
    if (!picture || !placement || placement.state !== 'ready') return;
    setError(null);
    setBusy('saving');
    try {
      if (!uploadedKey.current) {
        const presign = await presignUpload({
          kind: 'item-tile-layer',
          contentType: 'application/octet-stream',
          sizeBytes: picture.blob.size,
        });
        const put = await fetch(presign.uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: picture.blob,
        });
        if (!put.ok) throw new Error(t('placeImage.errUpload'));
        uploadedKey.current = presign.key;
      }
      if (!createdItemId.current) {
        const res = await fetch('/api/portal/items', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'tile_layer',
            title: title.trim() || t('placeImage.defaultTitle'),
            data: { ...DEFAULT_TILE_LAYER },
          }),
        });
        if (!res.ok) throw new Error(await parseApiError(res, t('placeImage.errSave')));
        createdItemId.current = ((await res.json()) as { id: string }).id;
        createdHere.current = true;
      }
      if (existing && title.trim() && title.trim() !== existing.title) {
        const renamed = await fetch(`/api/portal/items/${existing.itemId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: title.trim() }),
        });
        if (!renamed.ok) throw new Error(await parseApiError(renamed, t('placeImage.errSave')));
      }
      const place = await fetch(
        `/api/portal/items/${createdItemId.current}/tile-layer/georeference`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            storageKey: uploadedKey.current,
            fileName: pictureName.current ?? picture.fileName,
            points: pins.map(({ px, py, lng, lat }) => ({ px, py, lng, lat })),
          }),
        },
      );
      if (!place.ok) {
        const reason = await parseApiError(place, t('placeImage.errSave'));
        // Do not leave an empty layer behind when the first save fails.
        if (createdHere.current && createdItemId.current) {
          await fetch(`/api/portal/items/${createdItemId.current}`, { method: 'DELETE' }).catch(
            () => undefined,
          );
          createdItemId.current = null;
          createdHere.current = false;
        }
        throw new Error(reason);
      }
      router.push(`/items/${createdItemId.current}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('placeImage.errSave'));
      setBusy(null);
    }
  }

  if (opening) {
    return <p className="text-sm text-muted">{t('placeImage.loading')}</p>;
  }
  if (stage === 'pick' || !picture) {
    return (
      <div className="rounded-lg border border-dashed border-border bg-surface-1 p-10 text-center shadow-card">
        <Upload className="mx-auto h-8 w-8 text-muted" aria-hidden />
        <p className="mt-3 text-sm text-muted">{t('placeImage.pickHint')}</p>
        <label className="mt-4 inline-flex cursor-pointer items-center rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:opacity-90">
          {busy === 'loading' ? t('placeImage.loading') : t('placeImage.pickButton')}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,image/*"
            className="sr-only"
            data-testid="place-image-file"
            onChange={(e) => void onFile(e.target.files?.[0])}
          />
        </label>
        {error && (
          <p role="alert" className="mt-4 text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    );
  }

  const nextStep = pending ? 'map' : 'picture';
  return (
    <div className="space-y-4">
      <ol className="flex list-none flex-wrap gap-x-6 gap-y-1 p-0 text-sm">
        <li className={nextStep === 'picture' ? 'font-semibold text-ink-0' : 'text-muted'}>
          {t('placeImage.step1')}
        </li>
        <li className={nextStep === 'map' ? 'font-semibold text-ink-0' : 'text-muted'}>
          {t('placeImage.step2')}
        </li>
      </ol>

      <div className="grid gap-4 md:grid-cols-2">
        <section aria-label={t('placeImage.pictureLabel')}>
          <h2 className="mb-1 text-sm font-medium">{t('placeImage.pictureLabel')}</h2>
          <PicturePane
            picture={picture}
            pins={pins}
            pending={pending}
            onPick={(px, py) => setPending({ px, py })}
            onMovePin={(id, px, py) =>
              setPins((cur) => cur.map((p) => (p.id === id ? { ...p, px, py } : p)))
            }
          />
        </section>
        <section aria-label={t('placeImage.mapLabel')}>
          <h2 className="mb-1 text-sm font-medium">{t('placeImage.mapLabel')}</h2>
          {mapFailed ? (
            <p role="alert" className="rounded-md border border-border p-4 text-sm text-danger">
              {t('placeImage.errMap')}
            </p>
          ) : (
            <MapPane
              pins={pins}
              pendingActive={pending !== null}
              previewUrl={picture.previewUrl}
              corners={placement?.state === 'ready' ? placement.corners : null}
              opacity={opacity}
              onPoint={addMapPoint}
              onMovePin={(id, lng, lat) =>
                setPins((cur) => cur.map((p) => (p.id === id ? { ...p, lng, lat } : p)))
              }
              onFailed={() => setMapFailed(true)}
            />
          )}
        </section>
      </div>

      <div aria-live="polite" className="min-h-[1.5rem] text-sm">
        {placement?.state === 'need-more' && (
          <p className="text-muted">
            {placement.have === 0 ? t('placeImage.needFirst') : t('placeImage.needSecond')}
          </p>
        )}
        {placement?.state === 'unusable' && <p className="text-warn">{placement.message}</p>}
        {placement?.state === 'ready' && placement.offPin === null && (
          <p className="text-muted">{pins.length < 3 ? t('placeImage.addMore') : t('placeImage.looksGood')}</p>
        )}
        {placement?.state === 'ready' && placement.offPin !== null && (
          <p className="text-warn">{t('placeImage.pinOff', { n: placement.offPin })}</p>
        )}
      </div>

      {pins.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {pins.map((p, i) => (
            <li
              key={p.id}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-1 px-3 py-1 text-xs"
            >
              {t('placeImage.pinLabel', { n: i + 1 })}
              <button
                type="button"
                aria-label={t('placeImage.removePin', { n: i + 1 })}
                className="text-muted hover:text-danger"
                onClick={() => setPins((cur) => cur.filter((x) => x.id !== p.id))}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-end gap-6 border-t border-border pt-4">
        <label className="text-sm">
          <span className="mb-1 block text-muted">{t('placeImage.opacity')}</span>
          <input
            type="range"
            min={0.1}
            max={1}
            step={0.05}
            value={opacity}
            onChange={(e) => setOpacity(Number(e.target.value))}
          />
        </label>
        <label className="min-w-[14rem] flex-1 text-sm">
          <span className="mb-1 block text-muted">{t('placeImage.nameLabel')}</span>
          <input
            type="text"
            value={title}
            maxLength={120}
            onChange={(e) => setTitle(e.target.value)}
            className="w-full rounded-md border border-border bg-surface-0 px-3 py-1.5"
          />
        </label>
        <button
          type="button"
          disabled={busy !== null || placement?.state !== 'ready'}
          onClick={() => void save()}
          className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy === 'saving' ? t('placeImage.saving') : t('placeImage.save')}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => {
            setStage('pick');
            setPicture(null);
          }}
          className="text-sm text-muted underline hover:text-ink-0"
        >
          {t('placeImage.differentPicture')}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/* ----------------------------- picture pane ----------------------------- */

function PicturePane({
  picture,
  pins,
  pending,
  onPick,
  onMovePin,
}: {
  picture: Loaded;
  pins: Pin[];
  pending: Pending | null;
  onPick: (px: number, py: number) => void;
  onMovePin: (id: number, px: number, py: number) => void;
}) {
  const t = useT();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ tx: 0, ty: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const drag = useRef<
    | null
    | { kind: 'pan'; x: number; y: number; moved: boolean }
    | { kind: 'pin'; id: number }
  >(null);

  const fit = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    const k = Math.min(box.clientWidth / picture.size.w, box.clientHeight / picture.size.h);
    setView({
      k,
      tx: (box.clientWidth - picture.size.w * k) / 2,
      ty: (box.clientHeight - picture.size.h * k) / 2,
    });
  }, [picture.size.w, picture.size.h]);
  useEffect(fit, [fit]);

  // Wheel zoom needs a non-passive listener to stop the page scrolling.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = box.getBoundingClientRect();
      setView((v) =>
        zoomAround(v, e.deltaY < 0 ? 1.2 : 1 / 1.2, { x: e.clientX - r.left, y: e.clientY - r.top }, { min: 0.02, max: 16 }),
      );
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => box.removeEventListener('wheel', onWheel);
  }, []);

  const toPicture = (e: { clientX: number; clientY: number }) =>
    screenToPicture(e.clientX, e.clientY, boxRef.current!.getBoundingClientRect(), viewRef.current);
  const clampPx = (px: number, py: number) => ({
    px: Math.min(picture.size.w, Math.max(0, px)),
    py: Math.min(picture.size.h, Math.max(0, py)),
  });

  function zoomBy(factor: number) {
    const box = boxRef.current;
    if (!box) return;
    setView((v) =>
      zoomAround(v, factor, { x: box.clientWidth / 2, y: box.clientHeight / 2 }, { min: 0.02, max: 16 }),
    );
  }

  return (
    <div className="relative">
      <div
        ref={boxRef}
        data-testid="place-image-picture"
        className="relative h-[28rem] touch-none select-none overflow-hidden rounded-md border border-border bg-surface-2"
        style={{ cursor: 'crosshair' }}
        onPointerDown={(e) => {
          if (drag.current) return;
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          drag.current = { kind: 'pan', x: e.clientX, y: e.clientY, moved: false };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          if (d.kind === 'pin') {
            const at = toPicture(e);
            const { px, py } = clampPx(at.px, at.py);
            onMovePin(d.id, px, py);
            return;
          }
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (!d.moved && Math.hypot(dx, dy) < 4) return;
          d.moved = true;
          d.x = e.clientX;
          d.y = e.clientY;
          setView((v) => ({ ...v, tx: v.tx + dx, ty: v.ty + dy }));
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          if (d?.kind === 'pan' && !d.moved) {
            const p = toPicture(e);
            if (p.px >= 0 && p.py >= 0 && p.px <= picture.size.w && p.py <= picture.size.h) {
              onPick(p.px, p.py);
            }
          }
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: picture.size.w,
            height: picture.size.h,
            transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.k})`,
            transformOrigin: '0 0',
          }}
        >
          <img
            src={blobUrlOnly(picture.previewUrl)}
            alt={t('placeImage.pictureAlt')}
            draggable={false}
            style={{ width: '100%', height: '100%', display: 'block' }}
          />
          {pins.map((p, i) => (
            <PinDot
              key={p.id}
              n={i + 1}
              x={p.px}
              y={p.py}
              k={view.k}
              onGrab={(e) => {
                e.stopPropagation();
                (boxRef.current as HTMLElement).setPointerCapture(e.pointerId);
                drag.current = { kind: 'pin', id: p.id };
              }}
            />
          ))}
          {pending && <PinDot n={pins.length + 1} x={pending.px} y={pending.py} k={view.k} hollow />}
        </div>
      </div>
      <div className="absolute right-2 top-2 flex flex-col gap-1">
        <button
          type="button"
          aria-label={t('placeImage.zoomIn')}
          className="rounded bg-surface-1 p-1 shadow-card"
          onClick={() => zoomBy(1.4)}
        >
          <Plus className="h-4 w-4" />
        </button>
        <button
          type="button"
          aria-label={t('placeImage.zoomOut')}
          className="rounded bg-surface-1 p-1 shadow-card"
          onClick={() => zoomBy(1 / 1.4)}
        >
          <Minus className="h-4 w-4" />
        </button>
        <button type="button" className="rounded bg-surface-1 px-1 text-xs shadow-card" onClick={fit}>
          {t('placeImage.fit')}
        </button>
      </div>
    </div>
  );
}

function PinDot({
  n,
  x,
  y,
  k,
  hollow,
  onGrab,
}: {
  n: number;
  x: number;
  y: number;
  k: number;
  hollow?: boolean;
  onGrab?: (e: React.PointerEvent) => void;
}) {
  return (
    <div style={{ position: 'absolute', left: x, top: y, width: 0, height: 0 }}>
      <div
        onPointerDown={onGrab}
        style={{ transform: `translate(-50%, -50%) scale(${1 / k})`, cursor: onGrab ? 'grab' : 'default' }}
        className={
          'flex h-6 w-6 items-center justify-center rounded-full border-2 border-white text-xs font-semibold shadow ' +
          (hollow ? 'bg-white/70 text-blue-700' : 'bg-blue-600 text-white')
        }
      >
        {n}
      </div>
    </div>
  );
}

/* -------------------------------- map pane ------------------------------- */

function MapPane({
  pins,
  pendingActive,
  previewUrl,
  corners,
  opacity,
  onPoint,
  onMovePin,
  onFailed,
}: {
  pins: Pin[];
  pendingActive: boolean;
  previewUrl: string;
  corners: [[number, number], [number, number], [number, number], [number, number]] | null;
  opacity: number;
  onPoint: (lng: number, lat: number) => void;
  onMovePin: (id: number, lng: number, lat: number) => void;
  onFailed: () => void;
}) {
  const t = useT();
  const elRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const libRef = useRef<typeof maplibregl | null>(null);
  const markers = useRef(new Map<number, maplibregl.Marker>());
  const [ready, setReady] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<{ label: string; center: [number, number]; bbox: [number, number, number, number] | null }[]>([]);

  const cb = useRef({ onPoint, onMovePin, onFailed, pendingActive });
  cb.current = { onPoint, onMovePin, onFailed, pendingActive };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const lib = await import('maplibre-gl');
        const { ensureMapLibreWorker } = await import('@/lib/maplibre-runtime');
        if (cancelled || !elRef.current) return;
        ensureMapLibreWorker();
        libRef.current = lib;
        const m = new lib.Map({
          container: elRef.current,
          style: OSM_STYLE,
          center: [0, 15],
          zoom: 1.5,
          attributionControl: { compact: true },
        });
        m.addControl(new lib.NavigationControl({ showCompass: false }), 'top-right');
        m.on('click', (e) => {
          if (cb.current.pendingActive) cb.current.onPoint(e.lngLat.lng, e.lngLat.lat);
        });
        m.on('load', () => setReady(true));
        mapRef.current = m;
      } catch {
        if (!cancelled) cb.current.onFailed();
      }
    })();
    const live = markers.current;
    return () => {
      cancelled = true;
      live.forEach((mk) => mk.remove());
      live.clear();
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, []);

  // Numbered, draggable markers kept in step with the pins.
  useEffect(() => {
    const lib = libRef.current;
    const m = mapRef.current;
    if (!lib || !m || !ready) return;
    const keep = new Set(pins.map((p) => p.id));
    markers.current.forEach((mk, id) => {
      if (!keep.has(id)) {
        mk.remove();
        markers.current.delete(id);
      }
    });
    pins.forEach((p, i) => {
      let mk = markers.current.get(p.id);
      if (!mk) {
        const el = document.createElement('div');
        el.className =
          'flex h-6 w-6 items-center justify-center rounded-full border-2 border-white bg-blue-600 text-xs font-semibold text-white shadow';
        mk = new lib.Marker({ element: el, draggable: true }).setLngLat([p.lng, p.lat]).addTo(m);
        const id = p.id;
        mk.on('dragend', () => {
          const ll = markers.current.get(id)!.getLngLat();
          cb.current.onMovePin(id, ll.lng, ll.lat);
        });
        markers.current.set(p.id, mk);
      } else {
        mk.setLngLat([p.lng, p.lat]);
      }
      mk.getElement().textContent = String(i + 1);
    });
  }, [pins, ready]);

  // The picture, laid on the map by the current placement.
  useEffect(() => {
    const m = mapRef.current;
    if (!m || !ready) return;
    const src = m.getSource('placed') as maplibregl.ImageSource | undefined;
    if (!corners) {
      if (m.getLayer('placed')) m.removeLayer('placed');
      if (src) m.removeSource('placed');
      return;
    }
    if (!src) {
      m.addSource('placed', { type: 'image', url: blobUrlOnly(previewUrl), coordinates: corners });
      m.addLayer({ id: 'placed', type: 'raster', source: 'placed', paint: { 'raster-opacity': opacity } });
    } else {
      src.setCoordinates(corners);
    }
  }, [corners, previewUrl, ready, opacity]);

  useEffect(() => {
    const m = mapRef.current;
    if (m && ready && m.getLayer('placed')) m.setPaintProperty('placed', 'raster-opacity', opacity);
  }, [opacity, ready]);

  // Search for a place (existing geocoder proxy) so users can fly to it first.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) {
      setResults([]);
      return;
    }
    const ctrl = new AbortController();
    const h = setTimeout(() => {
      fetch(`/api/geocode?q=${encodeURIComponent(q)}&autocomplete=1`, { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : []))
        .then((rows: { display_name?: string; lat?: string; lon?: string; boundingbox?: string[] }[]) => {
          setResults(
            rows
              .map((r) => {
                const lat = Number(r.lat);
                const lon = Number(r.lon);
                const bb = r.boundingbox;
                return {
                  label: r.display_name ?? '',
                  center: [lon, lat] as [number, number],
                  bbox:
                    bb && bb.length === 4
                      ? ([Number(bb[2]), Number(bb[0]), Number(bb[3]), Number(bb[1])] as [number, number, number, number])
                      : null,
                };
              })
              .filter((r) => Number.isFinite(r.center[0]) && Number.isFinite(r.center[1]) && r.label),
          );
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      clearTimeout(h);
      ctrl.abort();
    };
  }, [query]);

  function go(r: { center: [number, number]; bbox: [number, number, number, number] | null }) {
    const m = mapRef.current;
    if (!m) return;
    if (r.bbox) m.fitBounds(r.bbox, { padding: 30, duration: 600 });
    else m.easeTo({ center: r.center, zoom: 15, duration: 600 });
    setResults([]);
    setQuery('');
  }

  return (
    <div className="relative">
      <div
        ref={elRef}
        data-testid="place-image-map"
        data-ready={ready ? 'true' : 'false'}
        className="h-[28rem] overflow-hidden rounded-md border border-border"
        style={{ cursor: pendingActive ? 'crosshair' : 'grab' }}
      />
      <div className="absolute left-2 top-2 w-64 max-w-[70%]">
        <div className="flex items-center gap-1 rounded-md border border-border bg-surface-1 px-2 py-1 shadow-card">
          <Search className="h-4 w-4 text-muted" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('placeImage.searchPlaceholder')}
            aria-label={t('placeImage.searchPlaceholder')}
            className="w-full bg-transparent text-sm outline-none"
          />
        </div>
        {results.length > 0 && (
          <ul className="mt-1 max-h-48 overflow-auto rounded-md border border-border bg-surface-1 text-sm shadow-card">
            {results.map((r, i) => (
              <li key={i}>
                <button type="button" className="w-full px-2 py-1 text-left hover:bg-surface-2" onClick={() => go(r)}>
                  {r.label}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * "Make a map book": the four step flow from the map book design.
 *
 *   1. What to cover (the area on screen, around a layer, or one page per feature)
 *   2. Paper and how close (with the page count, live)
 *   3. Preview the pages, click one to leave it out
 *   4. Title, extras, optional index at the back, then Create
 *
 * The page maths is the server's (POST /map-books/plan); this only asks
 * and draws what comes back. Words to avoid on screen: extent, index
 * layer, scale denominator. We say "1 inch = 400 ft" and keep 1:4,800
 * small and grey.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, Download, Loader2, Plus, X } from 'lucide-react';

import {
  scaleChoices,
  type PrintOrientation,
  type PrintPaperSize,
  type ScaleSystem,
} from '@gratis-gis/shared-types';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { formatBytes } from '@/lib/format-bytes';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { ratioText, scaleLabelText, serverSentence } from '@/lib/map-book-text';
import type { SupportedLocale } from '@/lib/i18n/locales';
import { simplifyPolygons, simplifyRing } from '@/lib/map-book-simplify';

/** A data layer on the map, as the dialog needs it. */
export interface MapBookLayer {
  title: string;
  itemId: string;
  /** Set for layers inside a multi-layer data item; the index needs it. */
  layerKey?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  mapId: string;
  mapTitle: string;
  /** West, south, east, north of what is on screen now, or null before the map loads. */
  getViewBounds: () => [number, number, number, number] | null;
  layers: MapBookLayer[];
}

type Cover = 'screen' | 'layer-area' | 'features' | 'strips';
type StripLine = { id?: string; name?: string; coordinates: LonLat[] };
type Bounds = [number, number, number, number];
type LonLat = [number, number];

interface PlannedPageWire {
  page: number;
  id: string;
  label: string | null;
  ring: LonLat[];
  bearing: number;
  scaleDen: number;
}
interface PlanWire {
  pageCount: number;
  scaleLabel: string;
  scaleDen: number;
  warnings: Record<string, unknown>;
  pages: PlannedPageWire[];
}
interface JobWire {
  id: string;
  state:
    'queued' | 'running' | 'cancel_requested' | 'cancelled' | 'failed' | 'succeeded' | 'expired';
  title: string;
  scaleLabel: string;
  pageCount: number;
  total: number;
  processed: number;
  warnings: {
    scaleDriftPercent?: number;
    skipped?: Record<string, number>;
    failedLayers?: string[];
    outOfRangeLayers?: string[];
    incompletePages?: number[];
    outside?: number;
    noBasemap?: boolean;
    basemapSwap?: { from: string; to: string };
  };
  sizeBytes: number | null;
  error: string | null;
  errorCode?: string;
  errorParams?: Record<string, string | number>;
}

interface IndexChoice {
  key: string;
  layer: MapBookLayer;
  field: string;
}

type T = (key: string, params?: Record<string, string | number>) => string;

// Paper names are the same in every language.
const PAPERS: Array<{ id: PrintPaperSize; label: string }> = [
  { id: 'letter', label: 'Letter' },
  { id: 'tabloid', label: 'Tabloid' },
  { id: 'legal', label: 'Legal' },
  { id: 'a4', label: 'A4' },
  { id: 'a3', label: 'A3' },
];
const OVERLAPS = [
  { id: 0.1, key: 'mapBook.overlapSmall' },
  { id: 0.2, key: 'mapBook.overlapMedium' },
  { id: 0, key: 'mapBook.overlapNone' },
];

const pointsPath = (ring: LonLat[]): string => ring.map((p) => `${p[0]},${p[1]}`).join(' ');

function boundsRing(b: Bounds): LonLat[] {
  return [
    [b[0], b[1]],
    [b[2], b[1]],
    [b[2], b[3]],
    [b[0], b[3]],
    [b[0], b[1]],
  ];
}

function geometryBounds(geometry: unknown): Bounds | null {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number' && typeof c[1] === 'number') {
      w = Math.min(w, c[0]);
      e = Math.max(e, c[0]);
      s = Math.min(s, c[1]);
      n = Math.max(n, c[1]);
      return;
    }
    for (const x of c) walk(x);
  };
  walk((geometry as { coordinates?: unknown } | null)?.coordinates);
  return Number.isFinite(w) ? [w, s, e, n] : null;
}

const MAX_AREA_POLYGONS = 200;
/** What the server takes for a strip book (map-book-request.ts). */
const MAX_STRIP_LINES = 50;
const MAX_STRIP_VERTICES = 20_000;

/** The lines among a layer's features: each LineString, and each part of a MultiLineString. */
function linesOf(
  feats: GeoFeature[],
  nameOf: (f: GeoFeature, i: number) => string | undefined,
): StripLine[] {
  const out: StripLine[] = [];
  feats.forEach((f, i) => {
    const g = f.geometry as { type?: string; coordinates?: unknown } | null;
    const parts =
      g?.type === 'LineString'
        ? [g.coordinates]
        : g?.type === 'MultiLineString' && Array.isArray(g.coordinates)
          ? g.coordinates
          : [];
    const name = nameOf(f, i);
    parts.forEach((part, k) => {
      if (!Array.isArray(part) || part.length < 2) return;
      const coordinates = (part as unknown[]).map((p) => [
        (p as number[])[0]!,
        (p as number[])[1]!,
      ]) as LonLat[];
      const suffix = parts.length > 1 ? ` (part ${k + 1})` : '';
      out.push({
        id: `l${out.length + 1}`,
        ...(name ? { name: `${name}${suffix}`.slice(0, 200) } : {}),
        coordinates,
      });
    });
  });
  return out;
}

/** A few metres of tolerance, doubled until every line fits the vertex cap. Null if it cannot. */
function simplifyLines(lines: StripLine[]): StripLine[] | null {
  let tol = 3;
  for (let attempt = 0; attempt < 10; attempt++) {
    const out = lines.map((l) => ({ ...l, coordinates: simplifyRing(l.coordinates, tol) }));
    const vertices = out.reduce((a, l) => a + l.coordinates.length, 0);
    if (vertices <= MAX_STRIP_VERTICES && out.every((l) => l.coordinates.length >= 2)) return out;
    tol *= 2;
  }
  return null;
}

/** The polygons among a layer's features, as the server takes them. Null if there are none. */
function polygonsOf(
  feats: Array<{ geometry: unknown }>,
): { polygons: LonLat[][][]; count: number; vertices: number } | null {
  const polygons: LonLat[][][] = [];
  let vertices = 0;
  for (const f of feats) {
    const g = f.geometry as { type?: string; coordinates?: unknown } | null;
    const parts =
      g?.type === 'Polygon'
        ? [g.coordinates]
        : g?.type === 'MultiPolygon' && Array.isArray(g.coordinates)
          ? g.coordinates
          : [];
    for (const part of parts) {
      if (!Array.isArray(part)) continue;
      const rings = (part as unknown[]).filter(
        (r): r is LonLat[] => Array.isArray(r) && r.length >= 4,
      );
      if (rings.length === 0) continue;
      for (const r of rings) vertices += r.length;
      polygons.push(rings.map((r) => r.map((p) => [p[0], p[1]] as LonLat)));
    }
  }
  return polygons.length > 0 ? { polygons, count: polygons.length, vertices } : null;
}

function layerUrl(l: MapBookLayer, extra: string): string {
  const base = l.layerKey
    ? `/api/portal/items/${encodeURIComponent(l.itemId)}/layers/${encodeURIComponent(l.layerKey)}/geojson`
    : `/api/portal/items/${encodeURIComponent(l.itemId)}/geojson`;
  return `${base}?${extra}`;
}

interface GeoFeature {
  id?: string | number;
  geometry: unknown;
  properties: Record<string, unknown> | null;
}

/** Read up to `cap` features of a layer, a page at a time. */
async function readFeatures(l: MapBookLayer, cap: number, t: T): Promise<GeoFeature[]> {
  const out: GeoFeature[] = [];
  let cursor: string | null = null;
  do {
    const q = new URLSearchParams({ limit: '1000' });
    if (cursor) q.set('cursor', cursor);
    const res = await fetch(layerUrl(l, q.toString()));
    if (!res.ok) throw new Error(t('mapBook.errRead', { title: l.title }));
    const body = (await res.json()) as {
      features: GeoFeature[];
      nextCursor?: string | null;
    };
    out.push(...body.features);
    cursor = body.nextCursor ?? null;
  } while (cursor && out.length < cap);
  return out;
}

async function messageOf(res: Response, t: T, locale: SupportedLocale): Promise<string> {
  try {
    const j = (await res.json()) as {
      message?: string | string[];
      code?: string;
      params?: unknown;
    };
    if (Array.isArray(j.message)) return j.message.join(' ');
    if (j.message) return serverSentence(j, j.message, t, locale) ?? j.message;
  } catch {
    // fall through
  }
  return t('mapBook.errSomething', { status: res.status });
}

export function MapBookDialog({ open, onClose, mapId, mapTitle, getViewBounds, layers }: Props) {
  const t = useT();
  const locale = useLocale();
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [cover, setCover] = useState<Cover>('screen');
  const [coverLayer, setCoverLayer] = useState<string>('');
  const [labelField, setLabelField] = useState('');
  const [fieldOptions, setFieldOptions] = useState<string[]>([]);
  const [system, setSystem] = useState<ScaleSystem>(() =>
    typeof navigator !== 'undefined' && /^en-US/i.test(navigator.language) ? 'imperial' : 'metric',
  );
  const [scaleUnits, setScaleUnits] = useState<number | null>(null);
  const [paper, setPaper] = useState<PrintPaperSize>('letter');
  const [orientation, setOrientation] = useState<PrintOrientation>('landscape');
  const [overlap, setOverlap] = useState(0.1);
  // Pages the person left out, with their outlines so they stay on screen to be put back.
  const [left, setLeft] = useState<Record<string, LonLat[]>>({});
  const exclude = useMemo(() => Object.keys(left), [left]);
  const [capNote, setCapNote] = useState<string | null>(null);
  const [fit, setFit] = useState(false);

  const [title, setTitle] = useState(mapTitle);
  const [subtitle, setSubtitle] = useState('');
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [useIndex, setUseIndex] = useState(false);
  const [indexChoices, setIndexChoices] = useState<IndexChoice[]>([]);
  const [indexFields, setIndexFields] = useState<Record<string, string[]>>({});

  const [area, setArea] = useState<Bounds | null>(null);
  // The layer's own polygons, when the area is "around a layer" and they are not too many.
  const [areaShape, setAreaShape] = useState<LonLat[][][] | null>(null);
  const [shapeNote, setShapeNote] = useState<string | null>(null);
  // Strip books: the lines, which way they run on the page, and which end comes first.
  const [stripLines, setStripLines] = useState<StripLine[] | null>(null);
  const [stripDirection, setStripDirection] = useState<'across' | 'down'>('across');
  const [stripReverse, setStripReverse] = useState(false);
  // The line layer as read, and which of its lines the person has picked.
  const [stripFeats, setStripFeats] = useState<GeoFeature[] | null>(null);
  const [stripLoading, setStripLoading] = useState(false);
  const [stripReadError, setStripReadError] = useState<string | null>(null);
  const [stripCapped, setStripCapped] = useState(false);
  const [stripPicked, setStripPicked] = useState<Set<string>>(new Set());
  const [stripFilter, setStripFilter] = useState('');
  const [featureItems, setFeatureItems] = useState<Array<{
    id: string;
    label: string;
    bbox: Bounds;
  }> | null>(null);
  const [plan, setPlan] = useState<PlanWire | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<JobWire | null>(null);
  const planSeq = useRef(0);

  const choices = useMemo(() => scaleChoices(system), [system]);
  const dataLayers = layers;
  const layerKeyed = layers.filter((l) => l.layerKey);

  // A sensible default scale when the system changes.
  useEffect(() => {
    setScaleUnits((cur) =>
      cur !== null && choices.some((c) => c.units === cur) ? cur : (choices[4]?.units ?? null),
    );
  }, [choices]);

  // Fields of the chosen layer, from its first feature.
  useEffect(() => {
    const l = dataLayers.find((x) => x.itemId + (x.layerKey ?? '') === coverLayer);
    if ((cover !== 'features' && cover !== 'strips') || !l) return;
    let live = true;
    void (async () => {
      try {
        const res = await fetch(layerUrl(l, 'limit=5'));
        if (!res.ok) return;
        const body = (await res.json()) as { features: GeoFeature[] };
        const keys = Array.from(
          new Set(body.features.flatMap((f) => Object.keys(f.properties ?? {}))),
        );
        if (!live) return;
        setFieldOptions(keys);
        setLabelField((cur) => (keys.includes(cur) ? cur : (keys[0] ?? '')));
      } catch {
        // The picker stays empty; the label falls back to the feature id.
      }
    })();
    return () => {
      live = false;
    };
  }, [cover, coverLayer, dataLayers]);

  // Every line on the chosen layer, named from the chosen field.
  const stripCandidates = useMemo(
    () =>
      stripFeats
        ? linesOf(stripFeats, (f) => {
            const raw = labelField ? f.properties?.[labelField] : undefined;
            return raw === null || raw === undefined || raw === '' ? undefined : String(raw);
          })
        : [],
    [stripFeats, labelField],
  );

  // Read the line layer as soon as it is chosen, so the lines can be listed and picked.
  useEffect(() => {
    const l = dataLayers.find((x) => x.itemId + (x.layerKey ?? '') === coverLayer);
    if (!open || cover !== 'strips' || !l) {
      setStripFeats(null);
      return;
    }
    let live = true;
    setStripLoading(true);
    setStripReadError(null);
    setStripFilter('');
    void (async () => {
      try {
        const feats = await readFeatures(l, 1000, t);
        if (!live) return;
        const all = linesOf(feats, () => undefined);
        setStripFeats(feats);
        setStripCapped(feats.length >= 1000);
        // A layer with few enough lines starts with every line picked.
        setStripPicked(new Set(all.length <= MAX_STRIP_LINES ? all.map((x) => x.id ?? '') : []));
      } catch (e) {
        if (!live) return;
        setStripFeats(null);
        setStripPicked(new Set());
        setStripReadError(e instanceof Error ? e.message : t('mapBook.errReadLayer'));
      } finally {
        if (live) setStripLoading(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [open, cover, coverLayer, dataLayers, t]);

  // What the book covers, resolved when moving on from step 1.
  const resolveCover = useCallback(async (): Promise<boolean> => {
    setError(null);
    setBusy(true);
    try {
      if (cover === 'screen') {
        const b = getViewBounds();
        if (!b) {
          setError(t('mapBook.errMapNotLoaded'));
          return false;
        }
        setArea(b);
        setAreaShape(null);
        setShapeNote(null);
        setFeatureItems(null);
        setStripLines(null);
        setCapNote(null);
        return true;
      }
      if (cover === 'strips') {
        const chosen = stripCandidates.filter((c) => stripPicked.has(c.id ?? ''));
        if (chosen.length === 0) {
          setError(t('mapBook.errPickOneLine'));
          return false;
        }
        if (chosen.length > MAX_STRIP_LINES) {
          setError(t('mapBook.errTooManyLines', { max: MAX_STRIP_LINES }));
          return false;
        }
        const simple = simplifyLines(chosen);
        if (!simple) {
          setError(t('mapBook.errLinesDetailed'));
          return false;
        }
        setStripLines(simple);
        setArea(null);
        setAreaShape(null);
        setShapeNote(null);
        setFeatureItems(null);
        setCapNote(null);
        return true;
      }
      const l = dataLayers.find((x) => x.itemId + (x.layerKey ?? '') === coverLayer);
      if (!l) {
        setError(t('mapBook.errPickLayerFirst'));
        return false;
      }
      const feats = await readFeatures(l, 1000, t);
      setCapNote(feats.length >= 1000 ? t('mapBook.capNote') : null);
      if (feats.length === 0) {
        setError(t('mapBook.errLayerEmpty'));
        return false;
      }
      setStripLines(null);
      if (cover === 'layer-area') {
        const bs = feats
          .map((f) => geometryBounds(f.geometry))
          .filter((b): b is Bounds => b !== null);
        if (bs.length === 0) {
          setError(t('mapBook.errNoLocation'));
          return false;
        }
        setArea([
          Math.min(...bs.map((b) => b[0])),
          Math.min(...bs.map((b) => b[1])),
          Math.max(...bs.map((b) => b[2])),
          Math.max(...bs.map((b) => b[3])),
        ]);
        setFeatureItems(null);
        // Pages only where the layer is, not over every empty corner of a box around it.
        const shape = polygonsOf(feats);
        // A few metres of tolerance, 6 decimals and a vertex cap, so the plan stays quick.
        const simple =
          shape && shape.count <= MAX_AREA_POLYGONS ? simplifyPolygons(shape.polygons) : null;
        if (simple) {
          setAreaShape(simple);
          setShapeNote(null);
        } else {
          setAreaShape(null);
          setShapeNote(shape ? t('mapBook.shapeTooDetailed') : null);
        }
        return true;
      }
      const items: Array<{ id: string; label: string; bbox: Bounds }> = [];
      const seen = new Set<string>();
      feats.forEach((f, i) => {
        const bbox = geometryBounds(f.geometry);
        if (!bbox) return;
        let id = String(f.id ?? `f${i + 1}`).slice(0, 64);
        if (seen.has(id)) id = `${id}-${i}`.slice(0, 64);
        seen.add(id);
        const raw = labelField ? f.properties?.[labelField] : undefined;
        items.push({
          id,
          label: raw === null || raw === undefined || raw === '' ? id : String(raw).slice(0, 200),
          bbox,
        });
      });
      if (items.length === 0) {
        setError(t('mapBook.errNoLocation'));
        return false;
      }
      setFeatureItems(items.slice(0, 1000));
      setArea(null);
      setAreaShape(null);
      setShapeNote(null);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : t('mapBook.errReadLayer'));
      return false;
    } finally {
      setBusy(false);
    }
  }, [cover, coverLayer, dataLayers, getViewBounds, labelField, stripCandidates, stripPicked, t]);

  // Page ids name ground only for one choice of paper, closeness and overlap; change one and
  // the left out pages would name different ground, so they all come back.
  useEffect(() => {
    setLeft({});
  }, [
    scaleUnits,
    paper,
    orientation,
    overlap,
    system,
    fit,
    area,
    areaShape,
    featureItems,
    stripLines,
    stripDirection,
    stripReverse,
  ]);

  // The shape of the pages only. The cover words are not sent to the plan, so typing a title
  // never re-plans.
  const requestBody = useCallback(
    (extra: Record<string, unknown> = {}, units: number | null = scaleUnits) => ({
      title: t('mapBook.defaultTitle'),
      // The PDF prints its own words in the language of the person making it.
      locale,
      mapId,
      paper: { size: paper, orientation },
      system,
      scaleUnits: units,
      overlap,
      exclude,
      source: stripLines
        ? {
            kind: 'strips',
            direction: stripDirection,
            startEnd: 'auto',
            reverse: stripReverse,
            lines: stripLines,
          }
        : featureItems
          ? {
              kind: 'features',
              scaleMode: fit ? 'fit' : 'auto',
              order: 'name',
              items: featureItems,
            }
          : { kind: 'area', polygons: areaShape ?? (area ? [[boundsRing(area)]] : []) },
      ...extra,
    }),
    [
      mapId,
      paper,
      orientation,
      system,
      scaleUnits,
      overlap,
      exclude,
      featureItems,
      fit,
      area,
      areaShape,
      stripLines,
      stripDirection,
      stripReverse,
      locale,
      t,
    ],
  );

  // The live page count and the outlines the preview draws.
  useEffect(() => {
    if (!open || step < 2 || scaleUnits === null || (!area && !featureItems && !stripLines)) return;
    const mine = ++planSeq.current;
    setPlanning(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch('/api/portal/map-books/plan', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(requestBody()),
          });
          if (mine !== planSeq.current) return;
          if (res.status === 429) {
            // Keep the last good plan; the button stays usable.
            setPlanError(t('mapBook.errSlowDown'));
          } else if (!res.ok) {
            setPlan(null);
            setPlanError(await messageOf(res, t, locale));
          } else {
            setPlan((await res.json()) as PlanWire);
            setPlanError(null);
          }
        } catch {
          if (mine === planSeq.current) setPlanError(t('mapBook.errNoServer'));
        } finally {
          if (mine === planSeq.current) setPlanning(false);
        }
      })();
    }, 600);
    return () => clearTimeout(timer);
  }, [open, step, scaleUnits, area, featureItems, stripLines, requestBody, t]);

  /** The closest round scale that keeps the book to a sensible size. */
  async function pickBestFit() {
    setBusy(true);
    setError(null);
    try {
      // Page count only grows as the scale gets closer, so a binary search over the
      // choices (a handful of calls) finds the closest one that stays under 60 pages.
      const ordered = [...choices].reverse(); // most zoomed out first
      let lo = 0;
      let hi = ordered.length - 1;
      let best: number | null = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const c = ordered[mid]!;
        const res = await fetch('/api/portal/map-books/plan', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody({}, c.units)),
        });
        const fits = res.ok && ((await res.json()) as PlanWire).pageCount <= 60;
        if (fits) {
          best = c.units;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best === null) setError(t('mapBook.errBestFitHuge'));
      else setScaleUnits(best);
    } catch {
      setError(t('mapBook.errBestFit'));
    } finally {
      setBusy(false);
    }
  }

  // Fields for the index layers.
  async function loadIndexFields(l: MapBookLayer) {
    const k = l.itemId + (l.layerKey ?? '');
    if (indexFields[k]) return;
    try {
      const res = await fetch(layerUrl(l, 'limit=5'));
      if (!res.ok) return;
      const body = (await res.json()) as { features: GeoFeature[] };
      const keys = Array.from(
        new Set(body.features.flatMap((f) => Object.keys(f.properties ?? {}))),
      );
      setIndexFields((cur) => ({ ...cur, [k]: keys }));
      setIndexChoices((cur) =>
        cur.map((c) => (c.key === k && !c.field ? { ...c, field: keys[0] ?? '' } : c)),
      );
    } catch {
      // The field list stays empty.
    }
  }

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const index = useIndex
        ? {
            layout: 'auto',
            layers: indexChoices
              .filter((c) => c.field)
              .map((c) => ({ itemId: c.layer.itemId, layerKey: c.layer.layerKey, field: c.field })),
          }
        : undefined;
      if (useIndex && (index?.layers.length ?? 0) === 0) {
        setError(t('mapBook.errIndexNeedsField'));
        return;
      }
      const res = await fetch('/api/portal/map-books', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...requestBody(index ? { index } : {}),
          title: title.trim() || mapTitle || t('mapBook.defaultTitle'),
          cover: { subtitle, date },
        }),
      });
      if (!res.ok) {
        setError(await messageOf(res, t, locale));
        return;
      }
      setJob(((await res.json()) as { job: JobWire }).job);
    } finally {
      setBusy(false);
    }
  }

  // Progress.
  useEffect(() => {
    if (!job || !['queued', 'running', 'cancel_requested'].includes(job.state)) return;
    const id = setInterval(() => {
      void (async () => {
        const res = await fetch(`/api/portal/map-books/${encodeURIComponent(job.id)}`);
        if (res.ok) setJob((await res.json()) as JobWire);
      })();
    }, 2000);
    return () => clearInterval(id);
  }, [job]);

  async function cancel() {
    if (!job) return;
    const res = await fetch(`/api/portal/map-books/${encodeURIComponent(job.id)}/cancel`, {
      method: 'POST',
    });
    if (res.ok) setJob((await res.json()) as JobWire);
  }

  async function download() {
    if (!job) return;
    setError(null);
    const res = await fetch(`/api/portal/map-books/${encodeURIComponent(job.id)}/download-link`, {
      method: 'POST',
    });
    if (!res.ok) {
      setError(await messageOf(res, t, locale));
      return;
    }
    const { url } = (await res.json()) as { url: string };
    window.location.href = url;
  }

  function startOver() {
    setJob(null);
    setStep(1);
    setError(null);
  }

  const canNext1 =
    cover === 'screen' ||
    (coverLayer !== '' &&
      (cover !== 'strips' ||
        (!stripLoading && stripPicked.size >= 1 && stripPicked.size <= MAX_STRIP_LINES)));

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent size="xl" className="flex max-h-[88vh] flex-col overflow-hidden p-0">
        <div className="flex items-center gap-2 border-b border-border px-4 py-3 pr-12">
          {step > 1 && !job ? (
            <button
              type="button"
              onClick={() => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3 | 4) : s))}
              className="rounded p-1 text-muted hover:bg-surface-2 hover:text-ink-1"
              aria-label={t('mapBook.back')}
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          ) : (
            <BookOpen className="h-4 w-4 text-muted" />
          )}
          <DialogTitle className="text-sm font-semibold text-ink-1">
            {job ? t('mapBook.title') : t('mapBook.titleStep', { step })}
          </DialogTitle>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 text-sm">
          {job ? (
            <JobPanel job={job} onCancel={cancel} onDownload={download} onAgain={startOver} />
          ) : step === 1 ? (
            <div className="space-y-3">
              <h3 className="font-medium text-ink-1">{t('mapBook.step1Heading')}</h3>
              <Choice
                checked={cover === 'screen'}
                onChange={() => setCover('screen')}
                title={t('mapBook.coverScreenTitle')}
                hint={t('mapBook.coverScreenHint')}
              />
              <Choice
                checked={cover === 'layer-area'}
                onChange={() => setCover('layer-area')}
                title={t('mapBook.coverLayerTitle')}
                hint={t('mapBook.coverLayerHint')}
              />
              <Choice
                checked={cover === 'features'}
                onChange={() => setCover('features')}
                title={t('mapBook.coverFeaturesTitle')}
                hint={t('mapBook.coverFeaturesHint')}
              />
              <Choice
                checked={cover === 'strips'}
                onChange={() => setCover('strips')}
                title={t('mapBook.coverStripsTitle')}
                hint={t('mapBook.coverStripsHint')}
              />
              {cover !== 'screen' ? (
                <div className="space-y-2 pl-6">
                  <label className="block text-xs text-muted">{t('mapBook.layer')}</label>
                  <select
                    value={coverLayer}
                    onChange={(e) => setCoverLayer(e.target.value)}
                    className="w-full rounded border border-border bg-surface-1 px-2 py-1.5 text-sm"
                  >
                    <option value="">{t('mapBook.pickLayer')}</option>
                    {dataLayers.map((l) => (
                      <option
                        key={l.itemId + (l.layerKey ?? '')}
                        value={l.itemId + (l.layerKey ?? '')}
                      >
                        {l.title}
                      </option>
                    ))}
                  </select>
                  {(cover === 'features' || cover === 'strips') && fieldOptions.length > 0 ? (
                    <>
                      <label className="block text-xs text-muted">
                        {cover === 'strips' ? t('mapBook.nameEachLine') : t('mapBook.nameEachPage')}
                      </label>
                      <select
                        value={labelField}
                        onChange={(e) => setLabelField(e.target.value)}
                        className="w-full rounded border border-border bg-surface-1 px-2 py-1.5 text-sm"
                      >
                        {fieldOptions.map((f) => (
                          <option key={f} value={f}>
                            {f}
                          </option>
                        ))}
                      </select>
                    </>
                  ) : null}
                </div>
              ) : null}
              {cover === 'strips' && coverLayer !== '' ? (
                <StripPicker
                  lines={stripCandidates}
                  loading={stripLoading}
                  readError={stripReadError}
                  capped={stripCapped}
                  picked={stripPicked}
                  filter={stripFilter}
                  onFilter={setStripFilter}
                  onPicked={setStripPicked}
                />
              ) : null}
              {busy ? <p className="text-xs text-muted">{t('mapBook.readingLayer')}</p> : null}
            </div>
          ) : step === 2 ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <Field label={t('mapBook.paper')}>
                  <select
                    value={paper}
                    onChange={(e) => setPaper(e.target.value as PrintPaperSize)}
                    className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                  >
                    {PAPERS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t('mapBook.pageDirection')}>
                  <select
                    value={orientation}
                    onChange={(e) => setOrientation(e.target.value as PrintOrientation)}
                    className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                  >
                    <option value="landscape">{t('mapBook.wide')}</option>
                    <option value="portrait">{t('mapBook.tall')}</option>
                  </select>
                </Field>
                <Field label={t('mapBook.units')}>
                  <select
                    value={system}
                    onChange={(e) => setSystem(e.target.value as ScaleSystem)}
                    className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                  >
                    <option value="imperial">{t('mapBook.unitsImperial')}</option>
                    <option value="metric">{t('mapBook.unitsMetric')}</option>
                  </select>
                </Field>
                <Field label={t('mapBook.howClose')}>
                  <div className="flex gap-2">
                    <select
                      value={scaleUnits ?? ''}
                      onChange={(e) => setScaleUnits(Number(e.target.value))}
                      className="min-w-0 flex-1 rounded border border-border bg-surface-1 px-2 py-1.5"
                    >
                      {choices.map((c) => (
                        <option key={c.units} value={c.units}>
                          {scaleLabelText(system, c.units, locale)}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => void pickBestFit()}
                      disabled={busy}
                      title={t('mapBook.bestFitTitle')}
                      className="shrink-0 rounded border border-border px-2 text-xs hover:bg-surface-2 disabled:opacity-50"
                    >
                      {t('mapBook.bestFit')}
                    </button>
                  </div>
                  {scaleUnits !== null ? (
                    <span className="text-2xs text-muted">
                      {(() => {
                        const c = choices.find((x) => x.units === scaleUnits);
                        return c ? ratioText(c.scaleDen, locale) : null;
                      })()}
                    </span>
                  ) : null}
                </Field>
                <Field label={t('mapBook.overlap')}>
                  <select
                    value={overlap}
                    onChange={(e) => setOverlap(Number(e.target.value))}
                    className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                  >
                    {OVERLAPS.map((o) => (
                      <option key={o.id} value={o.id}>
                        {t(o.key)}
                      </option>
                    ))}
                  </select>
                </Field>
                {stripLines ? (
                  <>
                    <Field label={t('mapBook.lineRuns')}>
                      <select
                        value={stripDirection}
                        onChange={(e) => setStripDirection(e.target.value as 'across' | 'down')}
                        className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                      >
                        <option value="across">{t('mapBook.runsAcross')}</option>
                        <option value="down">{t('mapBook.runsDown')}</option>
                      </select>
                    </Field>
                    <Field label={t('mapBook.firstPage')}>
                      <label className="flex items-center gap-2 py-1.5 text-sm">
                        <input
                          type="checkbox"
                          checked={stripReverse}
                          onChange={(e) => setStripReverse(e.target.checked)}
                        />
                        {t('mapBook.startOther')}
                      </label>
                    </Field>
                  </>
                ) : null}
                {featureItems ? (
                  <Field label={t('mapBook.eachPageShows')}>
                    <select
                      value={fit ? 'fit' : 'auto'}
                      onChange={(e) => setFit(e.target.value === 'fit')}
                      className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                    >
                      <option value="auto">{t('mapBook.scaleSame')}</option>
                      <option value="fit">{t('mapBook.scaleFit')}</option>
                    </select>
                  </Field>
                ) : null}
              </div>
              {capNote ? <p className="text-xs text-muted">{capNote}</p> : null}
              {shapeNote ? <p className="text-xs text-muted">{shapeNote}</p> : null}
              <PlanLine plan={plan} planning={planning} error={planError} system={system} />
            </div>
          ) : step === 3 ? (
            <div className="space-y-2">
              <PlanLine plan={plan} planning={planning} error={planError} system={system} />
              {plan ? (
                <PagePreview
                  plan={plan}
                  left={left}
                  clickable={!featureItems && !stripLines}
                  lines={stripLines?.map((l) => l.coordinates)}
                  onToggle={(id, ring) =>
                    setLeft((cur) => {
                      const next = { ...cur };
                      if (id in next) delete next[id];
                      else next[id] = ring;
                      return next;
                    })
                  }
                />
              ) : null}
              {!featureItems && !stripLines ? (
                <p className="text-xs text-muted">
                  {t('mapBook.leaveOutHint')}
                  {exclude.length > 0
                    ? ` ${t('mapBook.leftOutCount', { count: exclude.length })}`
                    : ''}{' '}
                  {exclude.length > 0 ? (
                    <button type="button" className="underline" onClick={() => setLeft({})}>
                      {t('mapBook.putAllBack')}
                    </button>
                  ) : null}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="space-y-4">
              <Field label={t('mapBook.titleField')}>
                <input
                  value={title}
                  maxLength={120}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label={t('mapBook.subtitleOptional')}>
                  <input
                    value={subtitle}
                    maxLength={200}
                    onChange={(e) => setSubtitle(e.target.value)}
                    className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                  />
                </Field>
                <Field label={t('mapBook.date')}>
                  <input
                    value={date}
                    maxLength={40}
                    onChange={(e) => setDate(e.target.value)}
                    className="w-full rounded border border-border bg-surface-1 px-2 py-1.5"
                  />
                </Field>
              </div>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={useIndex}
                  onChange={(e) => setUseIndex(e.target.checked)}
                />
                {t('mapBook.addIndex')}
              </label>
              {useIndex ? (
                <div className="space-y-2 pl-6">
                  <p className="text-xs text-muted">{t('mapBook.indexHint')}</p>
                  {layerKeyed.length === 0 ? (
                    <p className="text-xs text-muted">{t('mapBook.noIndexLayers')}</p>
                  ) : (
                    <>
                      {indexChoices.map((c) => (
                        <div key={c.key} className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate">{c.layer.title}</span>
                          <select
                            value={c.field}
                            onChange={(e) =>
                              setIndexChoices((cur) =>
                                cur.map((x) =>
                                  x.key === c.key ? { ...x, field: e.target.value } : x,
                                ),
                              )
                            }
                            className="rounded border border-border bg-surface-1 px-2 py-1"
                          >
                            {(indexFields[c.key] ?? []).map((f) => (
                              <option key={f} value={f}>
                                {f}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            aria-label={t('mapBook.remove')}
                            onClick={() =>
                              setIndexChoices((cur) => cur.filter((x) => x.key !== c.key))
                            }
                            className="rounded p-1 text-muted hover:bg-surface-2"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                      <select
                        value=""
                        onChange={(e) => {
                          const l = layerKeyed.find(
                            (x) => x.itemId + (x.layerKey ?? '') === e.target.value,
                          );
                          if (!l) return;
                          const key = l.itemId + (l.layerKey ?? '');
                          setIndexChoices((cur) => [...cur, { key, layer: l, field: '' }]);
                          void loadIndexFields(l);
                        }}
                        className="rounded border border-border bg-surface-1 px-2 py-1.5"
                      >
                        <option value="">{t('mapBook.addIndexLayer')}</option>
                        {layerKeyed
                          .filter(
                            (l) =>
                              !indexChoices.some((c) => c.key === l.itemId + (l.layerKey ?? '')),
                          )
                          .map((l) => (
                            <option
                              key={l.itemId + l.layerKey}
                              value={l.itemId + (l.layerKey ?? '')}
                            >
                              {l.title}
                            </option>
                          ))}
                      </select>
                    </>
                  )}
                </div>
              ) : null}
              <PlanLine plan={plan} planning={planning} error={planError} system={system} />
              <p className="text-xs text-muted">{t('mapBook.oneAtATime')}</p>
            </div>
          )}
          {error ? (
            <p role="alert" className="mt-3 text-xs text-danger">
              {error}
            </p>
          ) : null}
        </div>

        {!job ? (
          <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded px-3 py-1.5 text-sm text-muted hover:bg-surface-2"
            >
              {t('common.cancel')}
            </button>
            {step === 4 ? (
              <button
                type="button"
                onClick={() => void create()}
                disabled={busy || !plan}
                className="inline-flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-sm text-accent-foreground disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                {t('mapBook.createBook')}
              </button>
            ) : (
              <button
                type="button"
                disabled={
                  busy || (step === 1 && !canNext1) || (step === 2 && (!plan || !!planError))
                }
                onClick={() => {
                  void (async () => {
                    if (step === 1) {
                      if (await resolveCover()) setStep(2);
                    } else {
                      setStep((s) => (s + 1) as 2 | 3 | 4);
                    }
                  })();
                }}
                className="inline-flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-sm text-accent-foreground disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {t('mapBook.next')}
              </button>
            )}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** The lines on a layer, with a filter box, so a long layer can be narrowed to the lines wanted. */
function StripPicker(props: {
  lines: StripLine[];
  loading: boolean;
  readError: string | null;
  capped: boolean;
  picked: Set<string>;
  filter: string;
  onFilter: (v: string) => void;
  onPicked: (next: Set<string>) => void;
}) {
  const t = useT();
  const { lines, picked } = props;
  if (props.loading) return <p className="pl-6 text-xs text-muted">{t('mapBook.readingLayer')}</p>;
  if (props.readError) {
    return (
      <p role="alert" className="pl-6 text-xs text-danger">
        {props.readError}
      </p>
    );
  }
  if (lines.length === 0) {
    return <p className="pl-6 text-xs text-muted">{t('mapBook.noLines')}</p>;
  }
  const needle = props.filter.trim().toLowerCase();
  const labelOf = (l: StripLine, i: number) => l.name ?? t('mapBook.defaultLineName', { n: i + 1 });
  const shown = lines
    .map((l, i) => ({ l, i, label: labelOf(l, i) }))
    .filter((x) => needle === '' || x.label.toLowerCase().includes(needle));
  const full = picked.size >= MAX_STRIP_LINES;
  const toggle = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else if (!full) next.add(id);
    props.onPicked(next);
  };
  const pickShown = () => {
    const next = new Set(picked);
    for (const x of shown) {
      if (next.size >= MAX_STRIP_LINES) break;
      next.add(x.l.id ?? '');
    }
    props.onPicked(next);
  };
  return (
    <div className="space-y-2 pl-6">
      <p className="text-xs text-muted">
        {t(props.capped ? 'mapBook.pickedCountCapped' : 'mapBook.pickedCount', {
          picked: picked.size,
          total: lines.length,
          max: MAX_STRIP_LINES,
        })}
      </p>
      {lines.length > 6 ? (
        <input
          value={props.filter}
          onChange={(e) => props.onFilter(e.target.value)}
          placeholder={t('mapBook.narrowPlaceholder')}
          aria-label={t('mapBook.narrowLabel')}
          className="w-full rounded border border-border bg-surface-1 px-2 py-1.5 text-sm"
        />
      ) : null}
      <div className="flex gap-3 text-xs">
        <button type="button" className="underline" onClick={pickShown}>
          {needle
            ? t('mapBook.pickShown')
            : t('mapBook.pickFirst', { count: Math.min(lines.length, MAX_STRIP_LINES) })}
        </button>
        <button type="button" className="underline" onClick={() => props.onPicked(new Set())}>
          {t('mapBook.clearPicks')}
        </button>
      </div>
      <div className="max-h-48 space-y-0.5 overflow-y-auto rounded border border-border bg-surface-1 p-1">
        {shown.length === 0 ? (
          <p className="px-1 py-1 text-xs text-muted">{t('mapBook.noLineMatches')}</p>
        ) : (
          shown.map((x) => {
            const id = x.l.id ?? '';
            const on = picked.has(id);
            return (
              <label key={id} className="flex items-center gap-2 px-1 py-0.5 text-sm">
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!on && full}
                  onChange={() => toggle(id)}
                />
                <span className="truncate">{x.label}</span>
              </label>
            );
          })
        )}
      </div>
    </div>
  );
}

function Choice(props: { checked: boolean; onChange: () => void; title: string; hint: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2 rounded border border-border bg-surface-1 px-3 py-2 hover:bg-surface-2">
      <input type="radio" checked={props.checked} onChange={props.onChange} className="mt-1" />
      <span>
        <span className="block text-ink-1">{props.title}</span>
        <span className="block text-xs text-muted">{props.hint}</span>
      </span>
    </label>
  );
}

function Field(props: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <span className="block text-xs text-muted">{props.label}</span>
      {props.children}
    </div>
  );
}

function PlanLine(props: {
  plan: PlanWire | null;
  planning: boolean;
  error: string | null;
  system: ScaleSystem;
}) {
  const t = useT();
  const locale = useLocale();
  if (props.error) {
    return (
      <p role="alert" className="text-xs text-danger">
        {props.error}
      </p>
    );
  }
  if (!props.plan) {
    return <p className="text-xs text-muted">{props.planning ? t('mapBook.working') : ''}</p>;
  }
  const w = props.plan.warnings as {
    scaleDriftPercent?: number;
    skipped?: Record<string, number>;
    atBends?: number;
    shortLines?: number;
    basemapSwap?: { from: string; to: string };
    outOfRangeLayers?: string[];
  };
  const skipped = w.skipped ? Object.values(w.skipped).reduce((a, b) => a + b, 0) : 0;
  return (
    <div className="space-y-1">
      <p className="text-sm text-ink-1">
        {t('mapBook.makes', { count: props.plan.pageCount })}{' '}
        <span className="text-2xs text-muted">
          {(() => {
            // The server names the scale in English; say it in the language of the page.
            const c = scaleChoices(props.system).find((x) => x.scaleDen === props.plan!.scaleDen);
            return c ? scaleLabelText(props.system, c.units, locale) : props.plan!.scaleLabel;
          })()}
        </span>
      </p>
      {skipped > 0 ? (
        <p className="text-xs text-muted">{t('mapBook.skipped', { count: skipped })}</p>
      ) : null}
      {w.atBends ? (
        <p className="text-xs text-muted">{t('mapBook.atBends', { count: w.atBends })}</p>
      ) : null}
      {w.shortLines ? (
        <p className="text-xs text-muted">{t('mapBook.shortLines', { count: w.shortLines })}</p>
      ) : null}
      {w.basemapSwap ? (
        <p className="text-xs text-muted">{t('mapBook.noteBasemapSwap', w.basemapSwap)}</p>
      ) : null}
      {w.outOfRangeLayers?.length ? (
        <p className="text-xs text-amber-700">
          {t('mapBook.noteOutOfRange', { layers: w.outOfRangeLayers.join(', ') })}
        </p>
      ) : null}
      {w.scaleDriftPercent ? (
        <p className="text-xs text-muted">{t('mapBook.drift', { percent: w.scaleDriftPercent })}</p>
      ) : null}
    </div>
  );
}

/** The page outlines, numbered, drawn flat from longitude and latitude. */
function PagePreview(props: {
  plan: PlanWire;
  left: Record<string, LonLat[]>;
  clickable: boolean;
  lines?: LonLat[][] | undefined;
  onToggle: (id: string, ring: LonLat[]) => void;
}) {
  const t = useT();
  const { plan } = props;
  // Pages in the plan, plus the ones left out (the plan no longer holds those).
  const shown: Array<{ id: string; page: number | null; ring: LonLat[]; off: boolean }> = [
    ...plan.pages.map((p) => ({ id: p.id, page: p.page, ring: p.ring, off: false })),
    ...Object.entries(props.left).map(([id, ring]) => ({ id, page: null, ring, off: true })),
  ];
  const pts = shown.flatMap((p) => p.ring);
  const lons = pts.map((p) => p[0]);
  const lats = pts.map((p) => p[1]);
  const w = Math.min(...lons);
  const e = Math.max(...lons);
  const s = Math.min(...lats);
  const n = Math.max(...lats);
  const midLat = ((s + n) / 2) * (Math.PI / 180);
  // Plain equirectangular, scaled so a degree of longitude is as long on screen as it is on the ground.
  const kx = Math.cos(midLat);
  const width = Math.max((e - w) * kx, 1e-9);
  const height = Math.max(n - s, 1e-9);
  const pad = Math.max(width, height) * 0.03;
  const X = (lon: number) => (lon - w) * kx;
  const Y = (lat: number) => n - lat;
  const showNumbers = plan.pages.length <= 150;
  const stroke = Math.max(width, height) / 600;
  return (
    <svg
      viewBox={`${-pad} ${-pad} ${width + pad * 2} ${height + pad * 2}`}
      className="h-[46vh] w-full rounded border border-border bg-white"
      role="img"
      aria-label={t('mapBook.previewLabel')}
    >
      {shown.map((p) => {
        const off = p.off;
        const cx = p.ring.reduce((a, q) => a + X(q[0]), 0) / p.ring.length;
        const cy = p.ring.reduce((a, q) => a + Y(q[1]), 0) / p.ring.length;
        return (
          <g
            key={p.id}
            onClick={props.clickable ? () => props.onToggle(p.id, p.ring) : undefined}
            style={{ cursor: props.clickable ? 'pointer' : 'default' }}
          >
            <polygon
              points={pointsPath(p.ring.map((q) => [X(q[0]), Y(q[1])] as LonLat))}
              fill={off ? '#f3f4f6' : '#dbeafe'}
              fillOpacity={0.55}
              stroke={off ? '#9ca3af' : '#2563eb'}
              strokeWidth={stroke}
              strokeDasharray={off ? `${stroke * 4} ${stroke * 3}` : undefined}
            />
            {showNumbers && p.page !== null ? (
              <text
                x={cx}
                y={cy}
                fontSize={Math.max(width, height) / 28}
                textAnchor="middle"
                dominantBaseline="middle"
                fill={off ? '#9ca3af' : '#1e3a8a'}
                style={{ pointerEvents: 'none' }}
              >
                {p.page}
              </text>
            ) : null}
          </g>
        );
      })}
      {(props.lines ?? []).map((line, i) => (
        <polyline
          key={`line-${i}`}
          points={pointsPath(line.map((q) => [X(q[0]), Y(q[1])] as LonLat))}
          fill="none"
          stroke="#dc2626"
          strokeWidth={stroke * 2}
          strokeLinejoin="round"
          style={{ pointerEvents: 'none' }}
        />
      ))}
    </svg>
  );
}

/** What the worker is on: the cover, the overview, map page n, then the index. */
function progressText(job: JobWire, t: T): string {
  const done = job.processed;
  if (done === 0) return t('mapBook.makingCover');
  if (done === 1) return t('mapBook.makingOverview');
  if (done < job.pageCount + 2) {
    return t('mapBook.makingPage', { page: done - 1, total: job.pageCount });
  }
  return t('mapBook.makingIndex');
}

function JobPanel(props: {
  job: JobWire;
  onCancel: () => void;
  onDownload: () => void;
  onAgain: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { job } = props;
  const active = ['queued', 'running', 'cancel_requested'].includes(job.state);
  const pct = job.total > 0 ? Math.min(100, Math.round((job.processed / job.total) * 100)) : 0;
  const w = job.warnings;
  const notes: string[] = [];
  if (w.noBasemap) notes.push(t('mapBook.noteNoBasemap'));
  if (w.basemapSwap) notes.push(t('mapBook.noteBasemapSwap', w.basemapSwap));
  if (w.failedLayers?.length)
    notes.push(t('mapBook.noteFailedLayers', { layers: w.failedLayers.join(', ') }));
  if (w.outOfRangeLayers?.length)
    notes.push(t('mapBook.noteOutOfRange', { layers: w.outOfRangeLayers.join(', ') }));
  if (w.incompletePages?.length)
    notes.push(t('mapBook.noteIncomplete', { pages: w.incompletePages.join(', ') }));
  if (w.outside) notes.push(t('mapBook.noteOutside', { count: w.outside }));
  return (
    <div className="space-y-3">
      <h3 className="font-medium text-ink-1">{job.title}</h3>
      {active ? (
        <>
          <p className="text-xs text-muted">
            {job.state === 'queued'
              ? t('mapBook.waiting')
              : job.state === 'cancel_requested'
                ? t('mapBook.stopping')
                : progressText(job, t)}
          </p>
          <div className="h-2 w-full overflow-hidden rounded bg-surface-2">
            <div className="h-full bg-accent transition-all" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-2xs text-muted">{t('mapBook.closeNote')}</p>
          <button
            type="button"
            onClick={props.onCancel}
            disabled={job.state === 'cancel_requested'}
            className="rounded border border-border px-3 py-1.5 text-sm hover:bg-surface-2 disabled:opacity-50"
          >
            {t('mapBook.stop')}
          </button>
        </>
      ) : job.state === 'succeeded' ? (
        <>
          <p className="text-sm text-ink-1">
            {job.sizeBytes
              ? t('mapBook.readyWithSize', { size: formatBytes(job.sizeBytes) })
              : t('mapBook.ready')}
          </p>
          <button
            type="button"
            onClick={props.onDownload}
            className="inline-flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-sm text-accent-foreground"
          >
            <Download className="h-4 w-4" />
            {t('mapBook.download')}
          </button>
        </>
      ) : (
        <>
          <p role="alert" className="text-sm text-danger">
            {job.state === 'cancelled'
              ? t('mapBook.stopped')
              : job.state === 'expired'
                ? t('mapBook.expired')
                : (serverSentence(
                    job.errorCode ? { code: job.errorCode, params: job.errorParams } : null,
                    job.error,
                    t,
                    locale,
                  ) ?? t('mapBook.failedGeneric'))}
          </p>
        </>
      )}
      {notes.map((n) => (
        <p key={n} className="text-xs text-muted">
          {n}
        </p>
      ))}
      {!active ? (
        <button
          type="button"
          onClick={props.onAgain}
          className="rounded border border-border px-3 py-1.5 text-sm hover:bg-surface-2"
        >
          {t('mapBook.makeAnother')}
        </button>
      ) : null}
    </div>
  );
}

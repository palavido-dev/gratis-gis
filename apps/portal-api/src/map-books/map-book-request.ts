// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAP_BOOK_MAX_INDEX_ENTRIES,
  MAP_BOOK_MAX_PAGES,
  MapBookAreaError,
  MapBookTimeoutError,
  mapFrameInches,
  planFeaturePages,
  planGrid,
  scaleChoices,
  type FeatureOrder,
  type FeatureScaleMode,
  type LonLat,
  type PageFrame,
  type PrintOrientation,
  type PrintPaperSize,
  type ScaleSystem,
  type SkipReason,
} from '@gratis-gis/shared-types';

import type { MapBookCode } from './map-book-codes.js';
import { cutStripMaps, StripInputError, StripTimeoutError, type StripPage } from './strip/index.js';

/**
 * A map book request: what a person sends, checked, and planned into
 * numbered pages with the page math in shared-types (map-book-design.md,
 * sections 4 to 6). Free of HTTP and the database, so the controller
 * stays short and this is easy to test.
 *
 * The page plan is made when the request arrives and stored on the job,
 * so the worker draws the pages the person was told about. The index
 * layers are only named here; the worker reads them, as the person.
 */

export class MapBookInputError extends Error {
  constructor(
    message: string,
    readonly coded?: MapBookCode,
  ) {
    super(message);
  }
}

/** Planning took longer than its budget. The sentence is for the preview. */
export class MapBookTooMuchError extends MapBookInputError {
  constructor(message: string) {
    super(message, { code: 'tooMuchPreview' });
  }
}

const SIZES: readonly PrintPaperSize[] = ['letter', 'legal', 'tabloid', 'a3', 'a4'];
const ORIENTATIONS: readonly PrintOrientation[] = ['portrait', 'landscape'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Most vertices in an area, all polygons together. */
export const MAX_AREA_VERTICES = 200_000;
export const MAX_AREA_POLYGONS = 200;
/** Most features sent for "one page per feature", before the ones that cannot have a page are left out. */
export const MAX_FEATURE_ITEMS = 1000;
export const MAX_INDEX_LAYERS = 20;
/** Lines in one strip book, and vertices over all of them. */
export const MAX_STRIP_LINES = 50;
export const MAX_STRIP_VERTICES = 20_000;
/** Planning runs in the request, so it gets a short time limit. */
const PLAN_MILLIS = 1000;

/** Pages per book. Operators can change it with MAP_BOOK_MAX_PAGES (1 to 2000). */
export function mapBookMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MAP_BOOK_MAX_PAGES);
  return Number.isInteger(n) && n >= 1 && n <= 2000 ? n : MAP_BOOK_MAX_PAGES;
}

export interface MapBookIndexLayer {
  itemId: string;
  layerKey: string;
  field: string;
}

export interface MapBookCover {
  subtitle?: string;
  author?: string;
  date?: string;
}

export interface MapBookStripLine {
  id?: string;
  name?: string;
  coordinates: LonLat[];
}

export type MapBookSource =
  | {
      kind: 'strips';
      /** Which way the line runs on the page. */
      direction: 'across' | 'down';
      startEnd: 'west' | 'north' | 'auto' | 'as-drawn';
      reverse: boolean;
      lines: MapBookStripLine[];
    }
  | { kind: 'area'; polygons: LonLat[][][] }
  | {
      kind: 'features';
      scaleMode: FeatureScaleMode;
      order: FeatureOrder;
      /** The scale for points, as the N of the scale choice. Default: the book's scale. */
      pointScaleUnits?: number;
      items: Array<{ id: string; label: string; bbox: [number, number, number, number] }>;
    };

export interface MapBookRequest {
  title: string;
  mapId: string;
  paper: { size: PrintPaperSize; orientation: PrintOrientation };
  system: ScaleSystem;
  /** The N in "1 inch = N ft" or "1 cm = N m". */
  scaleUnits: number;
  overlap: number;
  source: MapBookSource;
  /** Area pages the person clicked off in the preview ("r2c3"). */
  exclude: string[];
  cover: MapBookCover;
  adjacentLabels: boolean;
  /** The language of the words the PDF prints (the portal language of whoever makes the book). */
  locale: MapBookLocale;
  index: null | { layout: 'merged' | 'per-layer' | 'auto'; layers: MapBookIndexLayer[] };
}

export const MAP_BOOK_LOCALES = ['en', 'de', 'es', 'fr', 'pt-BR'] as const;
export type MapBookLocale = (typeof MAP_BOOK_LOCALES)[number];

/** A language the PDF text is written in; anything else (or none) prints in English. */
function parseLocale(v: unknown): MapBookLocale {
  return typeof v === 'string' && (MAP_BOOK_LOCALES as readonly string[]).includes(v)
    ? (v as MapBookLocale)
    : 'en';
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function text(v: unknown, name: string, max: number, required = false): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) throw new MapBookInputError(`${name} is required.`);
    return undefined;
  }
  if (typeof v !== 'string') throw new MapBookInputError(`${name} must be text.`);
  const t = v.trim();
  if (t.length > max) throw new MapBookInputError(`${name} is too long (up to ${max} characters).`);
  if (required && t === '') throw new MapBookInputError(`${name} is required.`);
  return t === '' ? undefined : t;
}

function uuid(v: unknown, name: string): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new MapBookInputError(`${name} must be an id.`);
  return v.toLowerCase();
}

function lonLat(v: unknown, name: string): LonLat {
  if (
    !Array.isArray(v) ||
    v.length < 2 ||
    typeof v[0] !== 'number' ||
    typeof v[1] !== 'number' ||
    !Number.isFinite(v[0]) ||
    !Number.isFinite(v[1]) ||
    v[0] < -180 ||
    v[0] > 180 ||
    v[1] < -90 ||
    v[1] > 90
  ) {
    throw new MapBookInputError(`${name} has a point that is not a longitude and latitude.`);
  }
  return [v[0], v[1]];
}

function parsePolygons(v: unknown): LonLat[][][] {
  if (!Array.isArray(v) || v.length === 0)
    throw new MapBookInputError('The area needs at least one polygon.');
  if (v.length > MAX_AREA_POLYGONS) {
    throw new MapBookInputError(`The area has too many polygons (up to ${MAX_AREA_POLYGONS}).`);
  }
  let vertices = 0;
  return v.map((poly) => {
    if (!Array.isArray(poly) || poly.length === 0)
      throw new MapBookInputError('Each polygon needs an outer ring.');
    return poly.map((ring) => {
      if (!Array.isArray(ring) || ring.length < 4)
        throw new MapBookInputError('A polygon ring needs at least 4 points.');
      vertices += ring.length;
      if (vertices > MAX_AREA_VERTICES) {
        throw new MapBookInputError('The area is too detailed. Use a simpler boundary.');
      }
      return ring.map((p) => lonLat(p, 'The area'));
    });
  });
}

function parseSource(v: unknown): MapBookSource {
  if (!isObj(v)) throw new MapBookInputError('Say what the book covers (source).');
  if (v.kind === 'area') return { kind: 'area', polygons: parsePolygons(v.polygons) };
  if (v.kind === 'features') {
    const mode = v.scaleMode ?? 'auto';
    const order = v.order ?? 'name';
    if (mode !== 'fit' && mode !== 'same' && mode !== 'auto')
      throw new MapBookInputError('scaleMode must be fit, same or auto.');
    if (order !== 'name' && order !== 'position')
      throw new MapBookInputError('order must be name or position.');
    if (!Array.isArray(v.items) || v.items.length === 0)
      throw new MapBookInputError('Pick at least one feature.');
    if (v.items.length > MAX_FEATURE_ITEMS) {
      throw new MapBookInputError(`Too many features (up to ${MAX_FEATURE_ITEMS}).`);
    }
    const seen = new Set<string>();
    const items = v.items.map((it) => {
      if (!isObj(it))
        throw new MapBookInputError('Each feature needs an id, a label and a bounding box.');
      const id = text(it.id, 'A feature id', 64, true)!;
      if (seen.has(id)) throw new MapBookInputError(`The feature id ${id} appears twice.`);
      seen.add(id);
      const label = text(it.label, 'A feature label', 200) ?? id;
      const b = it.bbox;
      if (
        !Array.isArray(b) ||
        b.length !== 4 ||
        !b.every((n) => typeof n === 'number' && Number.isFinite(n))
      ) {
        throw new MapBookInputError('A feature bounding box is [west, south, east, north].');
      }
      return { id, label, bbox: [b[0], b[1], b[2], b[3]] as [number, number, number, number] };
    });
    const pointScaleUnits = v.pointScaleUnits;
    if (
      pointScaleUnits !== undefined &&
      (typeof pointScaleUnits !== 'number' || !Number.isFinite(pointScaleUnits))
    ) {
      throw new MapBookInputError('pointScaleUnits must be a number.');
    }
    return {
      kind: 'features',
      scaleMode: mode,
      order,
      items,
      ...(pointScaleUnits !== undefined ? { pointScaleUnits } : {}),
    };
  }
  if (v.kind === 'strips') return parseStrips(v);
  throw new MapBookInputError('source.kind must be area, features or strips.');
}

function parseStrips(v: Record<string, unknown>): MapBookSource {
  const direction = v.direction ?? 'across';
  if (direction !== 'across' && direction !== 'down')
    throw new MapBookInputError('direction must be across or down.');
  const startEnd = v.startEnd ?? 'auto';
  if (startEnd !== 'west' && startEnd !== 'north' && startEnd !== 'auto' && startEnd !== 'as-drawn')
    throw new MapBookInputError('startEnd must be west, north, auto or as-drawn.');
  if (v.reverse !== undefined && typeof v.reverse !== 'boolean')
    throw new MapBookInputError('reverse must be true or false.');
  if (!Array.isArray(v.lines) || v.lines.length === 0)
    throw new MapBookInputError('Pick at least one line.');
  if (v.lines.length > MAX_STRIP_LINES)
    throw new MapBookInputError(`Too many lines (up to ${MAX_STRIP_LINES}).`);
  let vertices = 0;
  const lines = v.lines.map((l): MapBookStripLine => {
    if (!isObj(l) || !Array.isArray(l.coordinates))
      throw new MapBookInputError('Each line needs its points.');
    vertices += l.coordinates.length;
    if (vertices > MAX_STRIP_VERTICES)
      throw new MapBookInputError('The lines are too detailed. Pick fewer or simpler lines.');
    const id = text(l.id, 'A line id', 64);
    const name = text(l.name, 'A line name', 200);
    return {
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      coordinates: l.coordinates.map((p) => lonLat(p, 'A line')),
    };
  });
  return { kind: 'strips', direction, startEnd, reverse: v.reverse === true, lines };
}

function parseIndex(v: unknown): MapBookRequest['index'] {
  if (v === undefined || v === null) return null;
  if (!isObj(v)) throw new MapBookInputError('index must be an object.');
  const layout = v.layout ?? 'auto';
  if (layout !== 'merged' && layout !== 'per-layer' && layout !== 'auto') {
    throw new MapBookInputError('index.layout must be merged, per-layer or auto.');
  }
  if (!Array.isArray(v.layers) || v.layers.length === 0) {
    throw new MapBookInputError('The index needs at least one layer.');
  }
  if (v.layers.length > MAX_INDEX_LAYERS) {
    throw new MapBookInputError(`The index has too many layers (up to ${MAX_INDEX_LAYERS}).`);
  }
  const seen = new Set<string>();
  const layers = v.layers.map((l) => {
    if (!isObj(l))
      throw new MapBookInputError('Each index layer needs an item, a layer and a field.');
    const itemId = uuid(l.itemId, 'An index layer item');
    const layerKey = text(l.layerKey, 'An index layer key', 200, true)!;
    const field = text(l.field, 'An index field', 200, true)!;
    const dup = `${itemId}/${layerKey}`;
    if (seen.has(dup))
      throw new MapBookInputError('A layer can be in the index only once (one field per layer).');
    seen.add(dup);
    return { itemId, layerKey, field };
  });
  return { layout, layers };
}

/** Check a request body. Throws MapBookInputError with a plain message. */
export function parseMapBookRequest(body: unknown): MapBookRequest {
  if (!isObj(body)) throw new MapBookInputError('Send the map book request as an object.');
  const paper = isObj(body.paper) ? body.paper : {};
  const size = (paper.size ?? 'letter') as PrintPaperSize;
  const orientation = (paper.orientation ?? 'landscape') as PrintOrientation;
  if (!SIZES.includes(size))
    throw new MapBookInputError(`paper.size must be one of ${SIZES.join(', ')}.`);
  if (!ORIENTATIONS.includes(orientation))
    throw new MapBookInputError('paper.orientation must be portrait or landscape.');
  const system = body.system ?? 'imperial';
  if (system !== 'imperial' && system !== 'metric')
    throw new MapBookInputError('system must be imperial or metric.');
  const scaleUnits = body.scaleUnits;
  if (typeof scaleUnits !== 'number' || !scaleChoices(system).some((c) => c.units === scaleUnits)) {
    throw new MapBookInputError(
      `scaleUnits must be one of ${scaleChoices(system)
        .map((c) => c.units)
        .join(', ')}.`,
    );
  }
  const overlapRaw = body.overlap ?? 0.1;
  if (
    typeof overlapRaw !== 'number' ||
    !Number.isFinite(overlapRaw) ||
    overlapRaw < 0 ||
    overlapRaw > 0.3
  ) {
    throw new MapBookInputError('overlap must be between 0 and 0.3.');
  }
  const exclude = body.exclude ?? [];
  if (
    !Array.isArray(exclude) ||
    exclude.length > 5000 ||
    !exclude.every((e) => typeof e === 'string' && e.length <= 32)
  ) {
    throw new MapBookInputError('exclude must be a list of page ids.');
  }
  const cover = isObj(body.cover) ? body.cover : {};
  const subtitle = text(cover.subtitle, 'The subtitle', 200);
  const author = text(cover.author, 'The author', 120);
  const date = text(cover.date, 'The date', 40);
  if (body.adjacentLabels !== undefined && typeof body.adjacentLabels !== 'boolean') {
    throw new MapBookInputError('adjacentLabels must be true or false.');
  }
  return {
    title: text(body.title, 'The title', 120, true)!,
    mapId: uuid(body.mapId, 'The map'),
    paper: { size, orientation },
    system,
    scaleUnits,
    overlap: overlapRaw,
    source: parseSource(body.source),
    exclude: exclude as string[],
    cover: {
      ...(subtitle ? { subtitle } : {}),
      ...(author ? { author } : {}),
      ...(date ? { date } : {}),
    },
    adjacentLabels: body.adjacentLabels ?? true,
    locale: parseLocale(body.locale),
    index: parseIndex(body.index),
  };
}

export interface PlannedPage extends Omit<PageFrame, 'ring' | 'center'> {
  center: LonLat;
  ring: LonLat[];
  label?: string;
  neighbours?: Record<string, number>;
}

export interface MapBookWarnings {
  /** Percent the scale drifts from true at a page edge, when over the limit. */
  scaleDriftPercent?: number;
  /** Features left out of "one page per feature", by reason. */
  skipped?: Partial<Record<SkipReason, number>>;
  /** Titles of map layers that did not load on some page. */
  failedLayers?: string[];
  /** Titles of visible map layers left off the pages because the book's scale is outside their zoom range. */
  outOfRangeLayers?: string[];
  /** Page numbers printed while tiles were still loading, after one retry. */
  incompletePages?: number[];
  /** Back index entries whose feature is outside every page. */
  outside?: number;
  /** Lines too short to make any pages, left out of a strip book. */
  shortLines?: number;
  /** Strip pages cut shorter or wider at sharp bends. */
  atBends?: number;
  /** The map has no basemap, so the pages show the data on white. */
  noBasemap?: boolean;
  /** The map's basemap does not allow bulk tile downloads, so the book uses another (#1489). */
  basemapSwap?: { from: string; to: string };
}

export interface MapBookPlan {
  pages: PlannedPage[];
  scaleDen: number;
  scaleLabel: string;
  warnings: MapBookWarnings;
}

/** Plan the numbered map pages. Throws MapBookInputError, with a message to show as is. */
export function planMapBook(
  req: MapBookRequest,
  maxPages: number = mapBookMaxPages(),
  maxMillis: number = PLAN_MILLIS,
): MapBookPlan {
  const choices = scaleChoices(req.system);
  const chosen = choices.find((c) => c.units === req.scaleUnits)!;
  const frameIn = mapFrameInches(req.paper);
  const warnings: MapBookWarnings = {};
  const over = (n: number) =>
    new MapBookInputError(
      `That is ${n.toLocaleString('en-US')} pages and a book can have up to ${maxPages.toLocaleString('en-US')}. Pick a smaller area or a wider setting (more feet per inch).`,
      { code: 'tooManyPages', params: { count: n, max: maxPages } },
    );

  if (req.source.kind === 'area') {
    let plan;
    try {
      plan = planGrid({
        area: req.source.polygons,
        scaleDen: chosen.scaleDen,
        frameMeters: {
          w: frameIn.w * 0.0254 * chosen.scaleDen,
          h: frameIn.h * 0.0254 * chosen.scaleDen,
        },
        overlap: req.overlap,
        exclude: new Set(req.exclude),
        maxPages,
        maxMillis,
      });
    } catch (e) {
      if (e instanceof MapBookTimeoutError) throw new MapBookTooMuchError(e.message);
      if (e instanceof MapBookAreaError) {
        throw new MapBookInputError(e.message);
      }
      throw e;
    }
    if (plan.overCap) throw over(plan.pageCount);
    if (plan.pageCount === 0)
      throw new MapBookInputError('No pages fall on that area.', { code: 'noPagesOnArea' });
    if (plan.driftWarning) warnings.scaleDriftPercent = Number(plan.driftPercent.toFixed(3));
    return {
      pages: plan.pages.map((p) => ({
        page: p.page,
        id: p.id,
        center: p.center,
        ring: p.ring,
        bearing: p.bearing,
        scaleDen: p.scaleDen,
        widthM: p.widthM,
        heightM: p.heightM,
        row: p.row,
        col: p.col,
        neighbours: p.neighbours,
      })),
      scaleDen: chosen.scaleDen,
      scaleLabel: chosen.label,
      warnings,
    };
  }

  if (req.source.kind === 'strips')
    return planStrips(req, chosen, frameIn, maxPages, over, maxMillis);

  const src = req.source;
  const pointChoice =
    src.pointScaleUnits === undefined
      ? chosen
      : choices.find((c) => c.units === src.pointScaleUnits);
  if (!pointChoice)
    throw new MapBookInputError('pointScaleUnits must be one of the scale choices.');
  const { pages, skipped } = planFeaturePages(
    src.items.map((i) => ({ id: i.id, label: i.label, bbox: i.bbox })),
    {
      frameIn,
      choices,
      mode: src.scaleMode,
      order: src.order,
      pointScaleDen: pointChoice.scaleDen,
    },
  );
  if (skipped.length > 0) {
    const counts: Partial<Record<SkipReason, number>> = {};
    for (const s of skipped) counts[s.reason] = (counts[s.reason] ?? 0) + 1;
    warnings.skipped = counts;
  }
  if (pages.length === 0) {
    throw new MapBookInputError('None of those features can have a page (all were left out).', {
      code: 'noFeaturePages',
    });
  }
  if (pages.length > maxPages) throw over(pages.length);
  const drift = Math.max(...pages.map((p) => p.driftPercent));
  if (pages.some((p) => p.driftWarning)) warnings.scaleDriftPercent = Number(drift.toFixed(3));
  const scaleDens = [...new Set(pages.map((p) => p.scaleDen))];
  return {
    pages: pages.map((p) => ({
      page: p.page,
      id: p.id,
      label: p.label,
      center: p.center,
      ring: p.ring,
      bearing: p.bearing,
      scaleDen: p.scaleDen,
      widthM: p.widthM,
      heightM: p.heightM,
    })),
    scaleDen: scaleDens.length === 1 ? scaleDens[0]! : chosen.scaleDen,
    scaleLabel:
      scaleDens.length === 1
        ? (choices.find((c) => c.scaleDen === scaleDens[0])?.label ?? chosen.label)
        : 'Varies by page',
    warnings,
  };
}

export { MAP_BOOK_MAX_INDEX_ENTRIES };

/** Plan the pages of a strip book: pages along each line, in order, one scale for all. */
function planStrips(
  req: MapBookRequest,
  chosen: { scaleDen: number; label: string },
  frameIn: { w: number; h: number },
  maxPages: number,
  over: (n: number) => MapBookInputError,
  maxMillis: number,
): MapBookPlan {
  const src = req.source as Extract<MapBookSource, { kind: 'strips' }>;
  const warnings: MapBookWarnings = {};
  let book;
  try {
    book = cutStripMaps(
      src.lines.map((l) => ({ id: l.id, name: l.name, coordinates: l.coordinates })),
      {
        frameWidthM: frameIn.w * 0.0254 * chosen.scaleDen,
        frameHeightM: frameIn.h * 0.0254 * chosen.scaleDen,
        direction: src.direction,
        startEnd: src.startEnd,
        reverse: src.reverse,
        overlapFraction: req.overlap,
        maxPages,
        deadline: Date.now() + maxMillis,
      },
    );
  } catch (e) {
    if (e instanceof StripTimeoutError) throw new MapBookTooMuchError(e.message);
    if (e instanceof StripInputError) throw new MapBookInputError(e.message);
    throw e;
  }
  if (book.exceededMaxPages) {
    throw new MapBookInputError(
      `That is more than ${maxPages.toLocaleString('en-US')} pages and a book can have up to ${maxPages.toLocaleString('en-US')}. Pick a smaller area or a wider setting (more feet per inch).`,
      { code: 'tooManyPagesMore', params: { max: maxPages } },
    );
  }
  if (book.pages.length === 0) {
    throw new MapBookInputError('Those lines are too short to make any pages.', {
      code: 'linesTooShort',
    });
  }
  const skippedLines = book.strips.filter((s) => s.skipped).length;
  if (skippedLines > 0) warnings.shortLines = skippedLines;
  const atBends = book.pages.filter((p) => p.warnings.length > 0).length;
  if (atBends > 0) warnings.atBends = atBends;
  const along = (p: StripPage) =>
    src.direction === 'across'
      ? { w: p.previousPage, e: p.nextPage }
      : { n: p.previousPage, s: p.nextPage };
  return {
    pages: book.pages.map((p) => {
      const strip = book.strips[p.stripIndex]!;
      const neighbours: Record<string, number> = {};
      for (const [k, n] of Object.entries(along(p))) if (n !== null) neighbours[k] = n;
      const name = strip.name ?? strip.id;
      return {
        page: p.pageNumber,
        id: `s${p.stripIndex + 1}p${p.indexInStrip}`,
        ...(strip.lineCount > 1
          ? { label: `Line ${strip.lineNumber} of ${strip.lineCount}${name ? `: ${name}` : ''}` }
          : name
            ? { label: name }
            : {}),
        center: p.center,
        ring: [...p.corners, p.corners[0]],
        bearing: p.mapBearingDeg,
        scaleDen: chosen.scaleDen,
        widthM: p.frameWidthM,
        heightM: p.frameHeightM,
        neighbours,
      };
    }),
    scaleDen: chosen.scaleDen,
    scaleLabel: chosen.label,
    warnings,
  };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { scrubUrl } from '../common/scrub-url.js';

/**
 * Our map to an ArcGIS Web Map document (#870). Pure: it reads the map's
 * stored data, a lookup for the feature layers already sent, and the
 * basemap's tile address, and returns the document plus a plain-words list
 * of everything that did not carry over. Nothing here touches the network.
 *
 * Draw order: our `layers[0]` is the top of the stack and an Esri
 * `operationalLayers[0]` is the bottom, so layers are walked in reverse
 * (the import in items/web-map-json-import.service.ts flips them back).
 */

/** A feature layer that was sent, as the id map remembers it. */
export interface SentLayer {
  /** `<service url>/<layer index>`. */
  url: string;
  /** The ArcGIS item id of the service. */
  itemId: string;
  /** Our field name to the name ArcGIS holds, with whether it is a number. */
  fields: Array<{ source: string; target: string; numeric: boolean }>;
}

export interface WebMapContext {
  /** Look up the sent layer for a data layer item and optional layer key. */
  sent(itemId: string, layerKey: string | undefined): SentLayer | null;
  /** Title of one of our items, for the report. */
  titleOf(itemId: string): string | null;
  /** `fallback` is set when the map's own basemap was not one of this org's items. */
  basemap: { title: string; tileUrl: string; attribution: string | null; fallback?: boolean } | null;
}

export interface WebMapResult {
  /** The document, ready to store as the item's text. */
  webMap: Record<string, unknown>;
  /** What did not carry over, in plain words. */
  notes: string[];
  /** Our data layer items this map needs and that were not sent. */
  missing: string[];
  layerCount: number;
}

interface LooseLayer {
  id?: string;
  title?: string;
  visible?: boolean;
  opacity?: number;
  source?: { kind?: string; itemId?: string; layerKey?: string; url?: string; layerId?: number };
  style?: {
    point?: { color?: string; radius?: number; strokeColor?: string; strokeWidth?: number; symbol?: string };
    line?: { color?: string; width?: number };
    polygon?: { fillColor?: string; fillOpacity?: number; strokeColor?: string; strokeWidth?: number };
  };
  renderer?: { kind?: string; field?: string; categories?: Array<{ value?: string; color?: string }>; stops?: number[]; colors?: string[] };
  popup?: { enabled?: boolean; mode?: string; fields?: string[]; titleTemplate?: string };
  filter?: { combinator?: string; clauses?: Array<{ field?: string; op?: string; value?: unknown }> } | null;
  labels?: { enabled?: boolean };
  scale?: { minZoom?: number | null; maxZoom?: number | null };
  legendGeometry?: string;
  expressions?: unknown[];
  timeFilter?: unknown;
  boundaryFilterItemId?: string;
  scaledSymbology?: unknown[];
  access?: { policy?: string };
}

const WORLD_SCALE = 591657550.5;

function toMercator(lng: number, lat: number): { x: number; y: number } {
  const R = 20037508.34;
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  return {
    x: (lng * R) / 180,
    y: (Math.log(Math.tan(((90 + clamped) * Math.PI) / 360)) * R) / Math.PI,
  };
}

const WORLD_HALF = 20037508.34;
const VIEW_WIDTH_PX = 1000;
const VIEW_HEIGHT_PX = 700;

export function zoomToScale(zoom: number): number {
  return Math.round(WORLD_SCALE / 2 ** zoom);
}

function rgba(hex: string | undefined, alpha = 1): [number, number, number, number] {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec((hex ?? '').trim());
  let h = m?.[1] ?? '3388ff';
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, Math.round(Math.min(1, Math.max(0, alpha)) * 255)];
}

type Geometry = 'point' | 'line' | 'polygon';

function symbolFor(layer: LooseLayer, geometry: Geometry, color: string | null): Record<string, unknown> {
  const st = layer.style ?? {};
  if (geometry === 'point') {
    const p = st.point ?? {};
    return {
      type: 'esriSMS',
      style: 'esriSMSCircle',
      // Our radius is in pixels; ArcGIS sizes in points, a diameter.
      size: Math.max(2, Math.round((p.radius ?? 5) * 2 * 0.75 * 10) / 10),
      color: rgba(color ?? p.color),
      outline: { type: 'esriSLS', style: 'esriSLSSolid', color: rgba(p.strokeColor ?? '#ffffff'), width: Math.max(0, (p.strokeWidth ?? 1) * 0.75) },
    };
  }
  if (geometry === 'line') {
    const l = st.line ?? {};
    return { type: 'esriSLS', style: 'esriSLSSolid', color: rgba(color ?? l.color), width: Math.max(0.5, (l.width ?? 2) * 0.75) };
  }
  const g = st.polygon ?? {};
  return {
    type: 'esriSFS',
    style: 'esriSFSSolid',
    color: rgba(color ?? g.fillColor, g.fillOpacity ?? 0.5),
    outline: { type: 'esriSLS', style: 'esriSLSSolid', color: rgba(g.strokeColor ?? '#333333'), width: Math.max(0, (g.strokeWidth ?? 1) * 0.75) },
  };
}

function guessGeometry(layer: LooseLayer): Geometry {
  if (layer.legendGeometry === 'line' || layer.legendGeometry === 'polygon' || layer.legendGeometry === 'point') return layer.legendGeometry;
  return 'point';
}

/** The largest double below `v`, so no representable value falls between two classes. */
export function nextBelow(v: number): number {
  if (!Number.isFinite(v)) return v;
  if (v === 0) return -Number.MIN_VALUE;
  const f = new Float64Array([v]);
  const b = new BigInt64Array(f.buffer);
  b[0] = b[0]! + (v > 0 ? -1n : 1n);
  return f[0]!;
}

function sqlQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

const COLUMN = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * Our filter as an ArcGIS definition expression, or null when it cannot be
 * said the same way. A filter that cannot be said exactly is dropped whole
 * and reported: half of one would show more than our map shows.
 */
export function definitionExpression(
  filter: LooseLayer['filter'],
  fields: SentLayer['fields'],
  notes: string[],
  title: string,
): string | null {
  const clauses = filter?.clauses ?? [];
  if (clauses.length === 0) return null;
  const drop = (why: string): null => {
    notes.push(`${title}: ${why}, so the layer has no filter in ArcGIS and shows more than it does here.`);
    return null;
  };
  const parts: string[] = [];
  for (const c of clauses) {
    const f = fields.find((x) => x.source === c.field);
    if (!f || !COLUMN.test(f.target)) return drop(`the filter uses "${c.field ?? ''}", which was not sent`);
    const col = f.target;
    const raw = c.value === undefined || c.value === null ? '' : String(c.value);
    const asNumber = Number(raw);
    const isNumber = raw.trim() !== '' && Number.isFinite(asNumber);
    switch (c.op) {
      case '==':
      case '!=': {
        if (f.numeric && !isNumber) return drop(`a filter compares the number field "${c.field}" with "${raw}", which is not a number`);
        const lit = f.numeric ? String(asNumber) : sqlQuote(raw);
        // Here "is not" includes features with no value; SQL <> does not.
        parts.push(c.op === '==' ? `${col} = ${lit}` : `(${col} <> ${lit} OR ${col} IS NULL)`);
        break;
      }
      case '>':
      case '>=':
      case '<':
      case '<=':
        // Text is not compared as numbers in ArcGIS the way it is here.
        if (!f.numeric) return drop(`a filter compares the text field "${c.field}" as a number`);
        if (!isNumber) return drop(`a filter compares with "${raw}", which is not a number`);
        parts.push(`${col} ${c.op} ${asNumber}`);
        break;
      case 'contains':
        // Our match ignores case; ArcGIS decides that by its database, so say it.
        parts.push(`UPPER(${col}) LIKE UPPER(${sqlQuote(`%${raw.replace(/[%_\\]/g, (m) => `\\${m}`)}%`)}) ESCAPE '\\'`);
        break;
      case 'not-contains':
        parts.push(`(${col} IS NULL OR UPPER(${col}) NOT LIKE UPPER(${sqlQuote(`%${raw.replace(/[%_\\]/g, (m) => `\\${m}`)}%`)}) ESCAPE '\\')`);
        break;
      case 'is-null':
        parts.push(`${col} IS NULL`);
        break;
      case 'is-not-null':
        parts.push(`${col} IS NOT NULL`);
        break;
      default:
        return drop(`the filter operator "${c.op ?? ''}" has no ArcGIS form`);
    }
  }
  const glue = filter?.combinator === 'any' ? ' OR ' : ' AND ';
  return parts.length === 1 ? parts[0]! : parts.map((p) => `(${p})`).join(glue);
}

export function rendererFor(layer: LooseLayer, geometry: Geometry, fields: SentLayer['fields'], notes: string[], title: string): Record<string, unknown> {
  const r = layer.renderer ?? { kind: 'simple' };
  const base = symbolFor(layer, geometry, null);
  const field = fields.find((f) => f.source === r.field);
  if ((r.kind === 'unique-values' || r.kind === 'class-breaks') && !field) {
    notes.push(`${title}: the colours depend on "${r.field ?? ''}", which was not sent, so one colour is used.`);
    return { type: 'simple', symbol: base };
  }
  if (r.kind === 'unique-values' && field) {
    return {
      type: 'uniqueValue',
      field1: field.target,
      defaultSymbol: base,
      uniqueValueInfos: (r.categories ?? []).map((c) => ({ value: String(c.value ?? ''), label: String(c.value ?? ''), symbol: symbolFor(layer, geometry, c.color ?? null) })),
    };
  }
  if (r.kind === 'class-breaks' && field) {
    const stops = r.stops ?? [];
    const colors = r.colors ?? [];
    const sane =
      field.numeric &&
      stops.length > 0 &&
      colors.length === stops.length + 1 &&
      stops.every((v, k) => typeof v === 'number' && Number.isFinite(v) && (k === 0 || v > stops[k - 1]!));
    if (!sane) {
      notes.push(`${title}: the colour classes are not usable (${field.numeric ? 'the break values and colours do not match' : 'the field is not a number'}), so one colour is used.`);
      return { type: 'simple', symbol: base };
    }
    const infos = colors.map((color, i) => ({
      classMinValue: i === 0 ? -Number.MAX_VALUE : stops[i - 1]!,
      classMaxValue: i === stops.length ? Number.MAX_VALUE : nextBelow(stops[i]!),
      label: i === 0 ? `< ${stops[0]}` : i === stops.length ? `>= ${stops[i - 1]}` : `${stops[i - 1]} to < ${stops[i]}`,
      symbol: symbolFor(layer, geometry, color),
    }));
    return { type: 'classBreaks', field: field.target, minValue: -Number.MAX_VALUE, classBreakInfos: infos, defaultSymbol: base };
  }
  if (r.kind === 'time-bins') {
    notes.push(`${title}: colours by date ranges have no ArcGIS form here, so one colour is used.`);
  }
  return { type: 'simple', symbol: base };
}

function popupFor(layer: LooseLayer, fields: SentLayer['fields'], notes: string[], title: string): Record<string, unknown> | null {
  const p = layer.popup;
  if (!p || p.enabled === false) return null;
  // Fields unknown (sent before their names were kept): ArcGIS then shows every field.
  if (fields.length === 0) return null;
  if (p.mode === 'template') {
    notes.push(`${title}: the popup is a custom template, which is not carried over; ArcGIS shows all fields instead.`);
  }
  let shown = fields;
  if (p.mode === 'picked') {
    shown = (p.fields ?? []).map((n) => fields.find((f) => f.source === n)).filter((f): f is SentLayer['fields'][number] => !!f);
  }
  const infos = shown.map((f) => ({ fieldName: f.target, label: f.source, visible: true }));
  return { title: title, fieldInfos: infos, showAttachments: true };
}

export function buildWebMap(args: { mapTitle: string; data: unknown; ctx: WebMapContext }): WebMapResult {
  const { ctx } = args;
  const data = (args.data ?? {}) as { layers?: LooseLayer[]; center?: number[]; zoom?: number; terrain?: unknown; drawings?: unknown[]; clipBoundaryId?: string };
  const layers = Array.isArray(data.layers) ? data.layers : [];
  const notes: string[] = [];
  const missing: string[] = [];
  const operational: Array<Record<string, unknown>> = [];

  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]!;
    const title = layer.title || layer.id || 'Layer';
    const src = layer.source ?? {};
    const visibility = layer.visible !== false;
    const opacity = typeof layer.opacity === 'number' ? Math.min(1, Math.max(0, layer.opacity)) : 1;
    const scale: Record<string, number> = {};
    // Esri scales: minScale is the most zoomed out the layer shows, maxScale the most zoomed in.
    if (typeof layer.scale?.minZoom === 'number') scale.minScale = zoomToScale(layer.scale.minZoom);
    if (typeof layer.scale?.maxZoom === 'number') scale.maxScale = zoomToScale(layer.scale.maxZoom);

    if (src.kind === 'data-layer' && src.itemId) {
      const sent = ctx.sent(src.itemId, src.layerKey);
      if (!sent) {
        if (!missing.includes(src.itemId)) missing.push(src.itemId);
        notes.push(`${title}: its data layer "${ctx.titleOf(src.itemId) ?? src.itemId}" was not sent, so this layer is left out of the web map.`);
        continue;
      }
      const geometry = guessGeometry(layer);
      if (sent.fields.length === 0 && sent.itemId !== 'pending') {
        notes.push(`${title}: this layer was sent before its field names were kept. Send it again with "replace" to carry its filter, colours and popup fields.`);
      }
      const where = definitionExpression(layer.filter, sent.fields, notes, title);
      const popup = popupFor(layer, sent.fields, notes, title);
      operational.push({
        id: layer.id ?? `layer-${i}`,
        title,
        itemId: sent.itemId,
        url: sent.url,
        layerType: 'ArcGISFeatureLayer',
        visibility,
        opacity,
        ...scale,
        ...(where ? { layerDefinition: { definitionExpression: where, drawingInfo: { renderer: rendererFor(layer, geometry, sent.fields, notes, title) } } } : { layerDefinition: { drawingInfo: { renderer: rendererFor(layer, geometry, sent.fields, notes, title) } } }),
        ...(popup ? { popupInfo: popup } : {}),
      });
    } else if (src.kind === 'arcgis-rest' && src.url) {
      // The address is kept, a credential in it is not: the web map can be shared with a whole organization.
      const clean = scrubUrl(src.url);
      if (clean.changed) notes.push(`${title}: a credential was taken out of the layer's web address. Add it in ArcGIS if the service needs one.`);
      operational.push({
        id: layer.id ?? `layer-${i}`,
        title,
        url: `${clean.value.replace(/\/$/, '')}/${src.layerId ?? 0}`,
        layerType: 'ArcGISFeatureLayer',
        visibility,
        opacity,
        ...scale,
      });
    } else {
      notes.push(`${title}: a ${src.kind ?? 'unknown'} layer has no ArcGIS equivalent here and is left out.`);
      continue;
    }
    const left: string[] = [];
    if (layer.labels?.enabled) left.push('labels');
    if (layer.expressions && layer.expressions.length > 0) left.push('expression fields');
    if (layer.timeFilter) left.push('the time filter');
    if (layer.boundaryFilterItemId) left.push('the boundary filter');
    if (layer.scaledSymbology && layer.scaledSymbology.length > 0) left.push('symbols that change with zoom');
    if (layer.access?.policy === 'custom') left.push('its own access rules');
    if (layer.style?.point?.symbol === 'icon') left.push('the icon (drawn as a circle)');
    if (left.length > 0) notes.push(`${title}: ${left.join(', ')} not carried over.`);
  }

  if (data.terrain) notes.push('The 3D terrain is not carried over.');
  if (Array.isArray(data.drawings) && data.drawings.length > 0) notes.push('Drawings on the map are not carried over.');
  if (data.clipBoundaryId) notes.push('The default view scope is not carried over.');

  let bm = ctx.basemap;
  if (bm?.fallback) notes.push(`The map's own basemap is not one of this organization's basemaps, so "${bm.title}" is used instead.`);
  if (bm && /\{key\}/i.test(bm.tileUrl)) {
    notes.push(`The basemap "${bm.title}" uses this install's own key, which is never sent. Pick a basemap in ArcGIS.`);
    bm = null;
  } else if (bm) {
    const clean = scrubUrl(bm.tileUrl, { template: true });
    if (clean.changed) notes.push(`A credential was taken out of the basemap's web address. The basemap may need one in ArcGIS.`);
    bm = { ...bm, tileUrl: clean.value };
  }
  const baseMap = bm
    ? {
        title: bm.title,
        baseMapLayers: [
          {
            id: 'basemap',
            layerType: 'WebTiledLayer',
            title: bm.title,
            // The spec names tile coordinates {level}/{col}/{row}.
            templateUrl: bm.tileUrl.replace('{z}', '{level}').replace('{x}', '{col}').replace('{y}', '{row}'),
            visibility: true,
            opacity: 1,
            ...(bm.attribution ? { copyright: bm.attribution } : {}),
          },
        ],
      }
    : {
        // A web map with no base layers draws on a blank page, so ArcGIS's own topographic map is named.
        title: 'Topographic',
        baseMapLayers: [
          {
            id: 'defaultBasemap',
            layerType: 'ArcGISTiledMapServiceLayer',
            title: 'World Topographic Map',
            url: 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer',
            visibility: true,
            opacity: 1,
          },
        ],
      };
  if (!bm) notes.push('The web map has no basemap of its own; ArcGIS\'s Topographic basemap is used.');

  const center = data.center;
  // ArcGIS's Map Viewer opens a blank page for a point camera, so the start view is an extent
  // (what Map Viewer itself saves) sized for an ordinary window at the scale of the zoom.
  const view =
    Array.isArray(center) && center.length === 2 && Number.isFinite(center[0]) && Number.isFinite(center[1])
      ? (() => {
          // Bring the longitude back into -180 to 180 so the box stays on the world.
          const lng = ((((center[0] as number) + 180) % 360) + 360) % 360 - 180;
          const c = toMercator(lng, center[1] as number);
          const zoom = typeof data.zoom === 'number' && Number.isFinite(data.zoom) ? data.zoom : 2;
          const metresPerPixel = (zoomToScale(zoom) * 0.0254) / 96;
          const halfW = VIEW_WIDTH_PX * 0.5 * metresPerPixel;
          const halfH = VIEW_HEIGHT_PX * 0.5 * metresPerPixel;
          return {
            viewpoint: {
              targetGeometry: {
                xmin: Math.max(-WORLD_HALF, c.x - halfW),
                ymin: Math.max(-WORLD_HALF, c.y - halfH),
                xmax: Math.min(WORLD_HALF, c.x + halfW),
                ymax: Math.min(WORLD_HALF, c.y + halfH),
                spatialReference: { wkid: 102100, latestWkid: 3857 },
              },
            },
          };
        })()
      : null;

  const webMap: Record<string, unknown> = {
    operationalLayers: operational,
    baseMap,
    spatialReference: { wkid: 102100, latestWkid: 3857 },
    authoringApp: 'GratisGIS',
    authoringAppVersion: '1',
    version: '2.30',
    ...(view ? { initialState: view } : {}),
  };
  return { webMap, notes, missing, layerCount: operational.length };
}

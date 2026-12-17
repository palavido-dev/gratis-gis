// SPDX-License-Identifier: AGPL-3.0-or-later
import { lookupField } from '../../featureserver/esri-sql.js';
import type { EsriLayerSchema } from '../../featureserver/esri-fields.js';
import type { WhereNode } from '../../featureserver/esri-where.js';
import { OgcServiceError } from '../ogc-exception.js';
import { DEFAULT_TILE_STYLE, type TileStyle } from '../render/tile-render.js';
import { literal } from '../wfs/wfs-filter.js';

/**
 * A map item as a WMS service: which of its layers become WMS layers and how
 * each is drawn. Pure: no database, no HTTP. Access is decided elsewhere; a
 * layer only ever draws data its own data layer lets the caller read.
 *
 * What the map holds is read as plain JSON, because it is stored data and may
 * be older or newer than the types. Anything not understood falls back to the
 * default look rather than failing the request.
 */

export interface MapLayerLike {
  id: string;
  title: string;
  opacity: number;
  /** The data layer item and, for a v3 item, its layer key. */
  itemId: string;
  layerKey: string | null;
  style: Record<string, Record<string, unknown> | undefined>;
  renderer: { kind?: string; field?: string; categories?: unknown; stops?: unknown; colors?: unknown } | null;
  filter: { combinator?: string; clauses?: unknown } | null;
  /** False when the map's per-layer matrix makes the layer view-only for this caller. */
  queryable: boolean;
  /** What the map applies to this layer that a WMS request cannot express (a time range, a geographic clip), or null. */
  unsupported: string | null;
}

/** A time range only restricts when it has a bound; a layer with a field and no from or to draws everything. */
function unsupportedOf(l: Record<string, unknown>): string | null {
  const t = l['timeFilter'];
  if (isObj(t) && ((typeof t['from'] === 'string' && t['from'] !== '') || (typeof t['to'] === 'string' && t['to'] !== ''))) return 'a time filter';
  if (typeof l['boundaryFilterItemId'] === 'string' && l['boundaryFilterItemId'] !== '') return 'a geographic clip';
  return null;
}

/** Map layer ids reach an XML name, so only the plain shape is accepted. */
const LAYER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAME_RE = /^(?:gg:)?M([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})__([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/i;

export function mapLayerName(mapId: string, layerId: string): string {
  return `gg:M${mapId}__${layerId}`;
}

export function parseMapLayerName(name: string): { mapId: string; layerId: string } | null {
  const m = NAME_RE.exec(name.trim());
  return m ? { mapId: m[1]!.toLowerCase(), layerId: m[2]! } : null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The layers of a map that are drawn from a data layer, in the map's own order (top of the stack first). */
export function mapDataLayers(data: unknown): MapLayerLike[] {
  const layers = isObj(data) && Array.isArray(data['layers']) ? (data['layers'] as unknown[]) : [];
  const out: MapLayerLike[] = [];
  for (const l of layers) {
    if (!isObj(l) || typeof l['id'] !== 'string' || !LAYER_ID.test(l['id'])) continue;
    const source = l['source'];
    if (!isObj(source) || source['kind'] !== 'data-layer' || typeof source['itemId'] !== 'string') continue;
    // A relate (`via`) narrows rows by a parent layer at runtime; it cannot be drawn here.
    if (source['via'] !== undefined && source['via'] !== null) continue;
    out.push({
      id: l['id'],
      title: typeof l['title'] === 'string' && l['title'] !== '' ? l['title'] : l['id'],
      opacity: typeof l['opacity'] === 'number' && Number.isFinite(l['opacity']) ? Math.min(1, Math.max(0, l['opacity'])) : 1,
      itemId: source['itemId'],
      layerKey: typeof source['layerKey'] === 'string' && source['layerKey'] !== '' ? source['layerKey'] : null,
      style: isObj(l['style']) ? (l['style'] as MapLayerLike['style']) : {},
      renderer: isObj(l['renderer']) ? (l['renderer'] as MapLayerLike['renderer']) : null,
      filter: isObj(l['filter']) ? (l['filter'] as MapLayerLike['filter']) : null,
      queryable: !(isObj(l['effective']) && l['effective']['query'] === false),
      unsupported: unsupportedOf(l),
    });
  }
  return out;
}

/** `#RGB` or `#RRGGBB` as `#rrggbb`; anything else (rgba, names) is not drawn from and gives the fallback. */
export function hexColor(c: unknown, fallback: string): string {
  if (typeof c !== 'string') return fallback;
  const t = c.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(t)) return t.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(t)) return `#${t[1]}${t[1]}${t[2]}${t[2]}${t[3]}${t[3]}`.toLowerCase();
  return fallback;
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** How the map styles a layer, as the tile drawing understands it. Icons draw as plain circles. */
export function styleOf(layer: MapLayerLike): TileStyle {
  const d = DEFAULT_TILE_STYLE;
  const point = layer.style['point'] ?? {};
  const line = layer.style['line'] ?? {};
  const polygon = layer.style['polygon'] ?? {};
  return {
    fillColor: hexColor(polygon['fillColor'], d.fillColor),
    fillOpacity: num(polygon['fillOpacity'], d.fillOpacity, 0, 1),
    outlineColor: hexColor(polygon['strokeColor'], d.outlineColor),
    outlineWidth: num(polygon['strokeWidth'], d.outlineWidth, 0, 20),
    lineColor: hexColor(line['color'], d.lineColor),
    lineWidth: num(line['width'], d.lineWidth, 0, 30),
    pointColor: hexColor(point['color'], d.pointColor),
    pointRadius: num(point['radius'], d.pointRadius, 1, 40),
    pointOutlineColor: hexColor(point['strokeColor'], d.pointOutlineColor),
    pointOutlineWidth: num(point['strokeWidth'], d.pointOutlineWidth, 0, 10),
  };
}

/** The same style with one colour class applied: fill, line and point take the class colour, outlines stay as styled. */
export function withColor(style: TileStyle, color: string): TileStyle {
  return { ...style, fillColor: color, lineColor: color, pointColor: color };
}

/** The attribute a colour renderer reads, or null for a simple one. */
export function rendererField(layer: MapLayerLike): string | null {
  const r = layer.renderer;
  if (!r || typeof r.field !== 'string') return null;
  return r.kind === 'unique-values' || r.kind === 'class-breaks' ? r.field : null;
}

/** Sort and de-duplicate class stops, each with its colour, as the web map does. Null when the shape is wrong. */
export function normalizeBreaks(stops: unknown[], colors: unknown[]): { stops: number[]; colors: unknown[] } | null {
  if (stops.length === 0 || colors.length !== stops.length + 1) return null;
  const pairs = stops
    .map((stop, i) => ({ stop, color: colors[i + 1], i }))
    .filter((p): p is { stop: number; color: unknown; i: number } => typeof p.stop === 'number' && Number.isFinite(p.stop))
    .sort((a, b) => a.stop - b.stop || a.i - b.i);
  const outStops: number[] = [];
  const outColors: unknown[] = [colors[0]];
  for (const p of pairs) {
    if (outStops.length > 0 && outStops[outStops.length - 1] === p.stop) continue;
    outStops.push(p.stop);
    outColors.push(p.color);
  }
  return outStops.length === 0 ? null : { stops: outStops, colors: outColors };
}

/** The class colour for one feature's value, or null when the layer's own colour applies. */
export function classColor(layer: MapLayerLike, raw: unknown): string | null {
  const r = layer.renderer;
  if (!r) return null;
  if (r.kind === 'unique-values' && Array.isArray(r.categories)) {
    if (raw === null || raw === undefined) return null;
    const key = String(raw);
    for (const c of r.categories as unknown[]) {
      if (isObj(c) && String(c['value']) === key) return hexColor(c['color'], '') || null;
    }
    return null;
  }
  if (r.kind === 'class-breaks' && Array.isArray(r.stops) && Array.isArray(r.colors)) {
    // The web map reads the value with to-number: a missing value is 0, text that is not a number has no class.
    const v = raw === null || raw === undefined ? 0 : typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(v)) return null;
    const classes = normalizeBreaks(r.stops as unknown[], r.colors as unknown[]);
    if (!classes) return null;
    let i = 0;
    while (i < classes.stops.length && v >= classes.stops[i]!) i++;
    return hexColor(classes.colors[i], '') || null;
  }
  return null;
}

const unsupported = (what: string) => new OgcServiceError('OptionNotSupported', `The map's layer filter uses ${what}, which WMS cannot draw`, 'LAYERS');

/**
 * The map layer's own filter as a where tree, or null when it has none. A
 * filter that cannot be expressed is refused, never skipped: drawing more
 * than the map shows would mislead.
 */
export function filterWhere(layer: MapLayerLike, schema: EsriLayerSchema): WhereNode | null {
  if (layer.unsupported) throw unsupported(layer.unsupported);
  const f = layer.filter;
  if (!f || !Array.isArray(f.clauses) || f.clauses.length === 0) return null;
  const items: WhereNode[] = [];
  for (const c of f.clauses as unknown[]) {
    if (!isObj(c) || typeof c['field'] !== 'string' || typeof c['op'] !== 'string') throw unsupported('a clause it cannot read');
    const op = c['op'];
    const value = typeof c['value'] === 'string' ? c['value'] : String(c['value'] ?? '');
    let field;
    try {
      field = { name: lookupField(schema, c['field']).name };
    } catch {
      throw unsupported(`the field ${c['field']}`);
    }
    switch (op) {
      case '==':
      case '!=':
      case '>':
      case '>=':
      case '<':
      case '<=':
        {
          const cmp: WhereNode = { t: 'cmp', op: op === '==' ? '=' : op === '!=' ? '<>' : op, field, value: literal(value, schema, field.name) };
          // The web map's "is not" keeps features with no value; SQL's <> would drop them.
          items.push(op === '!=' ? { t: 'or', items: [cmp, { t: 'null', field, negated: false }] } : cmp);
        }
        break;
      case 'contains':
        items.push({ t: 'like', field: { ...field, fn: 'lower' }, pattern: `%${value.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`, escape: '\\', negated: false });
        break;
      case 'is-null':
        items.push({ t: 'null', field, negated: false });
        break;
      case 'is-not-null':
        items.push({ t: 'null', field, negated: true });
        break;
      default:
        throw unsupported(`the ${op} test`);
    }
  }
  return items.length === 1 ? items[0]! : { t: f.combinator === 'any' ? 'or' : 'and', items };
}

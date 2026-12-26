// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * MapLibre drawings overlay shared by the map editor canvas and the
 * print-preview MapSnapshot (#154 / #159 Phase 3).
 *
 * Owns a single GeoJSON source (`drawings:overlay`) and layers:
 *   - drawings:fill / drawings:stroke: pin Points (kind=pin)
 *   - drawings:text: text annotation labels (kind=text)
 *   - drawings:line: LineString stroke (line + arrow)
 *   - drawings:arrow-head: tip marker for kind=arrow
 *   - drawings:poly-fill / drawings:poly-outline: Polygon (polygon + circle)
 *   - drawings:dimensions: length and area labels for shapes that
 *     have `dimensions` set (saved measurements)
 *
 * Color comes from each feature's properties (`color`), stamped at
 * flatten time from the parent drawing set. Visibility on a set
 * hides its features via a filter on `setId`.
 */
import type * as maplibregl from 'maplibre-gl';
import type { DrawingSet } from '@gratis-gis/shared-types';
import { dimensionLabelFeatures } from './measure-labels';

/**
 * Minimal projection of a DrawingSet the renderer needs. Keeps the
 * overlay insulated from panel-only fields (comments, threads).
 */
export type DrawingSetForRender = Pick<
  DrawingSet,
  'id' | 'color' | 'visible' | 'features'
>;

export const DRAWINGS_SOURCE_ID = 'drawings:overlay';
export const DRAWINGS_FILL_LAYER_ID = 'drawings:fill';
export const DRAWINGS_STROKE_LAYER_ID = 'drawings:stroke';
export const DRAWINGS_TEXT_LAYER_ID = 'drawings:text';
export const DRAWINGS_LINE_LAYER_ID = 'drawings:line';
export const DRAWINGS_ARROW_HEAD_LAYER_ID = 'drawings:arrow-head';
export const DRAWINGS_ARROW_IMAGE_ID = 'drawings-arrow-head';

/**
 * The arrow tip is drawn as a small signed-distance-field icon instead of
 * a text glyph, so it needs no font range (#1517). Points up; the layer
 * rotates it by the bearing.
 */
export function buildArrowSdf(size = 48): { width: number; height: number; data: Uint8ClampedArray } {
  const data = new Uint8ClampedArray(size * size * 4);
  const c = size / 2;
  // Triangle with the tip at the top, inset 8 px so the halo has room.
  const pts: Array<[number, number]> = [
    [c, 8],
    [size - 10, size - 10],
    [10, size - 10],
  ];
  const segDist = (px: number, py: number, a: [number, number], b: [number, number]) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
  };
  const inside = (px: number, py: number) => {
    let pos = false;
    let neg = false;
    for (let i = 0; i < 3; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % 3]!;
      const cr = (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
      if (cr > 0) pos = true;
      if (cr < 0) neg = true;
    }
    return !(pos && neg);
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let d = Infinity;
      for (let i = 0; i < 3; i++) d = Math.min(d, segDist(px, py, pts[i]!, pts[(i + 1) % 3]!));
      const signed = inside(px, py) ? d : -d;
      // MapLibre reads the edge at alpha 191 and ~8 levels per pixel.
      const a = Math.max(0, Math.min(255, 191 + signed * 12));
      const o = (y * size + x) * 4;
      data[o + 3] = a;
    }
  }
  return { width: size, height: size, data };
}

function ensureArrowImage(m: maplibregl.Map): void {
  if (m.hasImage(DRAWINGS_ARROW_IMAGE_ID)) return;
  const img = buildArrowSdf();
  m.addImage(DRAWINGS_ARROW_IMAGE_ID, img, { sdf: true, pixelRatio: 2 });
}
export const DRAWINGS_POLY_FILL_LAYER_ID = 'drawings:poly-fill';
export const DRAWINGS_POLY_OUTLINE_LAYER_ID = 'drawings:poly-outline';
export const DRAWINGS_DIMENSIONS_LAYER_ID = 'drawings:dimensions';

/** Bottom-to-top paint order used when re-asserting z-order. */
export const DRAWINGS_LAYER_IDS = [
  DRAWINGS_POLY_FILL_LAYER_ID,
  DRAWINGS_POLY_OUTLINE_LAYER_ID,
  DRAWINGS_LINE_LAYER_ID,
  DRAWINGS_ARROW_HEAD_LAYER_ID,
  DRAWINGS_STROKE_LAYER_ID,
  DRAWINGS_FILL_LAYER_ID,
  DRAWINGS_TEXT_LAYER_ID,
  DRAWINGS_DIMENSIONS_LAYER_ID,
] as const;

export interface FlattenedDrawings {
  featureCollection: GeoJSON.FeatureCollection;
  hiddenSetIds: string[];
}

/**
 * Flatten drawing sets into a FeatureCollection plus the list of
 * set ids that should be filtered out of the MapLibre layers.
 */
/** WCAG relative luminance of a `#rrggbb` colour; null when it is not one. */
function hexLuminance(hex: string): number | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

/**
 * The colour a drawing's text label is drawn in: the set's own colour,
 * darkened until it reaches 4.5:1 against the white halo around the
 * text. The palette's red, orange, amber, green, cyan, blue, violet
 * and pink are 1.9 to 3.9:1 on white, so a label drawn in them was
 * hard to read (#1550). Lines, fills and markers keep the true colour;
 * only the words change, and the hue is kept.
 */
export function readableLabelColor(hex: string, minRatio = 4.5): string {
  const lum = hexLuminance(hex);
  if (lum === null) return hex;
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())!;
  const n = parseInt(m[1]!, 16);
  let r = (n >> 16) & 255;
  let g = (n >> 8) & 255;
  let b = n & 255;
  const ratio = (): number => 1.05 / ((hexLuminance(toHex(r, g, b)) ?? 0) + 0.05);
  for (let i = 0; i < 60 && ratio() < minRatio; i++) {
    r = Math.round(r * 0.93);
    g = Math.round(g * 0.93);
    b = Math.round(b * 0.93);
  }
  return toHex(r, g, b);
}

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function flattenDrawingSets(
  sets: DrawingSetForRender[],
): FlattenedDrawings {
  const features: GeoJSON.Feature[] = [];
  const hiddenSetIds: string[] = [];
  for (const set of sets) {
    if (!set.visible) hiddenSetIds.push(set.id);
    for (const f of set.features) {
      if (!f.geometry) continue;
      const color = f.style?.color ?? set.color;
      const props = {
        setId: set.id,
        color,
        textColor: readableLabelColor(color),
        kind: f.kind,
        label: f.label ?? '',
        strokeWidth: f.style?.strokeWidth ?? (f.kind === 'arrow' ? 4 : 3),
        fillOpacity: f.style?.fillOpacity ?? 0.25,
      };
      features.push({
        type: 'Feature',
        id: f.id,
        geometry: f.geometry as GeoJSON.Geometry,
        properties: props,
      });
      // Measurement labels, worked out from the geometry so they
      // stay right after the shape is edited. A circle is a 32-sided
      // polygon, so it gets its area but not 32 side lengths.
      if (f.dimensions && (f.dimensions.lengths || f.dimensions.area)) {
        const labels = dimensionLabelFeatures(f.geometry, {
          lengths: f.dimensions.lengths === true && f.kind !== 'circle',
          area: f.dimensions.area === true,
          lengthUnit: f.dimensions.lengthUnit ?? 'feet',
          areaUnit: f.dimensions.areaUnit ?? 'acres',
        });
        labels.forEach((label, i) => {
          features.push({
            ...label,
            id: `${f.id}:dim:${i}`,
            properties: { ...label.properties, setId: set.id, color, kind: 'dimension' },
          });
        });
      }
      // Arrow tip: a Point at the last vertex so we can paint a
      // rotated chevron without a custom SDF icon.
      if (f.kind === 'arrow') {
        const tip = arrowTip(f.geometry);
        if (tip) {
          features.push({
            type: 'Feature',
            id: `${f.id}:tip`,
            geometry: { type: 'Point', coordinates: tip.coordinates },
            properties: {
              ...props,
              kind: 'arrow-head',
              bearing: tip.bearing,
            },
          });
        }
      }
    }
  }
  return {
    featureCollection: { type: 'FeatureCollection', features },
    hiddenSetIds,
  };
}

/** Last vertex + forward bearing (degrees clockwise from north). */
export function arrowTip(
  geometry: unknown,
): { coordinates: [number, number]; bearing: number } | null {
  if (!geometry || typeof geometry !== 'object') return null;
  const g = geometry as { type?: string; coordinates?: unknown };
  if (g.type !== 'LineString' || !Array.isArray(g.coordinates)) return null;
  const coords = g.coordinates as number[][];
  if (coords.length < 2) return null;
  const a = coords[coords.length - 2]!;
  const b = coords[coords.length - 1]!;
  if (
    typeof a[0] !== 'number' ||
    typeof a[1] !== 'number' ||
    typeof b[0] !== 'number' ||
    typeof b[1] !== 'number'
  ) {
    return null;
  }
  // The glyph is rotated in the Web Mercator plane
  // (text-rotation-alignment 'map'), so the bearing has to be taken
  // there too. Raw degree differences skewed the head off its line
  // away from the equator (about 13 degrees at 51 N).
  const rad = Math.PI / 180;
  const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * rad) / 2));
  const bearing =
    Math.atan2((b[0] - a[0]) * rad, mercY(b[1]) - mercY(a[1])) / rad;
  return { coordinates: [b[0], b[1]], bearing };
}

/**
 * Idempotent: re-runs whenever drawings change. Removes the source
 * and layers when there is no markup so the renderer does not carry
 * stale state across maps.
 */
export function syncDrawings(
  m: maplibregl.Map,
  sets: DrawingSetForRender[],
): void {
  const { featureCollection: fc, hiddenSetIds } = flattenDrawingSets(sets);
  const features = fc.features;
  const existing = m.getSource(DRAWINGS_SOURCE_ID) as
    | maplibregl.GeoJSONSource
    | undefined;
  if (features.length === 0) {
    for (const id of DRAWINGS_LAYER_IDS) {
      if (m.getLayer(id)) m.removeLayer(id);
    }
    if (m.getSource(DRAWINGS_SOURCE_ID)) m.removeSource(DRAWINGS_SOURCE_ID);
    return;
  }
  if (existing) {
    existing.setData(fc);
  } else {
    m.addSource(DRAWINGS_SOURCE_ID, {
      type: 'geojson',
      data: fc,
    });
  }

  const visibilityFilter: unknown[] =
    hiddenSetIds.length === 0
      ? ['literal', true]
      : ['!', ['in', ['get', 'setId'], ['literal', hiddenSetIds]]];

  const ensurePinCircle = (
    id: string,
    paint: Record<string, unknown>,
  ) => {
    const filter: maplibregl.FilterSpecification = [
      'all',
      ['==', ['geometry-type'], 'Point'],
      ['==', ['get', 'kind'], 'pin'],
      visibilityFilter as never,
    ];
    if (!m.getLayer(id)) {
      m.addLayer({
        id,
        type: 'circle',
        source: DRAWINGS_SOURCE_ID,
        filter,
        paint,
      } as maplibregl.CircleLayerSpecification);
    } else {
      m.setFilter(id, filter);
    }
  };

  ensurePinCircle(DRAWINGS_STROKE_LAYER_ID, {
    'circle-radius': 10,
    'circle-color': '#ffffff',
    'circle-stroke-color': '#111827',
    'circle-stroke-width': 1.5,
  });
  ensurePinCircle(DRAWINGS_FILL_LAYER_ID, {
    'circle-radius': 6,
    'circle-color': ['get', 'color'],
    'circle-stroke-color': '#ffffff',
    'circle-stroke-width': 1.5,
  });

  const textFilter: maplibregl.FilterSpecification = [
    'all',
    ['==', ['geometry-type'], 'Point'],
    ['==', ['get', 'kind'], 'text'],
    visibilityFilter as never,
  ];
  if (!m.getLayer(DRAWINGS_TEXT_LAYER_ID)) {
    m.addLayer({
      id: DRAWINGS_TEXT_LAYER_ID,
      type: 'symbol',
      source: DRAWINGS_SOURCE_ID,
      filter: textFilter,
      layout: {
        'text-field': ['coalesce', ['get', 'label'], ''],
        'text-size': 14,
        'text-font': ['Noto Sans Regular'],
        'text-anchor': 'bottom',
        'text-offset': [0, -0.4],
        'text-allow-overlap': true,
      },
      paint: {
        'text-color': ['coalesce', ['get', 'textColor'], ['get', 'color']],
        'text-halo-color': '#ffffff',
        'text-halo-width': 1.5,
      },
    });
  } else {
    m.setFilter(DRAWINGS_TEXT_LAYER_ID, textFilter);
  }

  const lineFilter: maplibregl.FilterSpecification = [
    'all',
    ['==', ['geometry-type'], 'LineString'],
    [
      'any',
      ['==', ['get', 'kind'], 'line'],
      ['==', ['get', 'kind'], 'arrow'],
    ],
    visibilityFilter as never,
  ];
  if (!m.getLayer(DRAWINGS_LINE_LAYER_ID)) {
    m.addLayer({
      id: DRAWINGS_LINE_LAYER_ID,
      type: 'line',
      source: DRAWINGS_SOURCE_ID,
      filter: lineFilter,
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['coalesce', ['get', 'strokeWidth'], 3],
        'line-opacity': 0.95,
      },
      layout: {
        'line-cap': 'round',
        'line-join': 'round',
      },
    });
  } else {
    m.setFilter(DRAWINGS_LINE_LAYER_ID, lineFilter);
  }

  const arrowHeadFilter: maplibregl.FilterSpecification = [
    'all',
    ['==', ['geometry-type'], 'Point'],
    ['==', ['get', 'kind'], 'arrow-head'],
    visibilityFilter as never,
  ];
  if (!m.getLayer(DRAWINGS_ARROW_HEAD_LAYER_ID)) {
    ensureArrowImage(m);
    m.addLayer({
      id: DRAWINGS_ARROW_HEAD_LAYER_ID,
      type: 'symbol',
      source: DRAWINGS_SOURCE_ID,
      filter: arrowHeadFilter,
      layout: {
        'icon-image': DRAWINGS_ARROW_IMAGE_ID,
        'icon-size': 0.5,
        'icon-rotate': ['get', 'bearing'],
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
      paint: {
        'icon-color': ['get', 'color'],
        'icon-halo-color': '#ffffff',
        'icon-halo-width': 2,
      },
    });
  } else {
    m.setFilter(DRAWINGS_ARROW_HEAD_LAYER_ID, arrowHeadFilter);
  }

  const dimensionFilter: maplibregl.FilterSpecification = [
    'all',
    ['==', ['geometry-type'], 'Point'],
    ['==', ['get', 'kind'], 'dimension'],
    visibilityFilter as never,
  ];
  if (!m.getLayer(DRAWINGS_DIMENSIONS_LAYER_ID)) {
    m.addLayer({
      id: DRAWINGS_DIMENSIONS_LAYER_ID,
      type: 'symbol',
      source: DRAWINGS_SOURCE_ID,
      filter: dimensionFilter,
      layout: dimensionLabelLayout(),
      paint: dimensionLabelPaint(),
    });
  } else {
    m.setFilter(DRAWINGS_DIMENSIONS_LAYER_ID, dimensionFilter);
  }

  const polyFilter: maplibregl.FilterSpecification = [
    'all',
    ['==', ['geometry-type'], 'Polygon'],
    visibilityFilter as never,
  ];
  if (!m.getLayer(DRAWINGS_POLY_FILL_LAYER_ID)) {
    m.addLayer({
      id: DRAWINGS_POLY_FILL_LAYER_ID,
      type: 'fill',
      source: DRAWINGS_SOURCE_ID,
      filter: polyFilter,
      paint: {
        'fill-color': ['get', 'color'],
        'fill-opacity': ['coalesce', ['get', 'fillOpacity'], 0.25],
      },
    });
  } else {
    m.setFilter(DRAWINGS_POLY_FILL_LAYER_ID, polyFilter);
  }
  if (!m.getLayer(DRAWINGS_POLY_OUTLINE_LAYER_ID)) {
    m.addLayer({
      id: DRAWINGS_POLY_OUTLINE_LAYER_ID,
      type: 'line',
      source: DRAWINGS_SOURCE_ID,
      filter: polyFilter,
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['coalesce', ['get', 'strokeWidth'], 2],
        'line-opacity': 0.95,
      },
    });
  } else {
    m.setFilter(DRAWINGS_POLY_OUTLINE_LAYER_ID, polyFilter);
  }
}

/** Raise every drawings layer above data overlays (bottom to top). */
export function raiseDrawingsLayers(m: maplibregl.Map): void {
  for (const id of DRAWINGS_LAYER_IDS) {
    if (!m.getLayer(id)) continue;
    try {
      m.moveLayer(id);
    } catch {
      // Concurrent sync may have removed it; next run re-adds on top.
    }
  }
}

/**
 * Layout and paint for measurement labels, shared with the Measure
 * tool's live labels. Labels may not overlap: when sides are too
 * short on screen to fit their lengths, MapLibre drops some, keeping
 * the area or total first (`sort`).
 */
export function dimensionLabelLayout(): NonNullable<maplibregl.SymbolLayerSpecification['layout']> {
  return {
    'text-field': ['get', 'text'],
    'text-size': ['case', ['==', ['get', 'role'], 'segment'], 12, 14],
    'text-font': ['Noto Sans Regular'],
    'text-rotate': ['get', 'rotate'],
    'text-rotation-alignment': 'map',
    'text-offset': ['case', ['==', ['get', 'role'], 'segment'], ['literal', [0, -0.8]], ['literal', [0, 0]]],
    'text-anchor': ['case', ['==', ['get', 'role'], 'total'], 'bottom-left', 'center'],
    'text-padding': 2,
    'text-allow-overlap': false,
    'symbol-sort-key': ['get', 'sort'],
  };
}

export function dimensionLabelPaint(): NonNullable<maplibregl.SymbolLayerSpecification['paint']> {
  return {
    'text-color': '#111827',
    'text-halo-color': '#ffffff',
    'text-halo-width': 2,
  };
}

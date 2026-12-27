// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { layerRendererOrDefault, layerStyleOrDefault } from '@/lib/map-layer-paint';
import { List, X } from 'lucide-react';
import type { MapLayer } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';
import { isTableLayer } from './layer-metadata';
import type { GeometryFamily, LayerMetadata } from './layer-metadata';
import { renderIconSvg } from './map-icons';

interface Props {
  open: boolean;
  layers: MapLayer[];
  metadata: Record<string, LayerMetadata>;
  onClose: () => void;
}

/**
 * Floating legend that stays in sync with the map's visible layer
 * state. Renderer-aware: a simple layer gets one swatch, unique-values
 * lists its categories with colors, class-breaks shows a gradient
 * plus numeric range labels.
 *
 * Kept as a presentational component: it doesn't subscribe to map
 * events or manage its own selection, it just renders the current
 * MapLayer[] shape. That keeps the legend honest about what the
 * map is actually drawing.
 */
export function Legend({ open, layers, metadata, onClose }: Props) {
  const t = useT();
  if (!open) return null;

  // Group headers and non-spatial tables don't render anything on
  // the map, so they don't belong in the legend either. (#73)
  // isTableLayer accepts a metadata-less default so a layer that
  // hasn't loaded yet still gets the title-suffix shortcut, which
  // is the only reliable signal for arcgis-rest tables (their
  // geojson query against a table often fails outright).
  const emptyMeta = {
    fields: [] as string[],
    valuesByField: {} as Record<string, string[]>,
    sampleProperties: null,
    featureCollection: null,
    geometryTypes: new Set<GeometryFamily>(),
    isTable: false,
    error: null,
    loading: false,
  };
  const visible = layers.filter((l) => {
    if (!l.visible) return false;
    if (l.source.kind === 'group') return false;
    if (isTableLayer(l, metadata[l.id] ?? emptyMeta)) return false;
    return true;
  });

  return (
    <div className="absolute right-4 top-4 z-10 flex max-h-[60%] w-72 flex-col overflow-hidden rounded-lg border border-border bg-surface-1/95 shadow-raised backdrop-blur-xs max-md:left-3 max-md:right-3 max-md:top-16 max-md:w-auto max-md:max-h-[40%]">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <h3 className="inline-flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted">
          <List className="h-3.5 w-3.5" />
          {t('mapLegend.title')}
        </h3>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('mapLegend.closeAria')}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {visible.length === 0 ? (
        <div className="p-4 text-center text-xs text-muted">
          {t('mapLegend.empty')}
        </div>
      ) : (
        <ul className="flex-1 overflow-y-auto">
          {visible.map((layer) => (
            <li
              key={layer.id}
              className="border-b border-border px-3 py-2.5 last:border-0"
            >
              <div
                className="truncate text-sm font-medium text-ink-0"
                title={layer.title}
              >
                {layer.title}
              </div>
              <div className="mt-2">
                {(() => {
                  const g = metadata[layer.id]?.geometryTypes;
                  return (
                    <LayerSwatch
                      layer={layer}
                      {...(g ? { geometryTypes: g } : {})}
                    />
                  );
                })()}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TileImageryLabel() {
  const t = useT();
  return <div className="text-xs text-muted">{t('mapLegend.imagery')}</div>;
}

function LayerSwatch({
  layer,
  geometryTypes,
}: {
  layer: MapLayer;
  geometryTypes?: Set<GeometryFamily>;
}) {
  // #179 unit 3: point clouds color by the 3D overlay's scheme,
  // not the 2D renderer; show a matching ramp / label instead of
  // geometry swatches.
  if (layer.source.kind === 'point-cloud') {
    const scheme =
      layer.source.colorScheme ??
      (layer.source.hasRgb ? 'rgb' : 'elevation');
    if (scheme === 'rgb') {
      return (
        <div className="text-xs text-muted">Point colors from the file (RGB)</div>
      );
    }
    if (scheme === 'classification') {
      return (
        <div className="text-xs text-muted">
          ASPRS classification colors (ground, vegetation, buildings...)
        </div>
      );
    }
    const ramp =
      scheme === 'intensity'
        ? 'linear-gradient(to right, #222, #eee)'
        : 'linear-gradient(to right, #440154, #3b528b, #21918c, #5ec962, #fde725)';
    const [lo, hi] =
      scheme === 'intensity' ? ['low', 'high'] : ['low elevation', 'high'];
    return (
      <div>
        <div
          className="h-2.5 w-full rounded-sm"
          style={{ background: ramp }}
        />
        <div className="mt-0.5 flex justify-between text-2xs text-muted">
          <span>{lo}</span>
          <span>{hi}</span>
        </div>
      </div>
    );
  }
  // #185: tile layers are prerendered imagery; there is no renderer
  // to legend, so a plain label keeps the entry honest.
  if (layer.source.kind === 'tile') {
    return <TileImageryLabel />;
  }
  const r = layerRendererOrDefault(layer);

  // Categorical + graduated swatches shape to the layer's geometry
  // (circle for points, stripe for lines, square for polygons) so a
  // point layer symbolized by category reads as points, not squares.
  // The simple-renderer path below was already geometry-aware; these
  // two branches were not, which made every categorized point / line
  // layer render as a grid of squares (#175 follow-up).
  const family = dominantFamily(geometryTypes);

  if (r.kind === 'unique-values' && r.categories.length > 0 && r.field) {
    return (
      <div>
        <div className="mb-1 text-2xs uppercase tracking-wide text-muted">
          by {r.field}
        </div>
        <ul className="space-y-1">
          {r.categories.map((c) => (
            <li key={c.value} className="flex items-center gap-2 text-xs">
              <CategoryMark color={c.color} family={family} />
              <span className="truncate">{c.value || '(empty)'}</span>
            </li>
          ))}
          <FallbackRow layer={layer} family={family} />
        </ul>
      </div>
    );
  }

  if (
    r.kind === 'class-breaks' &&
    r.field &&
    r.stops.length > 0 &&
    r.colors.length === r.stops.length + 1
  ) {
    // Linear gradient as the visual hook, individual class ranges in a
    // list below so the numbers are readable.
    const gradient = r.colors.join(', ');
    return (
      <div>
        <div className="mb-1 text-2xs uppercase tracking-wide text-muted">
          {r.field}
        </div>
        <div
          aria-hidden="true"
          className="h-2 rounded border border-border"
          style={{ backgroundImage: `linear-gradient(to right, ${gradient})` }}
        />
        <ul className="mt-1 space-y-0.5 text-2xs">
          {r.colors.map((color, i) => {
            const label =
              i === 0
                ? `< ${r.stops[0]}`
                : i === r.colors.length - 1
                  ? `\u2265 ${r.stops[r.stops.length - 1]}`
                  : `${r.stops[i - 1]} to < ${r.stops[i]}`;
            return (
              <li key={i} className="flex items-center gap-2">
                <CategoryMark color={color} family={family} />
                <span className="truncate text-muted">{label}</span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  if (
    r.kind === 'time-bins' &&
    r.field &&
    r.boundaries.length > 0 &&
    r.bins.length === r.boundaries.length + 1
  ) {
    // Same binning the canvas draws: below the first boundary, between
    // each pair, and at or after the last.
    return (
      <div>
        <div className="mb-1 text-2xs uppercase tracking-wide text-muted">
          by {r.field}
        </div>
        <ul className="space-y-0.5 text-2xs">
          {r.bins.map((bin, i) => {
            const range =
              i === 0
                ? `< ${r.boundaries[0]}`
                : i === r.bins.length - 1
                  ? `\u2265 ${r.boundaries[r.boundaries.length - 1]}`
                  : `${r.boundaries[i - 1]} to < ${r.boundaries[i]}`;
            return (
              <li key={i} className="flex items-center gap-2">
                <CategoryMark color={bin.color} family={family} />
                <span className="truncate text-muted">{bin.label || range}</span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  // Simple renderer (or an in-progress unique-values / class-breaks).
  // Only show swatches for geometries the layer actually contains.
  // If metadata hasn't told us yet, show everything: it's better than
  // missing a mark for a geometry the user knows is there.
  return (
    <SimpleSwatches
      layer={layer}
      {...(geometryTypes ? { geometryTypes } : {})}
    />
  );
}

function SimpleSwatches({
  layer,
  geometryTypes,
}: {
  layer: MapLayer;
  geometryTypes?: Set<GeometryFamily>;
}) {
  const s = layerStyleOrDefault(layer);
  const showAll = !geometryTypes || geometryTypes.size === 0;
  const showPolygon = showAll || geometryTypes.has('polygon');
  const showLine = showAll || geometryTypes.has('line');
  const showPoint = showAll || geometryTypes.has('point');

  return (
    <ul className="space-y-1 text-xs">
      {showPolygon ? (
        <li className="flex items-center gap-2">
          <PolygonMark
            fill={s.polygon.fillColor}
            stroke={s.polygon.strokeColor}
            fillOpacity={s.polygon.fillOpacity}
          />
          <span className="text-muted">polygon</span>
        </li>
      ) : null}
      {showLine ? (
        <li className="flex items-center gap-2">
          <LineMark color={s.line.color} />
          <span className="text-muted">line</span>
        </li>
      ) : null}
      {showPoint ? (
        <li className="flex items-center gap-2">
          {s.point.symbol === 'icon' &&
          s.point.iconName &&
          // Uploaded icons are files, not bundled glyphs, and
          // renderIconSvg has no markup for them; a plain dot beats
          // an empty mark.
          !s.point.iconName.startsWith('upload:') ? (
            <IconMark
              iconName={s.point.iconName}
              color={s.point.iconTint !== false ? s.point.color : '#111827'}
            />
          ) : (
            <PointMark
              fill={s.point.color}
              stroke={s.point.strokeColor}
              radius={s.point.radius}
            />
          )}
          <span className="text-muted">point</span>
        </li>
      ) : null}
    </ul>
  );
}

function FallbackRow({
  layer,
  family,
}: {
  layer: MapLayer;
  family: GeometryFamily;
}) {
  // The "other" catch-all mirrors the categories' shape so the row
  // doesn't reintroduce a square under a list of circles / stripes.
  // Dashed to read as "everything not listed above." The colour is
  // the one the canvas falls back to for this geometry: point colour
  // for points, line colour for lines, fill for polygons.
  const color =
    family === 'point'
      ? layerStyleOrDefault(layer).point.color
      : family === 'line'
        ? layerStyleOrDefault(layer).line.color
        : layerStyleOrDefault(layer).polygon.fillColor;
  if (family === 'point') {
    return (
      <li className="flex items-center gap-2 text-xs">
        <span
          aria-hidden="true"
          className="inline-block h-3 w-3 shrink-0 rounded-full border border-dashed border-border"
          style={{ backgroundColor: color }}
        />
        <span className="truncate text-muted">other</span>
      </li>
    );
  }
  if (family === 'line') {
    return (
      <li className="flex items-center gap-2 text-xs">
        <span
          aria-hidden="true"
          className="inline-block h-0.5 w-4 shrink-0 rounded"
          style={{ backgroundColor: color }}
        />
        <span className="truncate text-muted">other</span>
      </li>
    );
  }
  return (
    <li className="flex items-center gap-2 text-xs">
      <span
        aria-hidden="true"
        className="inline-block h-3.5 w-3.5 shrink-0 rounded-sm border border-dashed border-border"
        style={{ backgroundColor: color }}
      />
      <span className="truncate text-muted">other</span>
    </li>
  );
}

/**
 * The layer's dominant geometry family for categorical / graduated
 * legend swatches. A layer is effectively single-geometry; when the
 * metadata reports several (or none yet) we prefer the most
 * point-like so a mixed layer still reads as marks rather than
 * blocks. Defaults to polygon when metadata has not resolved, which
 * keeps the pre-metadata render identical to the old behavior.
 */
function dominantFamily(geometryTypes?: Set<GeometryFamily>): GeometryFamily {
  if (!geometryTypes || geometryTypes.size === 0) return 'polygon';
  if (geometryTypes.has('point')) return 'point';
  if (geometryTypes.has('line')) return 'line';
  return 'polygon';
}

/**
 * A single categorical / graduated swatch shaped to the layer
 * geometry: a filled dot for points, a stripe for lines, a rounded
 * square for polygons. The color is the category / class color, so
 * the shape communicates geometry while the fill communicates the
 * class, matching what the canvas paints.
 */
function CategoryMark({
  color,
  family,
}: {
  color: string;
  family: GeometryFamily;
}) {
  if (family === 'point') {
    return (
      <span
        aria-hidden="true"
        className="inline-block h-3 w-3 shrink-0 rounded-full border border-black/20"
        style={{ backgroundColor: color }}
      />
    );
  }
  if (family === 'line') {
    return (
      <span
        aria-hidden="true"
        className="inline-block h-0.5 w-4 shrink-0 rounded"
        style={{ backgroundColor: color }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block h-3.5 w-3.5 shrink-0 rounded-sm border border-border"
      style={{ backgroundColor: color }}
    />
  );
}

function PolygonMark({
  fill,
  stroke,
  fillOpacity,
}: {
  fill: string;
  stroke: string;
  fillOpacity: number;
}) {
  // #264: when the polygon's fill is effectively transparent
  // (e.g. Riverside Parcels: fillColor=blue but fillOpacity=0
  // and strokeColor=green) the canvas paints invisible fill +
  // colored stroke. Reflect that in the legend so the user sees
  // the same outline-only mark instead of a fake-blue square.
  // Threshold matches the field-runtime LayerSwatch (#264, e91b8e8)
  // so the two surfaces stay consistent.
  const hollow = fillOpacity < 0.15;
  if (hollow) {
    return (
      <span
        aria-hidden="true"
        className="inline-block h-4 w-4 shrink-0 rounded-sm"
        style={{
          backgroundColor: 'transparent',
          // 2px so the color reads at 16px on hi-DPI screens.
          border: `2px solid ${stroke}`,
        }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block h-4 w-4 shrink-0 rounded-sm"
      style={{
        backgroundColor: fill,
        opacity: Math.max(fillOpacity, 0.15),
        border: `1px solid ${stroke}`,
      }}
    />
  );
}

function LineMark({ color }: { color: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-0.5 w-4 shrink-0 rounded"
      style={{ backgroundColor: color }}
    />
  );
}

function IconMark({
  iconName,
  color,
}: {
  iconName: string;
  color: string;
}) {
  const svg = renderIconSvg(iconName, { stroke: color }) ?? '';
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function PointMark({
  fill,
  stroke,
  radius,
}: {
  fill: string;
  stroke: string;
  radius: number;
}) {
  const px = Math.min(Math.max(radius, 4), 10);
  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 rounded-full"
      style={{
        width: `${px * 1.5}px`,
        height: `${px * 1.5}px`,
        backgroundColor: fill,
        border: `1px solid ${stroke}`,
      }}
    />
  );
}

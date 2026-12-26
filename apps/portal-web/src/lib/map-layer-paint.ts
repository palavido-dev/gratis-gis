// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  DEFAULT_LAYER_RENDERER,
  DEFAULT_LAYER_STYLE,
  type MapLayerRenderer,
  type MapLayerStyle,
} from '@gratis-gis/shared-types';

/**
 * The look of a map layer, for the readers that draw it.
 *
 * A layer saved with no `style` or `renderer` (the QGIS plugin leaves them
 * out when its layer had no portal equivalent, and a script may too) is a
 * meaningful state: the phones read it as "use the plain palette". So the
 * API returns it as stored, and a web reader that has to draw or describe
 * the layer fills the gap here, in memory only, where it can never be
 * saved back. A `style` that is present but partial (only `point`, say) is
 * merged per geometry, so a reader of `style.line` does not fall over.
 */
export function layerStyleOrDefault(layer: {
  style?: Partial<MapLayerStyle> | null;
}): MapLayerStyle {
  const s = layer.style;
  if (!s || typeof s !== 'object') return DEFAULT_LAYER_STYLE;
  return {
    ...DEFAULT_LAYER_STYLE,
    ...s,
    point: { ...DEFAULT_LAYER_STYLE.point, ...(s.point ?? {}) },
    line: { ...DEFAULT_LAYER_STYLE.line, ...(s.line ?? {}) },
    polygon: { ...DEFAULT_LAYER_STYLE.polygon, ...(s.polygon ?? {}) },
  };
}

export function layerRendererOrDefault(layer: {
  renderer?: MapLayerRenderer | null;
}): MapLayerRenderer {
  const r = layer.renderer;
  return r && typeof r === 'object' ? r : DEFAULT_LAYER_RENDERER;
}

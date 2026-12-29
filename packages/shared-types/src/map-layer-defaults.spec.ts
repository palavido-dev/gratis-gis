// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  DEFAULT_LAYER_ACCESS,
  DEFAULT_LAYER_INTERACTIONS,
  DEFAULT_LAYER_LABELS,
  DEFAULT_LAYER_SEARCH,
  DEFAULT_LAYER_STYLE,
  effectiveStyleAtZoom,
  scaledStyleExpression,
  withMapDataDefaults,
  withMapLayerDefaults,
} from './map';

// The shape the QGIS plugin publishes: an id, a title, a source, and
// symbology only when it had some.
const minimal = {
  id: 'qgis-Sites',
  title: 'Sites',
  visible: true,
  opacity: 1,
  source: { kind: 'data-layer', itemId: 'abc', layerKey: 'sites' },
};

describe('withMapLayerDefaults', () => {
  it('fills the settings blocks the readers use without checking', () => {
    const out = withMapLayerDefaults(minimal) as Record<string, unknown>;
    expect(out.interactions).toEqual(DEFAULT_LAYER_INTERACTIONS);
    expect(out.labels).toEqual(DEFAULT_LAYER_LABELS);
    expect(out.search).toEqual(DEFAULT_LAYER_SEARCH);
    expect(out.access).toEqual(DEFAULT_LAYER_ACCESS);
    expect(out.popup).toBeDefined();
    expect(out.scale).toBeDefined();
    expect(out.filter).toBeNull();
    expect(out.source).toEqual(minimal.source);
  });

  it('never invents a style or a renderer: the phones read their absence as "plain palette"', () => {
    const out = withMapLayerDefaults(minimal) as Record<string, unknown>;
    expect('style' in out).toBe(false);
    expect('renderer' in out).toBe(false);
  });

  it('keeps what is there and tops up a partly filled settings block', () => {
    const out = withMapLayerDefaults({
      ...minimal,
      interactions: { editingEnabled: true },
      labels: { enabled: true, template: '{{name}}' },
    }) as Record<string, any>;
    expect(out.interactions).toEqual({ ...DEFAULT_LAYER_INTERACTIONS, editingEnabled: true });
    expect(out.labels.enabled).toBe(true);
    expect(out.labels.template).toBe('{{name}}');
    expect(out.labels.size).toBe(DEFAULT_LAYER_LABELS.size);
  });

  it('leaves a legacy popup alone so the editor can still infer its mode', () => {
    const popup = { fields: ['a', 'b'] };
    expect((withMapLayerDefaults({ ...minimal, popup }) as any).popup).toEqual(popup);
  });

  it('uses the name when a layer has no title, and leaves the title absent otherwise', () => {
    expect((withMapLayerDefaults({ id: 'x', name: 'Roads' }) as any).title).toBe('Roads');
    // The phones fall back to the dataset's label when the title is missing.
    expect('title' in (withMapLayerDefaults({ id: 'x' }) as object)).toBe(false);
    expect((withMapLayerDefaults({ id: 'x' }) as any).visible).toBe(true);
    expect((withMapLayerDefaults({ id: 'x' }) as any).opacity).toBe(1);
  });

  it('is safe to run twice and does not share objects with the defaults', () => {
    const once = withMapLayerDefaults(minimal);
    expect(withMapLayerDefaults(once)).toEqual(once);
    (once as any).interactions.editingEnabled = true;
    expect(DEFAULT_LAYER_INTERACTIONS.editingEnabled).toBe(false);
  });

  it('passes anything that is not an object through untouched', () => {
    expect(withMapLayerDefaults(null)).toBeNull();
    expect(withMapLayerDefaults('x')).toBe('x');
  });
});

describe('withMapDataDefaults', () => {
  it('fills every layer and keeps the rest of the map', () => {
    const out = withMapDataDefaults({ version: 1, zoom: 4, layers: [minimal, minimal] }) as any;
    expect(out.zoom).toBe(4);
    expect(out.layers).toHaveLength(2);
    expect(out.layers[1].interactions).toEqual(DEFAULT_LAYER_INTERACTIONS);
  });

  it('leaves data with no layers array alone', () => {
    expect(withMapDataDefaults({ version: 1 })).toEqual({ version: 1 });
    expect(withMapDataDefaults(null)).toBeNull();
  });
});

describe('style readers on a layer with no style', () => {
  it('effectiveStyleAtZoom and scaledStyleExpression fall back to the default style', () => {
    const layer = { ...minimal } as never;
    expect(effectiveStyleAtZoom(layer, 5)).toEqual(DEFAULT_LAYER_STYLE);
    const expr = scaledStyleExpression(layer, (st) => st.polygon.fillColor);
    expect(expr).toBe(DEFAULT_LAYER_STYLE.polygon.fillColor);
  });

  it('fills a partial style per geometry', () => {
    const layer = { ...minimal, style: { point: { color: '#ff0000' } } } as never;
    expect(effectiveStyleAtZoom(layer, 5).line).toEqual(DEFAULT_LAYER_STYLE.line);
  });
});

describe('withMapDataDefaults camera', () => {
  it('copies a camera kept in a view block to the top level', () => {
    const out = withMapDataDefaults({ version: 1, view: { center: [-78.1, 35.2], zoom: 11.5 }, layers: [] }) as any;
    expect(out.center).toEqual([-78.1, 35.2]);
    expect(out.zoom).toBeCloseTo(11.5 - 0.9183, 3);
    expect(out.view).toEqual({ center: [-78.1, 35.2], zoom: 11.5 });
  });

  it('does not take the zoom below zero', () => {
    const out = withMapDataDefaults({ version: 1, view: { center: [0, 0], zoom: 0.3 } }) as any;
    expect(out.zoom).toBe(0);
  });

  it('keeps a valid top level camera', () => {
    const out = withMapDataDefaults({ version: 1, center: [1, 2], zoom: 3, view: { center: [9, 9], zoom: 9 } }) as any;
    expect(out.center).toEqual([1, 2]);
    expect(out.zoom).toBe(3);
  });

  it('ignores a view block that is not a camera', () => {
    expect(withMapDataDefaults({ version: 1, view: { center: ['a', 'b'] } })).toEqual({ version: 1, view: { center: ['a', 'b'] } });
  });
});

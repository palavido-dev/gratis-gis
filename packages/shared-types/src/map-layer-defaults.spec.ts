// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  DEFAULT_LAYER_ACCESS,
  DEFAULT_LAYER_INTERACTIONS,
  DEFAULT_LAYER_LABELS,
  DEFAULT_LAYER_RENDERER,
  DEFAULT_LAYER_SEARCH,
  DEFAULT_LAYER_STYLE,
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
  it('fills every block the readers rely on', () => {
    const out = withMapLayerDefaults(minimal) as Record<string, unknown>;
    expect(out.style).toEqual(DEFAULT_LAYER_STYLE);
    expect(out.renderer).toEqual(DEFAULT_LAYER_RENDERER);
    expect(out.interactions).toEqual(DEFAULT_LAYER_INTERACTIONS);
    expect(out.labels).toEqual(DEFAULT_LAYER_LABELS);
    expect(out.search).toEqual(DEFAULT_LAYER_SEARCH);
    expect(out.access).toEqual(DEFAULT_LAYER_ACCESS);
    expect(out.popup).toBeDefined();
    expect(out.scale).toBeDefined();
    expect(out.filter).toBeNull();
    expect(out.source).toEqual(minimal.source);
  });

  it('keeps what is there and tops up a partly filled settings block', () => {
    const out = withMapLayerDefaults({
      ...minimal,
      interactions: { editingEnabled: true },
      labels: { enabled: true, template: '{{name}}' },
      renderer: { kind: 'unique-value', field: 'status' },
    }) as Record<string, any>;
    expect(out.interactions).toEqual({ ...DEFAULT_LAYER_INTERACTIONS, editingEnabled: true });
    expect(out.labels.enabled).toBe(true);
    expect(out.labels.template).toBe('{{name}}');
    expect(out.labels.size).toBe(DEFAULT_LAYER_LABELS.size);
    // A present renderer is never mixed with the default one.
    expect(out.renderer).toEqual({ kind: 'unique-value', field: 'status' });
  });

  it('leaves a legacy popup alone so the editor can still infer its mode', () => {
    const popup = { fields: ['a', 'b'] };
    expect((withMapLayerDefaults({ ...minimal, popup }) as any).popup).toEqual(popup);
  });

  it('uses the name when a layer has no title, and the id when it has neither', () => {
    expect((withMapLayerDefaults({ id: 'x', name: 'Roads' }) as any).title).toBe('Roads');
    expect((withMapLayerDefaults({ id: 'x' }) as any).title).toBe('x');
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

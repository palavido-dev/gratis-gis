// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CustomAppData, ViewerData } from '@gratis-gis/shared-types';

import { buildAppData, needsCustomApp } from './build-app.js';
import type { AppWidget } from './build-plan.js';

const targets = [{ dataLayerId: 'item-1', layerKey: 'buildings' }];
const app = (widgets: AppWidget[]) => ({
  title: 'A',
  widgets: widgets.map((kind) => ({ kind })),
});

describe('buildAppData', () => {
  it('keeps the plain viewer, with its default tools, when no widgets are named', () => {
    const data = buildAppData(app([]), 'map-1', targets);
    expect(data.template).toBe('viewer');
    const viewer = (data.config as { viewer: ViewerData }).viewer;
    expect(viewer.mapId).toBe('map-1');
    expect(viewer.targets).toEqual(targets);
    expect(viewer.tools).toEqual(['select', 'measure', 'attribute-table', 'legend', 'print']);
  });

  it('maps viewer widgets to viewer tools', () => {
    const data = buildAppData(app(['legend', 'measure']), 'map-1', targets);
    expect(data.template).toBe('viewer');
    expect((data.config as { viewer: ViewerData }).viewer.tools).toEqual([
      'select',
      'legend',
      'measure',
    ]);
  });

  it.each(['whats-here', 'search', 'layer-list', 'basemap-gallery'] as const)(
    'becomes a custom app for %s',
    (widget) => {
      expect(needsCustomApp(app([widget]))).toBe(true);
      expect(buildAppData(app([widget]), 'map-1', targets).template).toBe('custom');
    },
  );

  it('builds one map widget and binds each other widget to it', () => {
    const data = buildAppData(
      app(['whats-here', 'search', 'legend', 'layer-list', 'basemap-gallery', 'print', 'attribute-table']),
      'map-1',
      targets,
    );
    const custom = (data.config as { custom: CustomAppData }).custom;
    expect(custom.mapId).toBe('map-1');
    const widgets = custom.pages[0]!.widgets;
    const map = widgets.filter((widget) => widget.kind === 'map');
    expect(map).toHaveLength(1);
    for (const widget of widgets.filter((entry) => entry.kind !== 'map')) {
      const config = widget.config as { mapWidgetId?: string; syncWithMapWidgetId?: string };
      expect(config.mapWidgetId ?? config.syncWithMapWidgetId).toBe(map[0]!.id);
    }
    expect(widgets.map((widget) => widget.kind).sort()).toEqual(
      ['attribute-table', 'basemap-gallery', 'layer-list', 'legend', 'map', 'print', 'search', 'whats-here'].sort(),
    );
  });

  it('binds the attribute table to the first source after migration', () => {
    const data = buildAppData(app(['whats-here', 'attribute-table']), 'map-1', targets);
    const custom = (data.config as { custom: CustomAppData }).custom;
    const table = custom.pages[0]!.widgets.find((widget) => widget.kind === 'attribute-table')!;
    expect((table.config as { sourceId?: string }).sourceId).toBe(custom.sources![0]!.id);
  });

  it('gives no two widgets the same place or the same id', () => {
    const data = buildAppData(
      app(['whats-here', 'search', 'legend', 'layer-list', 'basemap-gallery', 'print', 'attribute-table']),
      'map-1',
      targets,
    );
    const widgets = (data.config as { custom: CustomAppData }).custom.pages[0]!.widgets;
    expect(new Set(widgets.map((widget) => widget.id)).size).toBe(widgets.length);
    const cells = widgets
      .filter((widget) => widget.kind !== 'map' && widget.layout.colSpan <= 16)
      .map((widget) => `${widget.layout.col}:${widget.layout.row}`);
    expect(new Set(cells).size).toBe(cells.length);
  });

  it('points the attribute table at the layer its widget names', () => {
    const two = [
      { dataLayerId: 'item-1', layerKey: 'buildings' },
      { dataLayerId: 'item-2', layerKey: 'lots' },
    ];
    const data = buildAppData(
      { title: 'A', widgets: [{ kind: 'whats-here' }, { kind: 'attribute-table', layerRef: 'lots' }] },
      'map-1',
      two,
      ['buildings', 'lots'],
    );
    const custom = (data.config as { custom: CustomAppData }).custom;
    const table = custom.pages[0]!.widgets.find((widget) => widget.kind === 'attribute-table')!;
    expect((table.config as { sourceId?: string }).sourceId).toBe(custom.sources![1]!.id);
  });

  it('leaves the table out when there is no layer to read', () => {
    const data = buildAppData(app(['whats-here', 'attribute-table']), 'map-1', []);
    const widgets = (data.config as { custom: CustomAppData }).custom.pages[0]!.widgets;
    expect(widgets.some((widget) => widget.kind === 'attribute-table')).toBe(false);
  });
});

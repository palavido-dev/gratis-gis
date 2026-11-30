// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  DEFAULT_CUSTOM_APP,
  DEFAULT_VIEWER_TOOLS,
  migrateCustomAppData,
  type CustomAppData,
  type CustomLayout,
  type CustomWidget,
  type PanelArrangement,
  type ViewerData,
  type ViewerTarget,
  type ViewerTool,
  type WebAppData,
} from '@gratis-gis/shared-types';

import { CUSTOM_ONLY_WIDGETS, type AppWidget, type BuildApp } from './build-plan.js';

/**
 * Turns the app part of a plan into the saved shape. An app that asks
 * for nothing special stays the plain viewer. An app that asks for
 * What's Here, search, a layer list or a basemap gallery becomes a
 * custom app, because only that template has them. Both read the same
 * map the plan built, and both use the defaults the app builder uses.
 */

const VIEWER_TOOL_FOR: Partial<Record<AppWidget, ViewerTool>> = {
  legend: 'legend',
  'attribute-table': 'attribute-table',
  measure: 'measure',
  print: 'print',
};

const TOOL_BUTTONS = ['whats-here', 'search', 'basemap-gallery', 'print'] as const;

export function needsCustomApp(app: BuildApp): boolean {
  return app.widgets.some((widget) => CUSTOM_ONLY_WIDGETS.has(widget.kind));
}

export function buildAppData(
  app: BuildApp,
  mapId: string,
  targets: ViewerTarget[],
  /** The plan ref of each target, in the same order, so a widget can name its layer. */
  targetRefs: string[] = [],
): WebAppData {
  if (needsCustomApp(app)) {
    return {
      version: 1,
      template: 'custom',
      config: { template: 'custom', custom: customApp(app, mapId, targets, targetRefs) },
    };
  }
  const tools: ViewerTool[] =
    app.widgets.length === 0
      ? [...DEFAULT_VIEWER_TOOLS]
      : ['select', ...app.widgets.flatMap((widget) => VIEWER_TOOL_FOR[widget.kind] ?? [])];
  const viewer: ViewerData = { version: 1, mapId, targets, tools };
  return { version: 1, template: 'viewer', config: { template: 'viewer', viewer } };
}

/** Where a panel opens, as the app builder sets it for each kind. */
function panel(widget: AppWidget): PanelArrangement {
  const base: PanelArrangement = {
    placement: 'floating',
    anchor: 'top-right',
    width: 320,
    height: 420,
    offsetX: 12,
    offsetY: 12,
    animation: 'fade',
  };
  switch (widget) {
    case 'search':
      return { ...base, anchor: 'top-center', width: 420, height: 240 };
    case 'basemap-gallery':
      return { ...base, height: 360 };
    case 'print':
      return { ...base, width: 280, height: 180 };
    case 'attribute-table':
      return { ...base, anchor: 'bottom-center', width: 720, height: 280 };
    default:
      return { ...base, width: 280 };
  }
}

/**
 * Layout is written in the first grid (12 columns, 48 pixel rows), as
 * the viewer-to-custom conversion does, then migrated to the current
 * grid, so the page looks the same as one built by hand.
 */
function customApp(
  app: BuildApp,
  mapId: string,
  targets: ViewerTarget[],
  targetRefs: string[],
): CustomAppData {
  const wanted = new Set(app.widgets.map((widget) => widget.kind));
  const mapWidgetId = 'w_map';
  const widgets: CustomWidget[] = [
    {
      id: mapWidgetId,
      kind: 'map',
      layout: { col: 1, row: 1, colSpan: 9, rowSpan: 12 },
      config: { kind: 'map', showNavigation: true },
    },
  ];

  // Small icon buttons, three to a row, down the side column.
  const buttons = TOOL_BUTTONS.filter((widget) => wanted.has(widget));
  buttons.forEach((widget, index) => {
    const layout: CustomLayout = {
      col: 10 + (index % 3),
      row: 1 + Math.floor(index / 3),
      colSpan: 1,
      rowSpan: 1,
    };
    widgets.push({
      id: `w_${widget}`,
      kind: widget,
      layout,
      config:
        widget === 'whats-here'
          ? { kind: 'whats-here', mapWidgetId, showLabel: false }
          : ({
              kind: widget,
              mapWidgetId,
              displayMode: 'tool',
              panelArrangement: panel(widget),
              ...(widget === 'search' ? { geocodingEnabled: true } : {}),
            } as CustomWidget['config']),
    });
  });

  // Lists run down the side column under the buttons.
  let row = 1 + Math.ceil(buttons.length / 3);
  for (const widget of ['layer-list', 'legend'] as const) {
    if (!wanted.has(widget)) continue;
    widgets.push({
      id: `w_${widget}`,
      kind: widget,
      layout: { col: 10, row, colSpan: 3, rowSpan: 4 },
      config:
        widget === 'layer-list'
          ? { kind: 'layer-list', mapWidgetId, allowToggle: true }
          : { kind: 'legend', mapWidgetId },
    });
    row += 4;
  }

  const tableRef = app.widgets.find((widget) => widget.kind === 'attribute-table')?.layerRef;
  const tableIndex = tableRef ? Math.max(0, targetRefs.indexOf(tableRef)) : 0;
  if (wanted.has('attribute-table') && targets.length > 0) {
    widgets.push({
      id: 'w_attribute-table',
      kind: 'attribute-table',
      layout: { col: 1, row: 13, colSpan: 12, rowSpan: 4 },
      config: {
        kind: 'attribute-table',
        targetIndex: tableIndex,
        syncWithMapWidgetId: mapWidgetId,
      },
    });
  }

  return migrateCustomAppData({
    ...DEFAULT_CUSTOM_APP,
    version: 1,
    mapId,
    targets,
    pages: [{ id: 'home', title: 'Home', widgets }],
  });
}

/**
 * The widgets of the given kinds as a custom app would hold them, for
 * adding to an app that exists. They read the map widget named
 * `w_map`; the caller points them at the real one. Kinds that need a
 * layer of their own (the attribute table) are not made here.
 */
export function customWidgetsFor(kinds: AppWidget[], mapId: string): CustomWidget[] {
  const app = customApp(
    { title: '', widgets: kinds.map((kind) => ({ kind })) },
    mapId,
    [],
    [],
  );
  return app.pages[0]!.widgets.filter(
    (widget) => widget.kind !== 'map' && (kinds as string[]).includes(widget.kind),
  );
}

/** The viewer tool a widget kind maps to, if the plain viewer has it. */
export function viewerToolFor(kind: AppWidget): ViewerTool | undefined {
  return VIEWER_TOOL_FOR[kind];
}

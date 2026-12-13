// SPDX-License-Identifier: AGPL-3.0-or-later
// Custom web app payloads: the operations dashboard and the Start here tour.
// Shapes follow the showcase dashboards in apps/portal-api/content/samples.

const wrap = (custom) => ({ config: { custom, template: 'custom' }, version: 1, template: 'custom' });

const indicator = (id, col, label, aggregate, valueField, extra = {}) => ({
  id, kind: 'indicator',
  config: { kind: 'indicator', label, format: { grouping: true, ...(extra.format ?? {}) }, sourceId: 's0', aggregate, ...(valueField ? { valueField } : {}), targetIndex: 0 },
  layout: { col, row: 1, colSpan: 48, rowSpan: 40 },
});
const chart = (id, layout, title, groupBy, chartType, extra = {}) => ({
  id, kind: 'chart', allowMaximize: true,
  config: { kind: 'chart', title, groupBy, sourceId: 's0', aggregate: 'count', chartType, targetIndex: 0, ...extra },
  layout,
});

/**
 * A read-only viewer over a saved map. A public map has no page a signed-out
 * visitor can open (item pages need sign-in); the viewer's run page is public.
 */
export function viewerApp({ mapId, layerId, layerKey = 'requests' }) {
  return {
    template: 'viewer', version: 1,
    config: {
      template: 'viewer',
      viewer: {
        version: 1, mapId,
        targets: [{ dataLayerId: layerId, layerKey }],
        tools: ['select', 'measure', 'attribute-table', 'legend', 'print'],
      },
    },
  };
}

export function dashboardApp({ mapId, layerId }) {
  return wrap({
    mapId,
    version: 5,
    blueprint: 'dashboard',
    themePresetId: 'slate',
    refreshSeconds: 60,
    header: { title: 'Public Works Operations Board', subtitle: 'Example data for the invented town of Harlow Falls: service requests from the last eighteen months.' },
    targets: [],
    sources: [{ id: 's0', layer: { editable: false, layerKey: 'requests', dataLayerId: layerId }, followMapWidgetId: 'w_map' }],
    pages: [{
      id: 'home', title: 'Operations',
      widgets: [
        indicator('w_i1', 1, 'Requests received', 'count'),
        indicator('w_i2', 49, 'Average days open', 'avg', 'days_open', { format: { decimals: 1 } }),
        indicator('w_i3', 97, 'Longest open (days)', 'max', 'days_open'),
        indicator('w_i4', 145, 'Total crew attention (days open)', 'sum', 'days_open', { format: { compact: true } }),
        { id: 'w_f1', kind: 'filter', config: { kind: 'filter', sourceId: 's0', targetIndex: 0, field: 'category', label: 'Category', presentation: 'dropdown' }, layout: { col: 1, row: 41, colSpan: 192, rowSpan: 24 } },
        { id: 'w_map', kind: 'map', allowMaximize: true, config: { kind: 'map', mapId, showNavigation: true }, layout: { col: 1, row: 65, colSpan: 80, rowSpan: 240 } },
        chart('w_c1', { col: 81, row: 65, colSpan: 112, rowSpan: 76 }, 'Requests by category', 'category', 'bar', { xAxisLabel: 'Category', yAxisLabel: 'Requests' }),
        chart('w_c2', { col: 81, row: 141, colSpan: 40, rowSpan: 84 }, 'Status', 'status', 'pie'),
        chart('w_c3', { col: 121, row: 141, colSpan: 72, rowSpan: 84 }, 'By ward', 'ward', 'bar-horizontal', { xAxisLabel: 'Ward', yAxisLabel: 'Requests' }),
        chart('w_c4', { col: 81, row: 225, colSpan: 112, rowSpan: 80 }, 'Average days open by category', 'category', 'bar',
          { aggregate: 'avg', valueField: 'days_open', xAxisLabel: 'Category', yAxisLabel: 'Days' }),
        { id: 'w_t1', kind: 'attribute-table', allowMaximize: true, config: { kind: 'attribute-table', sourceId: 's0', targetIndex: 0, syncWithMapWidgetId: 'w_map', maxRows: 200 }, layout: { col: 1, row: 305, colSpan: 192, rowSpan: 100 } },
      ],
    }],
  });
}

export function startHereApp({ mapId, viewerId, opsId, opsViewerId }) {
  // Signed-out visitors can open the viewer and the app runtime, but not an item's detail page.
  const viewerLink = (id, label) => `[${label}](/items/${id}/viewer/run)`;
  const appLink = (id, label) => `[${label}](/items/${id}/custom/run)`;
  const md = [
    '## Welcome to the Harlow Falls demo',
    'Harlow Falls is an invented town. The basemap underneath is real, with real streets and buildings, but every request, ward, hydrant, facility and name drawn on top of it is example data, not a real agency record. You can break it: the demo resets itself every night.',
    '',
    '### As a resident (no sign-in)',
    `1. Open ${viewerLink(viewerId, 'the explorer map')}. Click a request to read it and its work log.`,
    `2. Open ${appLink(opsId, 'the operations board')}. Pick a category and watch every chart and the map follow.`,
    '3. Open the [open data page](/open) to download the example wards and service requests as GeoJSON, CSV, Shapefile or File Geodatabase.',
    '',
    '### As a field crew member (sign in as tester-contributor)',
    '1. Open the Street Tree Inventory collection (example data) on your phone, or in the browser field app.',
    '2. Add a tree. Notice the questions that appear only when the tree is in poor shape.',
    '3. Submit, then find it on the map.',
    '',
    '### As GIS staff (sign in as tester-admin)',
    `1. Open ${viewerLink(opsViewerId, 'Service Requests by Age')} and change how it is colored.`,
    '2. Open Requests per ward under Derived layers: a spatial join that stays current by itself.',
    '3. Share a layer with the Town Council (example) group, read only.',
    '',
    '### As the person who runs the system (tester-admin)',
    'Look at Admin: roles, housekeeping, geocoding and backups. Connect QGIS or ArcGIS Pro to the same layers with the links on each layer page.',
  ].join('\n');
  return wrap({
    mapId,
    version: 5,
    themePresetId: 'forest',
    header: { title: 'Start here', subtitle: 'A five-minute tour of GratisGIS, with example data' },
    targets: [],
    sources: [],
    pages: [{
      id: 'home', title: 'Tour',
      widgets: [
        { id: 'w_text', kind: 'text', config: { kind: 'text', preset: 'body', markdown: md }, layout: { col: 1, row: 1, colSpan: 90, rowSpan: 200 } },
        { id: 'w_map', kind: 'map', allowMaximize: true, config: { kind: 'map', mapId, showNavigation: true }, layout: { col: 91, row: 1, colSpan: 102, rowSpan: 200 } },
      ],
    }],
  });
}

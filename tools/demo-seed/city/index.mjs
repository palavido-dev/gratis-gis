// SPDX-License-Identifier: AGPL-3.0-or-later
// The city module: reference layers, service requests, maps, dashboards,
// derived layers, groups and the Start here app. Runs after the field
// collections (seed.mjs) and uses the same title-based reruns.
import { mapLayer, syncTileSettings } from '../lib/util.mjs';
import {
  LAYER_TITLES, wardsLayer, facilitiesLayer, hydrantsLayer, requestsLayer, cityRecords,
} from './data.mjs';
import { BOUNDARY_RING } from './places.mjs';
import { COLLECTIONS } from '../collections/index.mjs';
import { getDefaultBasemap } from '../lib/build.mjs';
import { reportTemplates, travelTime, mapBook } from './extras.mjs';
import { dashboardApp, startHereApp, viewerApp } from './apps.mjs';

const CENTER = [-78.8690, 38.4500];
const REQ_COLORS = ['#c62828', '#f9a825', '#2e7d32'];

/** True when the sublayer has no rows yet (or the check is not possible, as in a dry run). */
async function isEmpty(api, itemId, layerKey) {
  if (api.dryRun) return true;
  const r = await api.get(`/items/${itemId}/layers/${layerKey}/features-page?limit=1`);
  const n = typeof r?.total === 'number' ? r.total : Array.isArray(r?.features) ? r.features.length : (Array.isArray(r) ? r.length : 1);
  return n === 0;
}

async function ensureLayer(api, opts, { title, description, tags, layers, access, openData = false }) {
  const existing = await api.findItem('data_layer', title);
  let id = existing?.id;
  if (existing) {
    console.log(`  keep data_layer "${title}"`);
  } else {
    id = (await api.upsertItem('data_layer', {
      title, description, tags, access, data: { version: 3, storageType: 'postgis', layers },
    })).id;
  }
  // Records load into any sublayer that is still empty, so a run that stopped
  // halfway finishes on the next try, and rows never double up (ids are seeded).
  const empty = {};
  for (const l of layers) empty[l.id] = await isEmpty(api, id, l.id);
  if (!api.dryRun) {
    const full = await api.get(`/items/${id}`);
    const patch = {};
    if (full.access !== access) patch.access = access;
    if (openData && !full.openData) Object.assign(patch, { openData: true, license: 'CC0-1.0' });
    if (Object.keys(patch).length) await api.patch(`/items/${id}`, { ...patch, expectedUpdatedAt: full.updatedAt });
    if (existing) await syncTileSettings(api, id, layers);
  }
  return { id, empty };
}

async function load(api, itemId, layerKey, rows) {
  for (let i = 0; i < rows.length; i += 50) {
    await api.post(`/items/${itemId}/layers/${layerKey}/features`, { features: rows.slice(i, i + 50) });
  }
  console.log(`  records ${layerKey}: ${rows.length}`);
}

export async function seedCity(api, opts, today) {
  const pub = opts.access === 'org' ? 'public' : opts.access;
  const data = cityRecords(today);
  const tags = ['example', 'city'];
  console.log('\n== Harlow Falls: reference layers');

  const wards = await ensureLayer(api, opts, {
    title: LAYER_TITLES.wards, access: pub, tags: [...tags, 'boundaries'],
    description: 'Four example wards with an example population. Invented boundaries, not a real town (example data).', layers: wardsLayer(), openData: true,
  });
  if (wards.empty.wards) await load(api, wards.id, 'wards', data.wardRows);

  const fac = await ensureLayer(api, opts, {
    title: LAYER_TITLES.facilities, access: pub, tags: [...tags, 'facilities'],
    description: 'Example fire stations, a police office, schools, a library, a hospital and town buildings, placed at invented spots (example data).', layers: facilitiesLayer(),
  });
  if (fac.empty.facilities) await load(api, fac.id, 'facilities', data.facilityRows);

  const hyd = await ensureLayer(api, opts, {
    title: LAYER_TITLES.hydrants, access: pub, tags: [...tags, 'water', 'assets'],
    description: 'Example fire hydrants with a flow test table under each one, placed at invented spots. Shows related records (example data).', layers: hydrantsLayer(),
  });
  if (hyd.empty.hydrants) await load(api, hyd.id, 'hydrants', data.hydrants.map(({ globalId, geometry, properties }) => ({ globalId, geometry, properties })));
  if (hyd.empty.flow_tests) {
    await load(api, hyd.id, 'flow_tests', data.hydrants.flatMap((h) => h.tests.map((t) => ({ globalId: t.globalId, properties: { ...t.properties, hydrant_gid: h.globalId } }))));
  }

  const req = await ensureLayer(api, opts, {
    title: LAYER_TITLES.requests, access: pub, tags: [...tags, 'service-requests', '311'],
    description: 'Resident reports (potholes, lights, trash, trees) with a work log under each request. Eighteen months of invented history (example data).',
    layers: requestsLayer(), openData: true,
  });
  if (req.empty.requests) await load(api, req.id, 'requests', data.requests.map(({ globalId, geometry, properties }) => ({ globalId, geometry, properties })));
  if (req.empty.work_log) {
    await load(api, req.id, 'work_log', data.requests.flatMap((r) => r.log.map((l) => ({ globalId: l.globalId, properties: { ...l.properties, request_gid: r.globalId } }))));
  }

  console.log('\n== Harlow Falls: boundary and maps');
  await api.upsertItem('geo_boundary', {
    title: 'Harlow Falls study area (example data)', access: pub, tags,
    description: 'The area the example town covers. Used for clipping and area-limited sharing (example data).',
    data: { version: 1, geometry: { type: 'Polygon', coordinates: [BOUNDARY_RING] }, note: 'Invented rectangle around the example downtown.' },
  });

  const wardLayer = mapLayer({
    id: 'wards', title: 'Wards', itemId: wards.id, layerKey: 'wards', geometry: 'polygon', label: '{{name}}', labelSize: 16, labelsMinZoom: 12,
    popupFields: ['name', 'population'], popupTitle: '{{name}}',
    style: { polygon: { fillColor: '#5c6bc0', fillOpacity: 0.06, strokeColor: '#3949ab', strokeWidth: 2, strokeDashStyle: 'dashed' } },
  });
  const facLayer = mapLayer({
    id: 'facilities', title: 'Public facilities', itemId: fac.id, layerKey: 'facilities', geometry: 'point',
    by: 'kind', categories: [['Fire station', '#c62828'], ['Police', '#1e88e5'], ['Library', '#6d4c41'], ['School', '#f9a825'],
      ['Hospital', '#e91e63'], ['Public works', '#00838f'], ['Government', '#5c6bc0']],
    label: '{{name}}', popupFields: ['name', 'kind', 'staffed', 'ward'], popupTitle: '{{name}}', labelsMinZoom: 14,
    style: { point: { radius: 9 } },
  });
  const hydLayer = mapLayer({
    id: 'hydrants', title: 'Fire hydrants', itemId: hyd.id, layerKey: 'hydrants', geometry: 'point',
    by: 'status', categories: [['In service', '#1e88e5'], ['Needs flow test', '#f9a825'], ['Out of service', '#c62828']],
    label: '{{hydrant_id}}', labelsMinZoom: 15.5, popupFields: ['hydrant_id', 'status', 'install_year', 'street'], popupTitle: 'Hydrant {{hydrant_id}}',
    style: { point: { radius: 5 } },
  });
  const reqByStatus = mapLayer({
    id: 'requests', title: 'Service requests', itemId: req.id, layerKey: 'requests', geometry: 'point',
    by: 'status', categories: [['Open', REQ_COLORS[0]], ['In progress', REQ_COLORS[1]], ['Closed', REQ_COLORS[2]]],
    label: '{{category}}', labelsMinZoom: 15, popupTitle: '{{request_no}}: {{category}}',
    popupFields: ['category', 'status', 'priority', 'reported_at', 'closed_at', 'days_open', 'ward', 'street', 'crew', 'description'],
    searchFields: ['request_no', 'category', 'street'], style: { point: { radius: 6 } },
  });
  const reqByAge = mapLayer({
    id: 'requests-age', title: 'Service requests by days open', itemId: req.id, layerKey: 'requests', geometry: 'point',
    label: '{{category}}', labelsMinZoom: 15,
    popupTitle: '{{request_no}}: {{category}}', popupFields: ['category', 'status', 'days_open', 'street'],
    searchFields: ['request_no', 'category', 'street'], style: { point: { radius: 6 } },
  });
  reqByAge.renderer = { kind: 'class-breaks', field: 'days_open', stops: [3, 14, 60], colors: ['#2e7d32', '#f9a825', '#ef6c00', '#c62828'] };
  reqByAge.filter = null;

  // MapData.layers index 0 is the TOP of the stack: requests first, wards (a fill) last, or the
  // wards swallow every click on a request.
  const mapBase = { version: 1, basemap: getDefaultBasemap(), center: CENTER, zoom: 14, bearing: 0, pitch: 0, search: { enabled: true, geocoding: true } };
  const explorer = await api.upsertItem('map', {
    title: 'Harlow Falls Explorer (example data)', access: pub, tags,
    description: 'The public example map: wards, facilities, hydrants and every service request, colored by status.',
    data: { ...mapBase, layers: [reqByStatus, facLayer, hydLayer, wardLayer] },
  });
  const ops = await api.upsertItem('map', {
    title: 'Service Requests by Age (example data)', access: pub, tags,
    description: 'Each request colored by how long it has been open. Click a point for its work log.',
    data: { ...mapBase, layers: [reqByAge, facLayer, wardLayer] },
  });

  // A map has no page signed-out visitors can open, so the Explorer gets a read-only viewer for the tour to link to.
  const explorerViewer = await api.upsertItem('web_app', {
    title: 'Explore Harlow Falls (example data)', access: pub, tags: [...tags, 'viewer'],
    description: 'The Harlow Falls Explorer map in a read-only viewer: click a request to read it, open the table, print.',
    data: viewerApp({ mapId: explorer.id, layerId: req.id }),
  });

  console.log('\n== Harlow Falls: derived layers');
  const src = (id, layerKey) => ({ kind: 'data_layer', itemId: id, layerKey });
  const derived = async (title, description, source, pipeline) => api.upsertItem('derived_layer', {
    title, description, access: pub, tags: [...tags, 'analysis'],
    data: { version: 1, source, pipeline, featureLimit: 1000, outputSchema: [], bbox: [] },
  });
  await derived('Open high-priority requests (example data)', 'A filter: requests that are not closed and are marked High. Always current.',
    src(req.id, 'requests'), [{ tool: 'filter', params: { expression: "{{status}} != 'Closed' AND {{priority}} == 'High'" } }]);
  await derived('Requests per ward (example data)', 'A spatial join: each ward with the number of requests inside it.',
    src(wards.id, 'wards'), [{ tool: 'spatial-join', params: { otherSource: src(req.id, 'requests'), predicate: 'intersects', attributeStrategy: 'count', attrPrefix: 'joined_' } }]);
  await derived('Half-mile around fire stations (example data)', 'A buffer step on the fire stations: roughly the area an engine reaches first.',
    src(fac.id, 'facilities'), [
      { tool: 'filter', params: { expression: "{{kind}} == 'Fire station'" } },
      { tool: 'buffer', params: { mode: 'fixed', distance: 2640, unit: 'feet' } },
    ]);
  await derived('Slowest ten requests to close (example data)', 'Top-n on days open: the ten requests that took longest.',
    src(req.id, 'requests'), [
      { tool: 'filter', params: { expression: "{{status}} == 'Closed'" } },
      { tool: 'top-n', params: { field: 'days_open', n: 10, direction: 'desc' } },
    ]);

  console.log('\n== Harlow Falls: dashboards and Start here');
  const opsBoard = await api.upsertItem('web_app', {
    title: 'Public Works Operations Board (example data)', access: pub, tags: [...tags, 'dashboard'],
    description: 'Live indicators, charts, a category filter and the request table over the service request map. Refreshes every minute.',
    data: dashboardApp({ mapId: ops.id, layerId: req.id }),
  });
  await api.upsertItem('web_app', {
    title: 'Start here: tour of the example town (example data)', access: pub, tags: [...tags, 'tour'],
    description: 'A short guided page: what to open first as a resident, a field crew member, GIS staff and an administrator.',
    data: startHereApp({ mapId: explorer.id, viewerId: explorerViewer.id, opsId: opsBoard.id, opsMapId: ops.id }),
  });

  console.log('\n== Harlow Falls: groups');
  await ensureGroups(api, { requests: req.id, wards: wards.id, hydrants: hyd.id, facilities: fac.id });
  await reportTemplates(api, { requestsId: req.id, access: pub });
  // One-off checks: a failure in one must not stop the other.
  if (opts.travelTime) await travelTime(api).catch((e) => console.log(`  travel time failed: ${e.message}`));
  if (opts.mapBook) await mapBook(api, { mapId: explorer.id, requestsId: req.id }).catch((e) => console.log(`  map book failed: ${e.message}`));
}

async function collectionLayerIds(api) {
  const ids = [];
  for (const mod of COLLECTIONS) {
    const layer = await api.findItem('data_layer', mod.dataLayer.title);
    if (layer) ids.push(layer.id);
  }
  return ids;
}

async function ensureGroups(api, layers) {
  let list = [];
  try { const r = await api.get('/groups'); list = Array.isArray(r) ? r : (r.items ?? []); } catch (e) { console.log(`  groups unavailable: ${e.message}`); return; }
  const want = [
    ['Public Works Crew (example)', 'Example group: staff who work the requests and field collections.', 'edit', ['tester-contributor', 'tester-admin']],
    ['Town Council (example)', 'Example group: read-only access for council members.', 'view', ['tester-viewer', 'tester-admin']],
  ];
  for (const [title, description, permission, usernames] of want) {
    let g = list.find((x) => x.title === title && !x.deletedAt);
    if (!g && !api.dryRun) g = await api.post('/groups', { title, description, access: 'org' });
    if (!g) continue;
    console.log(`  group "${title}"`);
    for (const username of usernames) {
      try {
        const users = await api.get(`/users?q=${encodeURIComponent(username)}`);
        const u = (Array.isArray(users) ? users : users.items ?? []).find((x) => x.username === username);
        if (u) await api.post(`/groups/${g.id}/members`, { userId: u.id, role: 'member' }).catch(() => {});
      } catch { /* the account may not exist on this install */ }
    }
    // The crew edits the layer under each example collection: without an edit
    // share a submission from the field apps is refused. The crew account's
    // password is public and an edit share also allows layer settings changes,
    // so the public town layers are not included. The council reads two of them.
    const shared = permission === 'edit'
      ? await collectionLayerIds(api)
      : [layers.requests, layers.hydrants];
    for (const id of shared) {
      await api.post(`/items/${id}/share`, { principalType: 'group', principalId: g.id, permission }).catch((e) => console.log(`  share skipped: ${e.message}`));
    }
  }
}

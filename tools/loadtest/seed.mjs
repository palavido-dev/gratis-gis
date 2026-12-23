#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Creates the content a load test runs against: one point layer with
// attachments on, a map that draws it, a data collection on that map, and
// some background points so map views have something to draw. Everything is
// titled "loadtest <run id>" and recorded in the state file so cleanup.mjs
// can remove exactly what this run made.
//
//   node tools/loadtest/seed.mjs --base https://portal.example.org/api --key-file ./admin.key

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Api, parseArgs, readKeys, uuid } from './lib.mjs';

const opts = parseArgs(process.argv.slice(2), {
  base: { default: process.env.LOADTEST_BASE },
  keyFile: { default: process.env.LOADTEST_ADMIN_KEY_FILE },
  state: { default: 'tools/loadtest/results/state.json' },
  preload: { default: 3000, number: true },
  center: { default: '-77.9447,34.2257' },
  radiusKm: { default: 8, number: true },
  noCollection: { flag: true },
  allowRemote: { flag: true },
});

if (!opts.base || !opts.keyFile) {
  console.error('Usage: seed.mjs --base <https://host/api> --key-file <file> [--preload 3000] [--state path] [--no-collection]');
  process.exit(2);
}
// A load test must never point at a public demo by accident.
if (/(^|\/\/|\.)demo\./i.test(opts.base)) {
  console.error('Refusing to seed a host whose name starts with "demo". Load tests run against a scratch install.');
  process.exit(2);
}

const api = new Api({ base: opts.base, key: readKeys(opts.keyFile)[0] });
const runId = uuid().slice(0, 8);
const title = `loadtest ${runId}`;
const [lon0, lat0] = opts.center.split(',').map(Number);
const dLat = opts.radiusKm / 111;
const dLon = opts.radiusKm / (111 * Math.cos((lat0 * Math.PI) / 180));
const bbox = [lon0 - dLon, lat0 - dLat, lon0 + dLon, lat0 + dLat];
const created = [];

const field = (name, label, type, extra = {}) => ({ name, label, type, ...extra });

async function main() {
  const layer = {
    id: 'points', name: 'points', label: 'Load test points', geometryType: 'point',
    editingEnabled: true, attachmentsEnabled: true,
    fields: [
      field('asset_id', 'Asset ID', 'text'),
      field('condition', 'Condition', 'text'),
      field('notes', 'Notes', 'text'),
      field('inspector', 'Inspector', 'text'),
      field('visited_at', 'Visited', 'text'),
    ],
  };
  const dl = await api.post('/items', {
    type: 'data_layer', title, description: 'Created by tools/loadtest. Safe to delete.', tags: ['loadtest'],
    access: 'private', data: { version: 3, storageType: 'postgis', layers: [layer] },
  });
  created.push(dl.id);
  console.log(`data layer ${dl.id}`);

  const map = await api.post('/items', {
    type: 'map', title, description: 'Created by tools/loadtest.', tags: ['loadtest'], access: 'private',
    data: {
      version: 1, basemap: '', center: [lon0, lat0], zoom: 12, bearing: 0, pitch: 0,
      layers: [{ id: 'points', itemId: dl.id, layerKey: 'points', visible: true }],
      search: { enabled: false, geocoding: false },
    },
  });
  created.push(map.id);
  console.log(`map ${map.id}`);

  let collectionId = null;
  if (!opts.noCollection) {
    const c = await api.post('/items', {
      type: 'data_collection', title, description: 'Created by tools/loadtest.', tags: ['loadtest'], access: 'private',
      data: { version: 1, mapId: map.id, formBindings: {}, collectorAccess: { actions: 'add-edit', rows: 'all' } },
    });
    collectionId = c.id;
    created.push(c.id);
    console.log(`collection ${c.id}`);
  }

  let loaded = 0;
  while (loaded < opts.preload) {
    const n = Math.min(50, opts.preload - loaded);
    const features = Array.from({ length: n }, (_, i) => ({
      globalId: uuid(),
      geometry: { type: 'Point', coordinates: [bbox[0] + Math.random() * (bbox[2] - bbox[0]), bbox[1] + Math.random() * (bbox[3] - bbox[1])] },
      properties: { asset_id: `LT-${loaded + i}`, condition: ['Good', 'Fair', 'Poor'][(loaded + i) % 3], notes: '', inspector: 'preload', visited_at: new Date().toISOString() },
    }));
    await api.post(`/items/${dl.id}/layers/points/features`, { features });
    loaded += n;
  }
  console.log(`preloaded ${loaded} points`);

  const state = { runId, base: opts.base, layerItemId: dl.id, layerKey: 'points', mapId: map.id, collectionId, bbox, created };
  mkdirSync(dirname(opts.state), { recursive: true });
  writeFileSync(opts.state, JSON.stringify(state, null, 2));
  console.log(`wrote ${opts.state}`);
}

main().catch(async (err) => {
  console.error(String(err.message ?? err));
  // Leave nothing half-made behind.
  for (const id of created.reverse()) {
    try { await api.del(`/items/${id}`); await api.del(`/items/${id}/purge`); } catch { /* best effort */ }
  }
  process.exit(1);
});

#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Links an existing utility network to a collection so it reaches the field apps: makes (or updates) a map of the
// network's pipes and valves and a collection on that map with `networkId` set. Safe to rerun.
//
//   node tools/demo-seed/link-network.mjs --key-file <file> --network "Kitchener Water Network"
//   --base <url>         portal API (default https://demo.gratisgis.org/api)
//   --collection <title> collection title (default "<network title> (example)")
//   --center lon,lat     map centre (default Kitchener, Ontario)
//   --zoom <n>           default 13.5
//   --access org|public  default org
//   --dry-run            print the plan, change nothing
//
// The network and its layers must exist already (the Network item names its pipes and valves layers).
import { readFileSync } from 'node:fs';
import { Api } from './lib/client.mjs';
import { findBasemap } from './lib/basemap.mjs';
import { mapLayer } from './lib/util.mjs';
import { setDefaultBasemap, mapData } from './lib/build.mjs';

function parseArgs(argv) {
  const out = { base: process.env.GG_API_BASE ?? 'https://demo.gratisgis.org/api', access: 'org', center: [-80.4925, 43.4516], zoom: 13.5 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--base') out.base = argv[++i];
    else if (a === '--key-file') out.keyFile = argv[++i];
    else if (a === '--network') out.network = argv[++i];
    else if (a === '--collection') out.collection = argv[++i];
    else if (a === '--center') out.center = argv[++i].split(',').map(Number);
    else if (a === '--zoom') out.zoom = Number(argv[++i]);
    else if (a === '--access') out.access = argv[++i];
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.network) throw new Error('Pass --network "<title of the Network item>".');
  const key = opts.keyFile ? readFileSync(opts.keyFile, 'utf8').trim() : process.env.GG_API_KEY;
  if (!key && !opts.dryRun) throw new Error('Set GG_API_KEY or pass --key-file (the key is never printed).');
  const api = new Api({ base: opts.base, key: key ?? 'dry-run', dryRun: Boolean(opts.dryRun) });

  const net = opts.dryRun ? { id: 'network-id', data: { pipes: { itemId: 'pipes', layerKey: 'pipes' }, valves: { itemId: 'valves', layerKey: 'valves' } } }
    : await api.findItem('network', opts.network);
  if (!net) throw new Error(`No network titled "${opts.network}" owned by this key's account.`);
  const data = net.data ?? (await api.get(`/items/${net.id}`)).data;
  if (!data?.pipes) throw new Error('The network has no pipes layer set.');

  setDefaultBasemap(await findBasemap(api, undefined));
  const layers = [
    mapLayer({ id: 'pipes', title: 'Pipes', itemId: data.pipes.itemId, layerKey: data.pipes.layerKey, geometry: 'line', style: { line: { width: 2 } } }),
    ...(data.valves
      ? [mapLayer({ id: 'valves', title: 'Valves', itemId: data.valves.itemId, layerKey: data.valves.layerKey, geometry: 'point', style: { point: { radius: 5 } } })]
      : []),
  ];
  const mapTitle = `${opts.network} Map`;
  const map = await api.upsertItem('map', {
    title: mapTitle,
    description: `The pipes and valves of ${opts.network}.`,
    tags: ['example', 'utility network'],
    data: mapData({ center: opts.center, zoom: opts.zoom, layers }),
    access: opts.access,
  });
  await api.upsertItem('data_collection', {
    title: opts.collection ?? `${opts.network} (example)`,
    description: `Trace ${opts.network} from the field apps: shut-off valves, what is connected, and the valve records.`,
    tags: ['example', 'utility network'],
    data: {
      version: 1,
      mapId: map.id,
      formBindings: {},
      collectorAccess: { actions: 'add-edit', rows: 'all' },
      networkId: net.id,
    },
    access: opts.access,
  });
  console.log('done: open the collection in the field app, then More, Trace.');
}

main().catch((e) => { console.error(e.message); process.exit(1); });

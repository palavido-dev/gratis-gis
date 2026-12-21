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
// It also adds a related "Valve exercising" table under the valves layer (date, turns, condition, operable, notes,
// photos) and its form, so a crew can log an exercising visit from a valve's record.
import { readFileSync } from 'node:fs';
import { Api } from './lib/client.mjs';
import { findBasemap } from './lib/basemap.mjs';
import { mapLayer, text, int, bool, dateTime, coded } from './lib/util.mjs';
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

const CONDITIONS = ['Turns freely', 'Stiff', 'Seized', 'Leaking at stem', 'Buried or covered', 'Cannot locate'];
const EXERCISING = 'valve_exercising';

/** Adds the Valve exercising child table to the valves data layer item when it is not there yet. Returns the valves layer key. */
async function ensureExercisingTable(api, valves) {
  const full = await api.get(`/items/${valves.itemId}`);
  const layers = full.data?.layers ?? [];
  const parent = layers.find((l) => l.id === valves.layerKey || l.name === valves.layerKey);
  if (!parent) throw new Error('The valves layer was not found in its data item, so no exercising table was added.');
  if (layers.some((l) => l.id === EXERCISING)) return parent.id;
  const child = {
    id: EXERCISING, name: EXERCISING, label: 'Valve exercising', geometryType: null,
    editingEnabled: true, attachmentsEnabled: true,
    parentLayerId: parent.id, parentFkColumn: 'valve_gid',
    recordName: 'Exercising', onParentDelete: 'delete',
    relatedSortField: 'exercised_at', relatedSummaryField: 'condition',
    fields: [
      dateTime('exercised_at', 'Exercised'),
      text('crew', 'Crew'),
      int('turns', 'Turns'),
      text('condition', 'Direction / condition', { domain: coded(CONDITIONS) }),
      bool('operable', 'Operable'),
      text('notes', 'Notes'),
    ],
  };
  const next = layers.map((l) => (l.id === parent.id ? { ...l, childLayerIds: [...new Set([...(l.childLayerIds ?? []), EXERCISING])] } : l));
  next.push(child);
  await api.patch(`/items/${valves.itemId}`, { data: { ...full.data, layers: next }, expectedUpdatedAt: full.updatedAt });
  console.log('  added the Valve exercising table to the valves layer');
  return parent.id;
}

function exercisingForm(valves) {
  const bind = (column) => ({ layerKey: EXERCISING, column });
  return {
    schemaVersion: 1, id: 'valve-exercising', title: 'Valve exercising',
    linkedLayerId: valves.itemId, linkedLayerKey: EXERCISING,
    questions: [
      { id: 'exercised_at', type: 'datetime', label: 'Exercised', required: true, bindTo: bind('exercised_at'), layout: { width: 'half' } },
      { id: 'crew', type: 'text', label: 'Crew', bindTo: bind('crew'), layout: { width: 'half' } },
      { id: 'operable', type: 'boolean', label: 'Operable', required: true, bindTo: bind('operable') },
      { id: 'turns', type: 'number', label: 'Turns to fully close', bindTo: bind('turns') },
      { id: 'condition', type: 'select-one', label: 'Direction / condition', appearance: 'radio',
        choices: CONDITIONS.map((v) => ({ value: v, label: v })), bindTo: bind('condition') },
      { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4 },
      { id: 'notes', type: 'multiline', label: 'Notes', rows: 3, bindTo: bind('notes') },
    ],
  };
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
  let formBindings = {};
  if (data.valves) {
    if (!opts.dryRun) await ensureExercisingTable(api, data.valves);
    const form = await api.upsertItem('form', {
      title: 'Valve exercising form', description: 'Log an exercising visit to a valve.', tags: ['example', 'utility network'],
      access: opts.access, data: exercisingForm(data.valves),
    });
    formBindings = { [EXERCISING]: { formItemId: form.id } };
  }
  await api.upsertItem('data_collection', {
    title: opts.collection ?? `${opts.network} (example)`,
    description: `Trace ${opts.network} from the field apps: shut-off valves, what is connected, and the valve records.`,
    tags: ['example', 'utility network'],
    data: {
      version: 1,
      mapId: map.id,
      formBindings,
      collectorAccess: { actions: 'add-edit', rows: 'all' },
      networkId: net.id,
    },
    access: opts.access,
  });
  console.log('done: open the collection in the field app, then More, Trace.');
}

main().catch((e) => { console.error(e.message); process.exit(1); });

#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Builds the example field collections on a portal. Safe to rerun: items are
// found by title and updated, and records load only into a layer that is empty.
//
//   GG_API_KEY=... node tools/demo-seed/seed.mjs --base https://demo.gratisgis.org/api
//   node tools/demo-seed/seed.mjs --dry-run            (no key needed; prints the plan)
//   --only trees,signs     build just these collections
//   --travel-time          (town module) draw fire station response areas once; needs routing
//   --map-book             (town module) make a small atlas; use --basemap "Streets (hosted)"
//   --reload               add records even if the layer already has some
//   --photos <dir> --photos-module <file>   attach photos named in the records (see README)
//   --photos-only          with --photos: attach to records a earlier run created (ids are deterministic)
//   --access org|public    sharing for the new items (default org)
//
// See README.md for the full list of options and how this survives a reset.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Api } from './lib/client.mjs';
import { COLLECTIONS } from './collections/index.mjs';
import { buildPayloads, mapData, collectionData, setDefaultBasemap } from './lib/build.mjs';
import { findBasemap, fixExampleMaps } from './lib/basemap.mjs';
import { makeRng, syncTileSettings } from './lib/util.mjs';
import { polishExisting } from './polish.mjs';
import { seedCity } from './city/index.mjs';

function parseArgs(argv) {
  const out = { base: process.env.GG_API_BASE ?? 'https://demo.gratisgis.org/api', access: 'org' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--reload') out.reload = true;
    else if (a === '--photos-only') out.photosOnly = true;
    else if (a === '--no-polish') out.noPolish = true;
    else if (a === '--no-city') out.noCity = true;
    else if (a === '--travel-time') out.travelTime = true;
    else if (a === '--map-book') out.mapBook = true;
    else if (a === '--basemap') out.basemap = argv[++i];
    else if (a === '--base') out.base = argv[++i];
    else if (a === '--only') out.only = argv[++i].split(',');
    else if (a === '--photos') out.photos = argv[++i];
    else if (a === '--photos-module') out.photosModule = argv[++i];
    else if (a === '--access') out.access = argv[++i];
    else if (a === '--today') out.today = argv[++i];
    else if (a === '--key-file') out.keyFile = argv[++i];
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const key = opts.keyFile ? readFileSync(opts.keyFile, 'utf8').trim() : process.env.GG_API_KEY;
  if (!key && !opts.dryRun) throw new Error('Set GG_API_KEY or pass --key-file (the key is never printed).');
  const api = new Api({ base: opts.base, key: key ?? 'dry-run', dryRun: Boolean(opts.dryRun) });
  const today = opts.today ? new Date(`${opts.today}T12:00:00Z`) : new Date();
  const basemapId = await findBasemap(api, opts.basemap);
  setDefaultBasemap(basemapId);
  const wanted = COLLECTIONS.filter((c) => !opts.only || opts.only.includes(c.key));
  if (opts.only && opts.only.every((k) => k === 'city')) wanted.length = 0;

  for (const mod of wanted) {
    console.log(`\n== ${mod.title}`);
    const ctx = { pick: {}, layerItemId: undefined, today };

    for (const pl of mod.pickLists) {
      const r = await api.upsertItem('pick_list', {
        title: pl.title, description: pl.description, tags: ['example'], access: opts.access,
        data: { version: 3, entries: pl.entries, ...(pl.columns ? { columns: pl.columns } : {}) },
      });
      ctx.pick[pl.key] = r.id;
    }

    // The data layer's structure is only written when it is new, so a rerun
    // never rewrites a layer that people have added real records to.
    const existingLayer = await api.findItem('data_layer', mod.dataLayer.title);
    let freshLayer = false;
    if (existingLayer) {
      ctx.layerItemId = existingLayer.id;
      console.log(`  keep data_layer "${mod.dataLayer.title}"`);
      await syncTileSettings(api, existingLayer.id, buildPayloads(mod, { ...ctx, layerItemId: existingLayer.id }).layers);
    } else {
      const firstLayers = buildPayloads(mod, { ...ctx, layerItemId: 'pending' }).layers;
      const created = await api.upsertItem('data_layer', {
        title: mod.dataLayer.title, description: mod.dataLayer.description, tags: mod.dataLayer.tags,
        access: opts.access, data: { version: 3, storageType: 'postgis', layers: firstLayers },
      });
      ctx.layerItemId = created.id;
      freshLayer = true;
    }

    const { forms, map, coll } = buildPayloads(mod, ctx);
    const formIds = {};
    for (const [layerKey, f] of Object.entries(forms)) {
      const r = await api.upsertItem('form', {
        title: f.title, description: f.description, tags: ['example'], access: opts.access, data: f.schema,
      });
      formIds[layerKey] = r.id;
    }
    const m = await api.upsertItem('map', {
      title: map.title, description: map.description, tags: ['example'], access: opts.access, data: mapData(map),
    });
    const ids = { forms: formIds, mapId: m.id };
    await api.upsertItem('data_collection', {
      title: `${coll.title} (example)`, description: `${coll.description} Example data, not a real agency's records.`, tags: coll.tags, access: opts.access,
      data: collectionData(mod, ids, coll),
    }, { renameFrom: coll.title });

    // Records.
    const records = mod.records(ctx);
    const layerDefs = Object.fromEntries(mod.dataLayer.layers(ctx).map((l) => [l.id, l]));
    const globalIds = {};
    let loaded = 0;
    for (const [layerKey, rows] of Object.entries(records)) {
      const def = layerDefs[layerKey];
      // Load into a layer that is new or empty. Every row has a fixed id and the
      // server ignores ids it already holds, so --reload cannot duplicate rows.
      const empty = freshLayer || opts.reload || opts.photosOnly ? false : (await api.countFeatures(ctx.layerItemId, layerKey)) === 0;
      if (!freshLayer && !opts.reload && !opts.photosOnly && !empty) { console.log(`  skip records for ${layerKey} (already has records; --reload adds any missing)`); continue; }
      const rng = makeRng(7);
      const payload = rows.map((r) => {
        const gid = r.globalId ?? rng.uuid();
        r.globalId = gid;
        const properties = { ...r.properties };
        if (r.parent) properties[def.parentFkColumn] = r.parent;
        return { globalId: gid, ...(r.geometry ? { geometry: r.geometry } : {}), properties };
      });
      for (let i = 0; !opts.photosOnly && i < payload.length; i += 50) {
        await api.post(`/items/${ctx.layerItemId}/layers/${layerKey}/features`, { features: payload.slice(i, i + 50) });
      }
      if (!opts.photosOnly) loaded += payload.length;
      globalIds[layerKey] = rows;
      console.log(`  records ${layerKey}: ${payload.length}${opts.photosOnly ? ' (not written, photos only)' : ''}`);
    }

    if (opts.photos) {
      // Photos are handled by a module kept outside the repo (see README).
      if (!opts.photosModule) throw new Error('--photos needs --photos-module <path>');
      const { attachPhotos } = await import(pathToFileURL(resolve(opts.photosModule)).href);
      const n = await attachPhotos({ api, itemId: ctx.layerItemId, rowsByLayer: globalIds, dir: opts.photos });
      console.log(`  photos attached: ${n}`);
    }
    console.log(`  done (${loaded} records loaded)`);
  }

  if (!opts.noPolish && !opts.only) await polishExisting(api);
  if (!opts.noCity && (!opts.only || opts.only.includes('city'))) await seedCity(api, opts, today);
  await fixExampleMaps(api, basemapId);
  console.log('\nFinished.');
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });

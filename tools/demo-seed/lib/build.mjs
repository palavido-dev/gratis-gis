// SPDX-License-Identifier: AGPL-3.0-or-later
// Turns one declarative collection module into portal items and records.
//
// A module exports:
//   key, title, entry?            identification
//   pickLists[]                   {key, title, description, entries[]}
//   dataLayer                     {title, description, tags, layers(ctx)}
//   forms(ctx)                    {layerKey: {title, description, schema}}
//   map(ctx)                      {title, description, center, zoom, layers[]}
//   collection(ctx)               {title, description, tags, extra}
//   records(ctx)                  {layerKey: [{globalId?, parent?, geometry, properties, photos[]}]}
// ctx = {pick: {key: itemId}, layerItemId, today}

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** Replace {pickList: key} placeholders from util.pickRef with real item ids. */
function resolvePickRefs(layers, pick) {
  return layers.map((l) => ({
    ...l,
    fields: l.fields.map((f) => {
      if (f.domain?.type === 'coded-value-ref' && f.domain.pickList) {
        const id = pick[f.domain.pickList];
        if (!id) throw new Error(`Layer ${l.id} field ${f.name}: unknown pick list "${f.domain.pickList}"`);
        return { ...f, domain: { type: 'coded-value-ref', pickListItemId: id } };
      }
      return f;
    }),
  }));
}

export function buildPayloads(mod, ctx) {
  const layers = resolvePickRefs(mod.dataLayer.layers(ctx), ctx.pick);
  const forms = mod.forms(ctx);
  const map = mod.map(ctx);
  const coll = mod.collection(ctx);
  return { layers, forms, map, coll };
}

export function mapData(m) {
  return {
    version: 1, basemap: '', center: m.center, zoom: m.zoom, bearing: 0, pitch: 0,
    layers: m.layers, search: { enabled: true, geocoding: true },
  };
}

export function collectionData(mod, ids, coll) {
  const { noMap, ...extra } = coll.extra ?? {};
  const formBindings = {};
  for (const [layerKey, formItemId] of Object.entries(ids.forms)) formBindings[layerKey] = { formItemId };
  return {
    version: 1,
    ...(noMap ? {} : { mapId: ids.mapId }),
    formBindings,
    ...extra,
  };
}

/** Loads photo files for a name: <name>.jpg or <name>-1.jpg, <name>-2.jpg ... */
export function photoVariants(dir, name) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f === `${name}.jpg` || new RegExp(`^${name}-\\d+\\.jpg$`).test(f))
    .sort()
    .map((f) => join(dir, f));
}

export async function attachPhoto(api, itemId, layerKey, featureId, file, label) {
  // Skip a feature that already has an attachment so reruns do not double up.
  const existing = await api.get(`/items/${itemId}/layers/${layerKey}/features/${featureId}/attachments`);
  if (Array.isArray(existing) ? existing.length > 0 : (existing.attachments ?? existing.items ?? []).length > 0) return false;
  const bytes = readFileSync(file);
  const grant = await api.post('/storage/presign-upload', {
    kind: 'feature-attachment', contentType: 'image/jpeg', sizeBytes: bytes.length,
  });
  if (grant.dryRun) return false;
  const put = await fetch(grant.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: bytes });
  if (!put.ok) throw new Error(`photo upload failed: ${put.status}`);
  await api.post(`/items/${itemId}/layers/${layerKey}/features/${featureId}/attachments`, {
    fileName: `${label}.jpg`, mime: 'image/jpeg', sizeBytes: bytes.length,
    storageKey: grant.key, storageUrl: grant.publicUrl,
  });
  return true;
}

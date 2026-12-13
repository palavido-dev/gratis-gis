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

// The basemap item new maps draw on. Empty means the portal default, which is
// blank on some installs, so the seed looks one up (see lib/basemap.mjs).
let defaultBasemap = '';
export function setDefaultBasemap(id) { defaultBasemap = id ?? ''; }
export const getDefaultBasemap = () => defaultBasemap;

export function mapData(m) {
  return {
    version: 1, basemap: defaultBasemap, center: m.center, zoom: m.zoom, bearing: 0, pitch: 0,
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
    // Demo users collect through the examples: add and edit everyone's records.
    collectorAccess: { actions: 'add-edit', rows: 'all' },
    ...extra,
  };
}

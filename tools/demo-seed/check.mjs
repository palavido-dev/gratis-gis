#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Offline checks of the example collections, no portal needed. It runs the real
// form engine over every sample record, so a calculated answer that disagrees
// with the form, a missing required answer or a value outside its pick list
// shows up here and not on the demo.
//
//   node tools/demo-seed/check.mjs
//   FORM_SCHEMA=/path/to/built/index.js node tools/demo-seed/check.mjs
//
// The form engine is the workspace package @gratis-gis/form-schema (build it
// first with `pnpm --filter @gratis-gis/form-schema build`).
import { createRequire } from 'node:module';
import { COLLECTIONS } from './collections/index.mjs';
import { buildPayloads } from './lib/build.mjs';

const require = createRequire(import.meta.url);
function loadFormEngine() {
  if (process.env.FORM_SCHEMA) return require(process.env.FORM_SCHEMA);
  for (const p of ['@gratis-gis/form-schema', '../../packages/form-schema']) {
    try { return require(p); } catch { /* try the next */ }
  }
  throw new Error('Build the form engine first: pnpm --filter @gratis-gis/form-schema build (or set FORM_SCHEMA to its index.js or folder).');
}
const fs = loadFormEngine();

const problems = [];
const bad = (where, msg) => problems.push(`${where}: ${msg}`);
const MEDIA = new Set(['photo', 'audio', 'video', 'file', 'signature', 'sketch']);
const FAMILY = { point: 'Point', line: 'LineString', polygon: 'Polygon' };
const today = new Date('2026-12-12T12:00:00Z');

for (const mod of COLLECTIONS) {
  const pick = {};
  for (const pl of mod.pickLists) pick[pl.key] = `pick-${pl.key}`;
  const ctx = { pick, layerItemId: 'item-1', today };
  const { layers, forms, map } = buildPayloads(mod, ctx);
  const byId = Object.fromEntries(layers.map((l) => [l.id, l]));
  const records = mod.records(ctx);
  const pickCodes = Object.fromEntries(mod.pickLists.map((p) => [`pick-${p.key}`, new Set(p.entries.map((e) => e.code))]));

  // Layers.
  for (const l of layers) {
    const names = new Set(l.fields.map((f) => f.name));
    if (names.size !== l.fields.length) bad(`${mod.key}/${l.id}`, 'duplicate field names');
    if (l.parentLayerId && !byId[l.parentLayerId]) bad(`${mod.key}/${l.id}`, 'unknown parent layer');
    if (l.parentLayerId && !(byId[l.parentLayerId].childLayerIds ?? []).includes(l.id)) bad(`${mod.key}/${l.id}`, 'parent does not list this child');
    for (const k of ['relatedSortField', 'relatedSummaryField']) if (l[k] && !names.has(l[k])) bad(`${mod.key}/${l.id}`, `${k} is not a field`);
    if (l.recordName && l.recordName.length > 60) bad(`${mod.key}/${l.id}`, 'recordName too long');
  }

  // Records against layers.
  const seenGid = new Set();
  for (const [layerKey, rows] of Object.entries(records)) {
    const l = byId[layerKey];
    if (!l) { bad(mod.key, `records for unknown layer ${layerKey}`); continue; }
    rows.forEach((r, i) => {
      const where = `${mod.key}/${layerKey}#${i}`;
      if (r.globalId) { if (seenGid.has(r.globalId)) bad(where, 'duplicate global id'); seenGid.add(r.globalId); }
      if (l.geometryType) {
        if (r.geometry?.type !== FAMILY[l.geometryType]) bad(where, `geometry ${r.geometry?.type} on a ${l.geometryType} layer`);
        else {
          const coords = r.geometry.type === 'Point' ? [r.geometry.coordinates] : r.geometry.type === 'LineString' ? r.geometry.coordinates : r.geometry.coordinates[0];
          for (const [x, y] of coords) if (!(x > -79.2 && x < -78.5 && y > 38.2 && y < 38.7)) bad(where, `coordinate out of the demo area ${x},${y}`);
        }
      } else if (r.geometry) bad(where, 'geometry on a table row');
      if (l.parentLayerId && !r.parent) bad(where, 'child row without a parent');
      const names = new Set(l.fields.map((f) => f.name));
      for (const [k, v] of Object.entries(r.properties)) {
        if (!names.has(k)) { bad(where, `property ${k} is not a field`); continue; }
        if (v === null || v === undefined) continue;
        const f = l.fields.find((x) => x.name === k);
        const d = f.domain;
        const vals = Array.isArray(v) ? v : [v];
        if (d?.type === 'coded-value') for (const x of vals) if (!d.values.some((c) => c.code === x)) bad(where, `${k}=${x} is not in its pick list`);
        if (d?.type === 'coded-value-ref') for (const x of vals) if (!pickCodes[d.pickListItemId]?.has(x)) bad(where, `${k}=${x} is not in the shared pick list`);
        if (d?.type === 'range' && (v < d.min || v > d.max)) bad(where, `${k}=${v} is outside ${d.min} to ${d.max}`);
        if (f.type === 'number' && typeof v !== 'number') bad(where, `${k} should be a number`);
        if (f.type === 'boolean' && typeof v !== 'boolean') bad(where, `${k} should be true or false`);
        if (f.type === 'multi_select' && !Array.isArray(v)) bad(where, `${k} should be a list`);
      }
    });
  }

  // Forms against layers and records.
  for (const [layerKey, f] of Object.entries(forms)) {
    const l = byId[layerKey];
    const form = f.schema;
    if (!l) { bad(`${mod.key}/form ${layerKey}`, 'no such layer'); continue; }
    const ids = new Set();
    const names = new Set(l.fields.map((x) => x.name));
    for (const q of fs.walkQuestions(form)) {
      if (ids.has(q.id)) bad(`${mod.key}/${layerKey}`, `duplicate question id ${q.id}`);
      ids.add(q.id);
      if (q.bindTo?.column && !names.has(q.bindTo.column)) bad(`${mod.key}/${layerKey}`, `${q.id} binds to missing column ${q.bindTo.column}`);
      if (q.bindTo?.layerKey && q.bindTo.layerKey !== layerKey) bad(`${mod.key}/${layerKey}`, `${q.id} binds to another layer`);
      if (q.type === 'select-one' || q.type === 'select-many') {
        if (q.pickListId && !pickCodes[q.pickListId]) bad(`${mod.key}/${layerKey}`, `${q.id} uses an unknown pick list`);
        if (!q.pickListId && (q.choices ?? []).length === 0) bad(`${mod.key}/${layerKey}`, `${q.id} has no choices`);
      }
    }
    // Every field with a calculated question in the form must be in the layer.
    for (const [i, r] of (records[layerKey] ?? []).entries()) {
      const where = `${mod.key}/${layerKey}#${i}`;
      const response = { ...r.properties };
      for (const q of fs.walkQuestions(form)) {
        if (MEDIA.has(q.type)) response[q.id] = ['stub'];
        if (q.type === 'geopoint') response[q.id] = { lat: 38.45, lng: -78.87 };
      }
      const calc = fs.applyCalculations(form, structuredClone(response), { skipClock: true });
      for (const q of fs.walkQuestions(form)) {
        if (q.type === 'calculated' && q.bindTo?.column && !(q.calculate?.op === undefined) && calc[q.id] !== r.properties[q.bindTo.column]
          && !(calc[q.id] == null && r.properties[q.bindTo.column] == null)) {
          bad(where, `${q.id}: the form computes ${JSON.stringify(calc[q.id])} but the record has ${JSON.stringify(r.properties[q.bindTo.column])}`);
        }
      }
      const result = fs.validate(form, calc);
      for (const e of result.errors) {
        const q = fs.findQuestion(form, e.questionId);
        if (q && (MEDIA.has(q.type) || q.type === 'hidden')) continue;
        bad(where, `form rejects it: ${e.questionId}: ${e.message}`);
      }
    }
  }

  // Stacking: index 0 is the top. Our own demo maps list points over lines over polygons so a point is never hidden
  // under what it sits on. This is a rule for the demo content only; the apps draw whatever order a map's author saved.
  const rank = { point: 0, line: 1, polygon: 2 };
  const kinds = map.layers.map((ml) => rank[(byId[ml.source.layerKey]?.geometryType || '').toLowerCase()]).filter((r) => r !== undefined);
  if (kinds.some((r, i) => i > 0 && r < kinds[i - 1])) bad(`${mod.key}/map`, 'layers are not ordered points, lines, polygons (top first)');

  // Map symbology and labels against the layers and the data.
  for (const ml of map.layers) {
    const l = byId[ml.source.layerKey];
    if (!l) { bad(`${mod.key}/map`, `${ml.id} draws a missing layer`); continue; }
    const names = new Set(l.fields.map((x) => x.name));
    // Every drawn layer is labeled, and its labels appear within two zoom levels of where the map opens.
    if (!ml.labels.enabled || !ml.labels.template) bad(`${mod.key}/map ${ml.id}`, 'has no feature labels');
    else if (ml.scale.labelsMinZoom > map.zoom + 2) bad(`${mod.key}/map ${ml.id}`, `labels start at zoom ${ml.scale.labelsMinZoom}, more than two levels past the opening zoom ${map.zoom}`);
    for (const t of [ml.labels.template, ml.popup.titleTemplate]) for (const m of t.matchAll(/{{\s*(\w+)/g)) if (!names.has(m[1])) bad(`${mod.key}/map ${ml.id}`, `template uses missing field ${m[1]}`);
    for (const fld of [...ml.popup.fields, ...ml.search.fields]) if (!names.has(fld)) bad(`${mod.key}/map ${ml.id}`, `uses missing field ${fld}`);
    if (ml.renderer.kind === 'unique-values') {
      if (!names.has(ml.renderer.field)) bad(`${mod.key}/map ${ml.id}`, `classified on missing field ${ml.renderer.field}`);
      const cats = new Set(ml.renderer.categories.map((c) => c.value));
      const used = new Set((records[ml.source.layerKey] ?? []).map((r) => r.properties[ml.renderer.field]).filter((v) => v != null));
      for (const v of used) if (!cats.has(v)) bad(`${mod.key}/map ${ml.id}`, `value "${v}" has no color`);
      for (const c of cats) if (!used.has(c)) bad(`${mod.key}/map ${ml.id}`, `no sample record shows "${c}" (empty legend entry)`);
    }
  }
  console.log(`${mod.key}: ${Object.entries(records).map(([k, v]) => `${k} ${v.length}`).join(', ')}`);
}

if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n- ${problems.slice(0, 80).join('\n- ')}`);
  process.exit(1);
}
console.log('\nAll checks passed.');

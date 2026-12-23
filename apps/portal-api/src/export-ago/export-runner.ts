// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';

import type { FeatureRecord } from '@gratis-gis/shared-types';

import { keyIsOursToRead, layerDefs, type ExportAttachment, type ExportItem, type ExportSource } from '../org-export/export-builder.js';
import {
  GRATIS_ID_FIELD,
  layerDefinition,
  newConvertStats,
  planLayer,
  statNotes,
  esriServiceName,
  toEsriFeature,
  type ConvertStats,
  type LayerPlan,
} from './esri-convert.js';
import { fieldsOf, planExtras, runExtras, type GroupEntry, type PlannedFields, type SharingPlan, type WebMapEntry } from './export-extras.js';
import { sha, statusFor } from './export-status.js';
import { AgoTokenError, AgoWriteError, type AgoWriteClient, type FilePart } from './ago-write-client.js';

/**
 * Planning and running an export to ArcGIS (#870). The same walk serves
 * both: a plan reads everything and sends nothing, a run sends it. The
 * code never touches the database or Nest, so it runs in specs against
 * an in-memory ArcGIS and an in-memory id map.
 */

export const EXPORT_CATEGORIES = ['feature_layers', 'files', 'web_maps', 'groups', 'sharing'] as const;
export type ExportCategory = (typeof EXPORT_CATEGORIES)[number];

export interface ExportSelection {
  categories: ExportCategory[];
  /** Items the admin took out of the list. */
  excludeItemIds: string[];
  /** What to do with something already sent that has since changed here. */
  onChanged: 'skip' | 'replace';
}

export type MapKind = 'feature_layer' | 'file' | 'web_map' | 'group';

export interface MapRow {
  kind: MapKind;
  sourceId: string;
  targetId: string;
  targetUrl: string | null;
  state: 'creating' | 'done';
  fingerprint: string;
  meta: Record<string, unknown>;
}

export interface MapStore {
  get(kind: MapKind, sourceId: string): Promise<MapRow | null>;
  put(row: MapRow): Promise<void>;
}

export type EntryStatus =
  | 'create' // never sent
  | 'resume' // an earlier run stopped partway; it will be rebuilt
  | 'unchanged' // already sent, same as now
  | 'changed_skip' // already sent, changed here, left alone
  | 'changed_replace' // already sent, changed here, will be replaced
  | 'blocked'; // cannot be sent

export interface LayerEntry {
  itemId: string;
  title: string;
  layers: Array<{
    layerId: string;
    name: string;
    geometry: string;
    fields: number;
    features: number;
    attachments: number;
  }>;
  status: EntryStatus;
  notes: string[];
}

export interface FileEntry {
  itemId: string;
  title: string;
  fileName: string;
  bytes: number | null;
  status: EntryStatus;
  notes: string[];
}

export interface PlanReport {
  generatedAt: string;
  selection: ExportSelection;
  layers: LayerEntry[];
  files: FileEntry[];
  webMaps: WebMapEntry[];
  groups: GroupEntry[];
  sharing: SharingPlan | null;
  /** Things this version does not send, by item type, with the reason. */
  notSent: Array<{ type: string; count: number; reason: string }>;
  warnings: string[];
  /** Reasons a run cannot start (missing ArcGIS privileges). */
  blockers: string[];
  totals: { layerItems: number; features: number; attachments: number; files: number; bytes: number };
}

export interface RunResult {
  startedAt: string;
  finishedAt: string;
  sent: Array<{ kind: MapKind; sourceId: string; title: string; targetId: string; targetUrl: string | null; features?: number; attachments?: number }>;
  skipped: Array<{ kind: MapKind; sourceId: string; title: string; reason: string }>;
  failed: Array<{ kind: MapKind; sourceId: string; title: string; error: string }>;
  notes: string[];
  throttleWaits: number;
}

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const FEATURE_BATCH = 500;

const FILE_TYPES: Record<string, { type: string; mime: string }> = {
  pdf: { type: 'PDF', mime: 'application/pdf' },
  png: { type: 'Image', mime: 'image/png' },
  jpg: { type: 'Image', mime: 'image/jpeg' },
  jpeg: { type: 'Image', mime: 'image/jpeg' },
  gif: { type: 'Image', mime: 'image/gif' },
  tif: { type: 'Image', mime: 'image/tiff' },
  tiff: { type: 'Image', mime: 'image/tiff' },
  csv: { type: 'CSV', mime: 'text/csv' },
  txt: { type: 'Text', mime: 'text/plain' },
  doc: { type: 'Microsoft Word', mime: 'application/msword' },
  docx: { type: 'Microsoft Word', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xls: { type: 'Microsoft Excel', mime: 'application/vnd.ms-excel' },
  xlsx: { type: 'Microsoft Excel', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  ppt: { type: 'Microsoft Powerpoint', mime: 'application/vnd.ms-powerpoint' },
  pptx: { type: 'Microsoft Powerpoint', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  kml: { type: 'KML', mime: 'application/vnd.google-earth.kml+xml' },
  geojson: { type: 'GeoJson', mime: 'application/geo+json' },
  json: { type: 'GeoJson', mime: 'application/json' },
};

export function fileTypeOf(fileName: string): { type: string; mime: string } | null {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return FILE_TYPES[ext] ?? null;
}

function suffixOf(id: string): string {
  return id.replace(/-/g, '').slice(0, 8);
}

async function readAll(stream: Readable, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of stream) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array);
    n += b.length;
    if (n > max) {
      stream.destroy();
      return null;
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

interface LayerPass {
  layerId: string;
  name: string;
  plan: LayerPlan;
  schemaHash: string;
  dataHash: string;
  features: number;
  stats: ConvertStats;
}

/** Read one layer once: convert every feature, count, hash, collect the problems. */
async function passLayer(
  source: ExportSource,
  item: ExportItem,
  def: ReturnType<typeof layerDefs>[number],
  send?: (features: FeatureRecord[], plan: LayerPlan, stats: ConvertStats) => Promise<void>,
): Promise<LayerPass> {
  const plan = planLayer({ geometryType: def.geometryType, fields: def.fields });
  const schemaHash = sha([def.id, def.name, JSON.stringify(plan.fields.map((f) => f.field)), plan.geometry ?? 'table']);
  const stats = newConvertStats();
  const data = createHash('sha256');
  let features = 0;
  for await (const batch of source.layerFeatures(item, def.id)) {
    for (const f of batch) {
      data.update(f.id).update(JSON.stringify(f.properties ?? null)).update(JSON.stringify(f.geometry ?? null)).update('\n');
      // Convert so the stats cover every feature, sent or not.
      toEsriFeature(f, plan, stats);
    }
    features += batch.length;
    if (send) await send(batch, plan, stats);
  }
  return { layerId: def.id, name: def.name, plan, schemaHash, dataHash: data.digest('hex'), features, stats };
}

function selected(selection: ExportSelection, item: ExportItem, cat: ExportCategory): boolean {
  return selection.categories.includes(cat) && !selection.excludeItemIds.includes(item.id);
}

// ---------------------------------------------------------------- plan

export async function planExport(args: {
  orgId: string;
  source: ExportSource;
  selection: ExportSelection;
  store: MapStore;
  client: AgoWriteClient;
  progress?: (done: number, total: number, note: string) => void | Promise<void>;
}): Promise<PlanReport> {
  const { source, selection, store, client } = args;
  const layerItems = source.items.filter((i) => i.type === 'data_layer' && selected(selection, i, 'feature_layers'));
  const fileItems = source.items.filter((i) => i.type === 'file' && selected(selection, i, 'files'));
  const mapItems = selection.categories.includes('web_maps') ? source.items.filter((i) => i.type === 'map' && !selection.excludeItemIds.includes(i.id)) : [];
  const total = layerItems.length + fileItems.length + mapItems.length;
  let done = 0;

  const attachmentsByLayer = await attachmentIndex(source);
  const plannedFields: PlannedFields = new Map();
  const report: PlanReport = {
    generatedAt: new Date().toISOString(),
    selection,
    layers: [],
    files: [],
    webMaps: [],
    groups: [],
    sharing: null,
    notSent: [],
    warnings: [],
    blockers: [],
    totals: { layerItems: 0, features: 0, attachments: 0, files: 0, bytes: 0 },
  };

  for (const item of layerItems) {
    await args.progress?.(done, total, item.title);
    const defs = layerDefs(item.data);
    const entry: LayerEntry = { itemId: item.id, title: item.title, layers: [], status: 'create', notes: [] };
    if (defs.length === 0) {
      entry.status = 'blocked';
      entry.notes.push('This layer has no stored layer definition, so there is nothing to send.');
      report.layers.push(entry);
      done++;
      continue;
    }
    const parts: string[] = [];
    for (const def of defs) {
      const pass = await passLayer(source, item, def);
      const att = attachmentsByLayer.get(`${item.id}:${def.id}`)?.length ?? 0;
      entry.layers.push({
        layerId: def.id,
        name: def.name,
        geometry: pass.plan.geometry ?? 'table',
        fields: pass.plan.fields.length,
        features: pass.features,
        attachments: att,
      });
      entry.notes.push(...pass.plan.notes.map((n) => `${def.name}: ${n}`));
      entry.notes.push(
        ...statNotes(pass.stats, (t) => pass.plan.fields.find((f) => f.target === t)?.source ?? t).map((n) => `${def.name}: ${n}`),
      );
      const big = (attachmentsByLayer.get(`${item.id}:${def.id}`) ?? []).filter((a) => (a.sizeBytes ?? 0) > MAX_ATTACHMENT_BYTES).length;
      if (big > 0) entry.notes.push(`${def.name}: ${big} attachment(s) are larger than ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB and will not be sent.`);
      parts.push(pass.schemaHash, pass.dataHash, String(att));
      plannedFields.set(`${item.id}:${def.id}`, fieldsOf(pass.plan));
      report.totals.features += pass.features;
      report.totals.attachments += att;
    }
    const existing = await store.get('feature_layer', item.id);
    const there = existing ? await client.itemExists(existing.targetId) : false;
    entry.status = statusFor(existing, sha(parts), selection.onChanged, there);
    if (entry.status === 'changed_skip') {
      entry.notes.push('Sent before and changed since. It is left as it is in ArcGIS; choose "replace" to send the changes.');
    }
    if (entry.status === 'resume') entry.notes.push('An earlier run stopped partway. The copy in ArcGIS is rebuilt from scratch.');
    report.totals.layerItems += 1;
    report.layers.push(entry);
    done++;
  }

  if (report.layers.length > 0) report.warnings.push('ArcGIS removes unsafe markup (such as script tags) from text values when they are added. Values that contain it will arrive changed.');
  const warn = (m: string) => report.warnings.push(m);
  for (const item of fileItems) {
    await args.progress?.(done, total, item.title);
    const keys = itemFileKeysOf(item, args.orgId, warn);
    if (keys && keys.size === null) {
      // The size is not kept on the item; ask storage.
      try {
        const obj = await source.openObject(keys.key);
        keys.size = obj.size;
        obj.body.destroy();
      } catch {
        /* reported below as not found */
      }
    }
    const entry: FileEntry = { itemId: item.id, title: item.title, fileName: keys?.fileName ?? item.title, bytes: keys?.size ?? null, status: 'create', notes: [] };
    if (!keys) {
      entry.status = 'blocked';
      entry.notes.push('The stored file could not be found for this item.');
    } else if (!fileTypeOf(keys.fileName)) {
      entry.status = 'blocked';
      entry.notes.push('ArcGIS has no matching item type for this kind of file.');
    } else if ((keys.size ?? 0) > MAX_FILE_BYTES) {
      entry.status = 'blocked';
      entry.notes.push(`Larger than ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB, which this version does not upload. Send it from ArcGIS Pro or the web page by hand.`);
    } else {
      const fp = fileFingerprint(item, keys);
      const existing = await store.get('file', item.id);
      const there = existing ? await client.itemExists(existing.targetId) : false;
      entry.status = statusFor(existing, fp, selection.onChanged, there);
      report.totals.files += 1;
      report.totals.bytes += keys.size ?? 0;
    }
    report.files.push(entry);
    done++;
  }

  const extras = await planExtras({
    source,
    selection,
    store,
    client,
    planned: plannedFields,
    layerItemIds: new Set(layerItems.map((i) => i.id)),
  });
  report.webMaps = extras.webMaps;
  report.groups = extras.groups;
  report.sharing = extras.sharing;
  report.warnings.push(...extras.warnings);

  // What this version leaves behind, so nothing is dropped quietly.
  const counts = new Map<string, number>();
  for (const i of source.items) {
    if (i.type === 'data_layer' || i.type === 'file') continue;
    if (i.type === 'map' && selection.categories.includes('web_maps')) continue;
    counts.set(i.type, (counts.get(i.type) ?? 0) + 1);
  }
  const reasonFor = (t: string): string =>
    t === 'map'
      ? 'Maps were not selected to be sent.'
      : t === 'tile_layer' || t === 'point_cloud'
        ? 'ArcGIS has no equivalent that takes the stored file as is.'
        : 'Not sent by this version.';
  for (const [type, count] of [...counts.entries()].sort()) report.notSent.push({ type, count, reason: reasonFor(type) });
  if (source.groups.length > 0 && !selection.categories.includes('groups')) report.notSent.push({ type: 'group', count: source.groups.length, reason: 'Groups were not selected to be sent.' });
  if (source.users.length > 0) report.notSent.push({ type: 'user', count: source.users.length, reason: 'People are not sent; items go to the signed-in ArcGIS user.' });
  await args.progress?.(total, total, 'Done');
  return report;
}

// ---------------------------------------------------------------- run

export async function runExport(args: {
  /** Item ids the dry run showed; anything newer is left for the next dry run. */
  planned?: Set<string> | null;
  orgId: string;
  source: ExportSource;
  selection: ExportSelection;
  store: MapStore;
  client: AgoWriteClient;
  username: string;
  progress: (done: number, total: number, note: string) => void | Promise<void>;
  cancelled: () => Promise<boolean>;
}): Promise<RunResult> {
  const { source, selection, store, client, username } = args;
  const result: RunResult = {
    startedAt: new Date().toISOString(),
    finishedAt: '',
    sent: [],
    skipped: [],
    failed: [],
    notes: [],
    throttleWaits: 0,
  };
  const inPlan = (i: { id: string; title: string }) => {
    if (!args.planned || args.planned.has(i.id)) return true;
    result.notes.push(`"${i.title}" was added after the dry run and was not sent. Run the dry run again to include it.`);
    return false;
  };
  const layerItems = source.items.filter((i) => i.type === 'data_layer' && selected(selection, i, 'feature_layers') && inPlan(i));
  const fileItems = source.items.filter((i) => i.type === 'file' && selected(selection, i, 'files') && inPlan(i));
  const groupCount = selection.categories.includes('groups') ? source.groups.filter((g) => !selection.excludeItemIds.includes(g.id) && (!args.planned || args.planned.has(g.id))).length : 0;
  const mapCount = selection.categories.includes('web_maps') ? source.items.filter((i) => i.type === 'map' && selected(selection, i, 'web_maps') && (!args.planned || args.planned.has(i.id))).length : 0;
  const total = layerItems.length + fileItems.length + groupCount + mapCount;
  let done = 0;
  const attachmentsByLayer = await attachmentIndex(source);

  const guard = async (kind: MapKind, item: ExportItem, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      // An expired sign-in ends the run; everything else fails one item.
      if (e instanceof AgoTokenError) throw e;
      const msg = e instanceof AgoWriteError || e instanceof Error ? e.message : String(e);
      result.failed.push({ kind, sourceId: item.id, title: item.title, error: msg });
    }
  };

  for (const item of layerItems) {
    if (await args.cancelled()) {
      result.notes.push('Stopped because it was cancelled.');
      break;
    }
    await args.progress(done, total, item.title);
    await guard('feature_layer', item, () => sendLayerItem({ ...args, item, attachmentsByLayer, result }));
    done++;
  }
  for (const item of fileItems) {
    if (await args.cancelled()) {
      result.notes.push('Stopped because it was cancelled.');
      break;
    }
    await args.progress(done, total, item.title);
    await guard('file', item, () => sendFileItem({ orgId: args.orgId, source, selection, store, client, username, item, result }));
    done++;
  }
  if (!(await args.cancelled())) {
    await runExtras({
      source,
      selection,
      store,
      client,
      username,
      result,
      inPlan,
      cancelled: args.cancelled,
      tick: async (note) => {
        await args.progress(done, total, note);
        done++;
      },
    });
  } else {
    result.notes.push('Stopped because it was cancelled.');
  }
  await args.progress(done, total, 'Done');
  result.throttleWaits = client.throttleWaits;
  result.finishedAt = new Date().toISOString();
  return result;
}

async function sendLayerItem(a: {
  source: ExportSource;
  selection: ExportSelection;
  store: MapStore;
  client: AgoWriteClient;
  username: string;
  item: ExportItem;
  attachmentsByLayer: Map<string, ExportAttachment[]>;
  result: RunResult;
}): Promise<void> {
  const { source, selection, store, client, username, item, result } = a;
  const defs = layerDefs(item.data);
  if (defs.length === 0) {
    result.skipped.push({ kind: 'feature_layer', sourceId: item.id, title: item.title, reason: 'No stored layer definition.' });
    return;
  }
  // Read pass for the fingerprint, before anything is sent.
  const passes: LayerPass[] = [];
  for (const def of defs) passes.push(await passLayer(source, item, def));
  const fingerprint = sha(passes.flatMap((p) => [p.schemaHash, p.dataHash, String(a.attachmentsByLayer.get(`${item.id}:${p.layerId}`)?.length ?? 0)]));

  let existing = await store.get('feature_layer', item.id);
  const there = existing ? await client.itemExists(existing.targetId) : false;
  const status = statusFor(existing, fingerprint, selection.onChanged, there);
  if (status === 'unchanged') {
    result.skipped.push({ kind: 'feature_layer', sourceId: item.id, title: item.title, reason: 'Already sent and unchanged.' });
    return;
  }
  if (status === 'changed_skip') {
    result.skipped.push({ kind: 'feature_layer', sourceId: item.id, title: item.title, reason: 'Already sent and changed since; left as it is.' });
    return;
  }
  // An interrupted replace refills the same item, so what was built on it survives.
  const replacing = status === 'changed_replace' || (status === 'resume' && existing?.meta.replacing === true);
  if (status === 'resume' && !replacing && existing) {
    // We made it and never finished it: start clean.
    await client.deleteItem(username, existing.targetId);
    existing = null;
  }

  let targetId: string;
  let serviceUrl: string;
  let layerIndex: Map<string, number>;
  if (replacing && existing) {
    const meta = existing.meta as { layers?: Array<{ layerId: string; index: number; schemaHash: string }> };
    const prior = meta.layers ?? [];
    const schemaSame =
      prior.length === passes.length && passes.every((p) => prior.find((l) => l.layerId === p.layerId)?.schemaHash === p.schemaHash);
    if (!schemaSame) {
      result.skipped.push({
        kind: 'feature_layer',
        sourceId: item.id,
        title: item.title,
        reason: 'The fields changed since it was sent. Delete the copy in ArcGIS and run again to send the new fields.',
      });
      return;
    }
    targetId = existing.targetId;
    serviceUrl = existing.targetUrl ?? '';
    if (!serviceUrl || !client.allows(serviceUrl)) throw new AgoWriteError(0, undefined, 'The stored service address is not one the portal lists.');
    layerIndex = new Map(prior.map((l) => [l.layerId, l.index]));
    await store.put({ ...existing, state: 'creating', meta: { ...existing.meta, replacing: true } });
    for (const idx of layerIndex.values()) await client.deleteAllFeatures(`${serviceUrl}/${idx}`);
  } else {
    const created = await client.createService({
      username,
      // A fresh name each time, so a service left behind by an earlier
      // attempt that never got its map row cannot block this one.
      name: esriServiceName(item.title, `${suffixOf(item.id)}${randomBytes(3).toString('hex')}`),
      description: item.description ?? '',
    });
    targetId = created.itemId;
    serviceUrl = created.serviceUrl;
    if (!client.allows(serviceUrl)) {
      await client.deleteItem(username, targetId).catch(() => undefined);
      throw new AgoWriteError(0, undefined, 'ArcGIS created the service on a server the portal does not list; it was removed and nothing was sent there.');
    }
    // Written before any data goes, so an interrupted run is recognised.
    await store.put({ kind: 'feature_layer', sourceId: item.id, targetId, targetUrl: serviceUrl, state: 'creating', fingerprint: '', meta: {} });
    const attachmentLayers = new Set(
      [...a.attachmentsByLayer.keys()].filter((k) => k.startsWith(`${item.id}:`)).map((k) => k.slice(item.id.length + 1)),
    );
    const defsOut = passes.map((p) =>
      layerDefinition({
        name: p.name,
        description: '',
        plan: p.plan,
        hasAttachments: attachmentLayers.has(p.layerId),
      }),
    );
    // ArcGIS numbers layers and tables from 0, in the order given: layers first, then tables.
    const ordered = [...passes.filter((p) => p.plan.geometry), ...passes.filter((p) => !p.plan.geometry)];
    const added = await client.addLayers(serviceUrl, defsOut);
    layerIndex = new Map();
    ordered.forEach((p, i) => layerIndex.set(p.layerId, added[i]?.id ?? i));
    // ArcGIS drops a pick list given while the layer is added, so each one is set now.
    for (const p of ordered) {
      const withDomain = p.plan.fields.filter((f) => f.field.domain).map((f) => ({ name: f.field.name, domain: f.field.domain }));
      if (withDomain.length === 0) continue;
      try {
        await client.setFieldDomains(serviceUrl, layerIndex.get(p.layerId) ?? 0, withDomain);
      } catch (e) {
        if (e instanceof AgoTokenError) throw e;
        result.notes.push(`${item.title}: the pick lists and ranges of "${p.name}" could not be set (${e instanceof Error ? e.message : 'unknown error'}). The fields are sent without them.`);
      }
    }
    await client.updateItemDescription({
      username,
      itemId: targetId,
      params: { title: item.title, description: item.description ?? '', tags: (item.tags ?? []).join(',') },
    });
  }

  let featureTotal = 0;
  let attachmentTotal = 0;
  for (const def of defs) {
    const idx = layerIndex.get(def.id);
    if (idx === undefined) throw new AgoWriteError(0, undefined, `ArcGIS did not report the layer "${def.name}".`);
    const layerUrl = `${serviceUrl}/${idx}`;
    const atts = a.attachmentsByLayer.get(`${item.id}:${def.id}`) ?? [];
    const attByFeature = new Map<string, ExportAttachment[]>();
    for (const at of atts) attByFeature.set(at.featureId, [...(attByFeature.get(at.featureId) ?? []), at]);
    const plan = passes.find((p) => p.layerId === def.id)!.plan;
    const stats = newConvertStats();
    for await (const batch of source.layerFeatures(item, def.id)) {
      for (let i = 0; i < batch.length; i += FEATURE_BATCH) {
        const chunk = batch.slice(i, i + FEATURE_BATCH);
        const ids = await client.addFeatures(layerUrl, chunk.map((f) => toEsriFeature(f, plan, stats)));
        featureTotal += chunk.length;
        for (let k = 0; k < chunk.length; k++) {
          const oid = ids[k];
          const mine = attByFeature.get(chunk[k]!.id);
          if (!mine || oid === null || oid === undefined) continue;
          for (const at of mine) {
            attachmentTotal += (await sendAttachment(source, client, layerUrl, oid, at, result)) ? 1 : 0;
          }
        }
      }
    }
    for (const n of statNotes(stats, (t) => plan.fields.find((f) => f.target === t)?.source ?? t)) {
      result.notes.push(`${item.title} / ${def.name}: ${n}`);
    }
  }

  await store.put({
    kind: 'feature_layer',
    sourceId: item.id,
    targetId,
    targetUrl: serviceUrl,
    state: 'done',
    fingerprint,
    meta: {
      // What an earlier run shared it with survives a refill, so sharing can be narrowed later.
      ...(existing?.meta.shared ? { shared: existing.meta.shared } : {}),
      layers: passes.map((p) => ({ layerId: p.layerId, index: layerIndex.get(p.layerId)!, schemaHash: p.schemaHash, features: p.features, fields: fieldsOf(p.plan) })),
    },
  });
  result.sent.push({ kind: 'feature_layer', sourceId: item.id, title: item.title, targetId, targetUrl: serviceUrl, features: featureTotal, attachments: attachmentTotal });
}

async function sendAttachment(
  source: ExportSource,
  client: AgoWriteClient,
  layerUrl: string,
  objectId: number,
  at: ExportAttachment,
  result: RunResult,
): Promise<boolean> {
  try {
    const obj = await source.openObject(at.storageKey);
    const bytes = await readAll(obj.body, MAX_ATTACHMENT_BYTES);
    if (!bytes) {
      result.notes.push(`Attachment "${at.fileName}" is larger than ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB and was not sent.`);
      return false;
    }
    await client.addAttachment(layerUrl, objectId, { field: 'attachment', fileName: at.fileName, mime: at.mime || 'application/octet-stream', bytes });
    return true;
  } catch (e) {
    if (e instanceof AgoTokenError) throw e;
    result.notes.push(`Attachment "${at.fileName}" was not sent: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

function itemFileKeysOf(item: ExportItem, orgId: string, warn: (m: string) => void): { key: string; fileName: string; size: number | null } | null {
  const d = item.data as Record<string, unknown> | null;
  if (!d || typeof d.storageKey !== 'string' || !d.storageKey) return null;
  const key = d.storageKey;
  if (!keyIsOursToRead(key, 'item-file', orgId)) {
    warn(`Skipped a file of "${item.title}" that is not stored where files are kept.`);
    return null;
  }
  const fileName = typeof d.fileName === 'string' && d.fileName ? d.fileName : key.split('/').pop()!;
  const size = typeof d.sizeBytes === 'number' ? d.sizeBytes : typeof d.size === 'number' ? d.size : null;
  return { key, fileName, size };
}

function fileFingerprint(item: ExportItem, keys: { key: string; fileName: string }): string {
  // The size is not kept on the item, so it is not part of this: a plan
  // and a run must agree on the fingerprint.
  return sha([keys.key, keys.fileName, item.updatedAt.toISOString(), item.title]);
}

async function sendFileItem(a: {
  orgId: string;
  source: ExportSource;
  selection: ExportSelection;
  store: MapStore;
  client: AgoWriteClient;
  username: string;
  item: ExportItem;
  result: RunResult;
}): Promise<void> {
  const { source, selection, store, client, username, item, result } = a;
  const keys = itemFileKeysOf(item, a.orgId, (m) => result.notes.push(m));
  const kind = keys ? fileTypeOf(keys.fileName) : null;
  if (!keys || !kind) {
    result.skipped.push({ kind: 'file', sourceId: item.id, title: item.title, reason: 'No stored file, or no matching ArcGIS item type.' });
    return;
  }
  if ((keys.size ?? 0) > MAX_FILE_BYTES) {
    result.skipped.push({ kind: 'file', sourceId: item.id, title: item.title, reason: 'Too large for this version.' });
    return;
  }
  const fingerprint = fileFingerprint(item, keys);
  const existing = await store.get('file', item.id);
  const there = existing ? await client.itemExists(existing.targetId) : false;
  const status = statusFor(existing, fingerprint, selection.onChanged, there);
  if (status === 'unchanged' || status === 'changed_skip') {
    result.skipped.push({
      kind: 'file',
      sourceId: item.id,
      title: item.title,
      reason: status === 'unchanged' ? 'Already sent and unchanged.' : 'Already sent and changed since; left as it is.',
    });
    return;
  }
  const obj = await source.openObject(keys.key);
  const bytes = await readAll(obj.body, MAX_FILE_BYTES);
  if (!bytes) {
    result.skipped.push({ kind: 'file', sourceId: item.id, title: item.title, reason: 'Too large for this version.' });
    return;
  }
  const file: FilePart = { field: 'file', fileName: keys.fileName, mime: kind.mime, bytes };
  let targetId: string;
  if (status === 'changed_replace' && existing) {
    targetId = existing.targetId;
    await client.updateFileItem({ username, itemId: targetId, title: item.title, description: item.description ?? '', file });
  } else {
    if (status === 'resume' && existing) await client.deleteItem(username, existing.targetId);
    ({ itemId: targetId } = await client.addFileItem({
      username,
      type: kind.type,
      title: item.title,
      description: item.description ?? '',
      tags: item.tags ?? [],
      file,
    }));
  }
  await store.put({ kind: 'file', sourceId: item.id, targetId, targetUrl: null, state: 'done', fingerprint, meta: { fileName: keys.fileName, ...(status === 'changed_replace' && existing?.meta.shared ? { shared: existing.meta.shared } : {}) } });
  result.sent.push({ kind: 'file', sourceId: item.id, title: item.title, targetId, targetUrl: null });
}

async function attachmentIndex(source: ExportSource): Promise<Map<string, ExportAttachment[]>> {
  const out = new Map<string, ExportAttachment[]>();
  for await (const page of source.attachments()) {
    for (const at of page) {
      const k = `${at.itemId}:${at.layerId}`;
      const list = out.get(k);
      if (list) list.push(at);
      else out.set(k, [at]);
    }
  }
  return out;
}

export { GRATIS_ID_FIELD };

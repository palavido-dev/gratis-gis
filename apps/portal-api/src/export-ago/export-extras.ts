// SPDX-License-Identifier: AGPL-3.0-or-later

import { AgoTokenError, type AgoWriteClient } from './ago-write-client.js';
import { buildWebMap, type SentLayer, type WebMapContext } from './esri-webmap.js';
import { sha, statusFor } from './export-status.js';
import type { LayerPlan } from './esri-convert.js';
import type { ExportItem, ExportSource } from '../org-export/export-builder.js';
import type { EntryStatus, ExportSelection, MapRow, MapStore, RunResult } from './export-runner.js';

/**
 * The second half of an export to ArcGIS (#870): web maps, groups and
 * sharing. They come after the feature layers and files because a web map
 * points at the layers that were sent, and sharing needs the groups.
 */

export interface WebMapEntry {
  itemId: string;
  title: string;
  layers: number;
  status: EntryStatus;
  notes: string[];
}

export interface GroupEntry {
  groupId: string;
  title: string;
  status: EntryStatus;
  notes: string[];
}

export interface SharingPlan {
  /** Items that will be shared with the ArcGIS organization. */
  org: number;
  /** Item and group pairs that will be shared. */
  groupShares: number;
  notes: string[];
}

export function fieldsOf(plan: LayerPlan): SentLayer['fields'] {
  return plan.fields.map((f) => ({ source: f.source, target: f.target, numeric: f.kind === 'number' }));
}

/** Everything about one layer item the web maps need, from the id map or from this plan. */
export type PlannedFields = Map<string, SentLayer['fields']>;

/** What an earlier run shared an item with, kept on its id-map row. Groups are our group ids. */
export interface SharedMeta {
  org: boolean;
  groups: string[];
}

interface MetaLayer {
  layerId: string;
  index: number;
  fields?: SentLayer['fields'];
}

const LEGACY_KEY = 'default';

async function loadSent(
  store: MapStore,
  source: ExportSource,
  ids: Iterable<string>,
  planned: PlannedFields | null,
): Promise<{ sent: WebMapContext['sent']; rows: Map<string, MapRow | null> }> {
  const rows = new Map<string, MapRow | null>();
  for (const id of ids) {
    const r = await store.get('feature_layer', id);
    rows.set(id, r && r.state === 'done' ? r : null);
  }
  const defsOf = new Map<string, string[]>();
  for (const item of source.items) {
    if (item.type !== 'data_layer') continue;
    const layers = (item.data as { layers?: Array<{ id?: unknown }> } | null)?.layers;
    defsOf.set(item.id, Array.isArray(layers) ? layers.map((l) => String(l?.id ?? '')).filter(Boolean) : []);
  }
  const sent: WebMapContext['sent'] = (itemId, layerKey) => {
    const row = rows.get(itemId);
    const key = layerKey && layerKey !== LEGACY_KEY ? layerKey : undefined;
    if (row && row.targetUrl) {
      const layers = ((row.meta as { layers?: MetaLayer[] }).layers ?? []) as MetaLayer[];
      const hit = key ? layers.find((l) => l.layerId === key) : layers[0];
      if (!hit) return null;
      return { url: `${row.targetUrl}/${hit.index}`, itemId: row.targetId, fields: hit.fields ?? [] };
    }
    if (planned) {
      // Not sent yet, but this run will send it: the report needs the fields, not the address.
      const first = defsOf.get(itemId)?.[0];
      const id = key ?? first;
      const fields = id ? planned.get(`${itemId}:${id}`) : undefined;
      if (fields) return { url: 'pending', itemId: 'pending', fields };
    }
    return null;
  };
  return { sent, rows };
}

function referencedLayerItems(maps: ExportItem[]): Set<string> {
  const ids = new Set<string>();
  for (const m of maps) {
    const layers = (m.data as { layers?: Array<{ source?: { kind?: string; itemId?: string } }> } | null)?.layers;
    if (!Array.isArray(layers)) continue;
    for (const l of layers) if (l?.source?.kind === 'data-layer' && typeof l.source.itemId === 'string') ids.add(l.source.itemId);
  }
  return ids;
}

function basemapFor(source: ExportSource, data: unknown): WebMapContext['basemap'] {
  const ref = (data as { basemap?: unknown } | null)?.basemap;
  const pool = source.items.filter((i) => i.type === 'basemap');
  const own = typeof ref === 'string' ? pool.find((i) => i.id === ref) : undefined;
  const pick = own || pool.find((i) => (i.data as { seededKey?: string } | null)?.seededKey === 'osm') || pool[0];
  const d = pick?.data as { tileUrl?: unknown; attribution?: unknown } | undefined;
  if (!pick || typeof d?.tileUrl !== 'string' || d.tileUrl.length === 0) return null;
  return {
    title: pick.title || 'Basemap',
    tileUrl: d.tileUrl,
    attribution: typeof d.attribution === 'string' && d.attribution ? d.attribution : null,
    // A map left on the org default has an empty reference: not worth a note.
    ...(!own && typeof ref === 'string' && ref !== '' ? { fallback: true } : {}),
  };
}

function groupAccess(access: string): 'private' | 'org' {
  return access === 'org' || access === 'public' ? 'org' : 'private';
}

function groupFingerprint(g: ExportSource['groups'][number]): string {
  return sha([g.title, g.description, groupAccess(g.access)]);
}

const inSelection = (s: ExportSelection, id: string) => !s.excludeItemIds.includes(id);

// ---------------------------------------------------------------- plan

export async function planExtras(args: {
  source: ExportSource;
  selection: ExportSelection;
  store: MapStore;
  client: AgoWriteClient;
  planned: PlannedFields;
  /** Layer items this run will send. */
  layerItemIds: Set<string>;
}): Promise<{ webMaps: WebMapEntry[]; groups: GroupEntry[]; sharing: SharingPlan | null; warnings: string[] }> {
  const { source, selection, store, client } = args;
  const webMaps: WebMapEntry[] = [];
  const groups: GroupEntry[] = [];
  const warnings: string[] = [];

  if (selection.categories.includes('web_maps')) {
    const maps = source.items.filter((i) => i.type === 'map' && inSelection(selection, i.id));
    const { sent } = await loadSent(store, source, referencedLayerItems(maps), args.planned);
    for (const m of maps) {
      const built = buildWebMap({
        mapTitle: m.title,
        data: m.data,
        ctx: { sent, titleOf: (id) => source.items.find((i) => i.id === id)?.title ?? null, basemap: basemapFor(source, m.data) },
      });
      const existing = await store.get('web_map', m.id);
      const there = existing ? await client.itemExists(existing.targetId) : false;
      const status: EntryStatus = built.layerCount === 0 ? 'blocked' : statusFor(existing, sha([JSON.stringify(built.webMap), m.title, m.description]), selection.onChanged, there);
      const notes = [...built.notes];
      if (built.layerCount === 0) notes.push('None of its layers could be sent, so the web map would be empty and is not made.');
      if (status === 'changed_skip') notes.push('Sent before and changed since. It is left as it is in ArcGIS; choose "replace" to send the changes.');
      webMaps.push({ itemId: m.id, title: m.title, layers: built.layerCount, status, notes });
    }
    if (webMaps.length > 0) warnings.push('A web map is built from what is stored here. ArcGIS draws it with its own styling engine, so colours and sizes can look a little different.');
  }

  if (selection.categories.includes('groups')) {
    for (const g of source.groups.filter((x) => inSelection(selection, x.id))) {
      const existing = await store.get('group', g.id);
      const there = existing ? await client.groupExists(existing.targetId) : false;
      const status = statusFor(existing, groupFingerprint(g), selection.onChanged, there);
      const notes: string[] = [];
      if (g.access === 'public') notes.push('Public here, made an organization group in ArcGIS. Nothing is made public.');
      if (status === 'changed_skip') notes.push('Sent before and changed since. It is left as it is in ArcGIS; choose "replace" to send the changes.');
      groups.push({ groupId: g.id, title: g.title, status, notes });
    }
    if (groups.length > 0) warnings.push('Groups are created with only you as a member. People are not sent, so nobody else is added.');
  }

  let sharing: SharingPlan | null = null;
  if (selection.categories.includes('sharing')) {
    const sendable = source.items.filter((i) => ['data_layer', 'file', 'map'].includes(i.type) && inSelection(selection, i.id));
    const groupIds = new Set(source.groups.map((g) => g.id));
    let org = 0;
    let groupShares = 0;
    const notes: string[] = [];
    let wasPublic = 0;
    for (const i of sendable) {
      if (i.access === 'org' || i.access === 'public') org++;
      if (i.access === 'public') wasPublic++;
      groupShares += i.shares.filter((s) => s.principalType === 'group' && groupIds.has(s.principalId)).length;
    }
    if (wasPublic > 0) notes.push(`${wasPublic} item(s) are public here. They are shared with your ArcGIS organization, not with everyone.`);
    let orgName = '';
    try {
      orgName = (await client.portalSelf()).name ?? '';
    } catch (e) {
      if (e instanceof AgoTokenError) throw e;
    }
    if (org > 0) notes.push(`"The organization" means everyone in ${orgName ? `"${orgName}"` : 'your ArcGIS organization'}, which can be a larger group than this one.`);
    // What an earlier run shared that is wider than what is wanted now.
    let wider = 0;
    for (const i of sendable) {
      const row = await store.get(i.type === 'data_layer' ? 'feature_layer' : i.type === 'map' ? 'web_map' : 'file', i.id);
      const prev = (row?.meta as { shared?: SharedMeta } | undefined)?.shared;
      if (!prev) continue;
      const wantOrg = i.access === 'org' || i.access === 'public';
      const wantGroups = new Set(i.shares.filter((s) => s.principalType === 'group').map((s) => s.principalId));
      if ((prev.org && !wantOrg) || prev.groups.some((g) => !wantGroups.has(g))) wider++;
    }
    if (wider > 0) notes.push(`${wider} item(s) are shared in ArcGIS more widely than they are here. Groups are removed on the run. Sharing with the organization cannot be removed through the ArcGIS API as far as we know, so those items are listed in the result and need making private in ArcGIS by hand.`);
    if (!selection.categories.includes('groups')) notes.push('Groups are not part of this send, so sharing with groups only reaches groups sent earlier.');
    sharing = { org, groupShares, notes };
    warnings.push('Sharing never makes anything public in ArcGIS. People who can see an item there are members of your ArcGIS organization or of the groups you chose.');
  }
  return { webMaps, groups, sharing, warnings };
}

// ---------------------------------------------------------------- run

export async function runExtras(args: {
  source: ExportSource;
  selection: ExportSelection;
  store: MapStore;
  client: AgoWriteClient;
  username: string;
  result: RunResult;
  inPlan: (i: { id: string; title: string }) => boolean;
  cancelled: () => Promise<boolean>;
  tick: (note: string) => Promise<void>;
}): Promise<void> {
  const { source, selection, store, client, username, result } = args;

  const guard = async (kind: 'web_map' | 'group' | 'feature_layer' | 'file', id: string, title: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      if (e instanceof AgoTokenError) throw e;
      result.failed.push({ kind, sourceId: id, title, error: e instanceof Error ? e.message : String(e) });
    }
  };

  if (selection.categories.includes('groups')) {
    for (const g of source.groups.filter((x) => inSelection(selection, x.id) && args.inPlan(x))) {
      if (await args.cancelled()) return;
      await args.tick(g.title);
      await guard('group', g.id, g.title, async () => {
        const fp = groupFingerprint(g);
        const existing = await store.get('group', g.id);
        const there = existing ? await client.groupExists(existing.targetId) : false;
        const status = statusFor(existing, fp, selection.onChanged, there);
        if (status === 'unchanged') return void result.skipped.push({ kind: 'group', sourceId: g.id, title: g.title, reason: 'Already sent and unchanged.' });
        if (status === 'changed_skip') return void result.skipped.push({ kind: 'group', sourceId: g.id, title: g.title, reason: 'Already sent and changed since; left as it is.' });
        if (status === 'changed_replace' && existing) {
          await client.updateGroup(existing.targetId, { title: g.title, description: g.description, access: groupAccess(g.access) });
          await store.put({ ...existing, fingerprint: fp, state: 'done' });
          result.sent.push({ kind: 'group', sourceId: g.id, title: g.title, targetId: existing.targetId, targetUrl: null });
          return;
        }
        const made = await client.createGroup({ title: g.title, description: g.description, access: groupAccess(g.access), tags: [] });
        await store.put({ kind: 'group', sourceId: g.id, targetId: made.groupId, targetUrl: null, state: 'done', fingerprint: fp, meta: {} });
        result.sent.push({ kind: 'group', sourceId: g.id, title: g.title, targetId: made.groupId, targetUrl: null });
      });
    }
    if (source.groups.length > 0) result.notes.push('Groups were created with only you as a member. People are not sent.');
  }

  if (selection.categories.includes('web_maps')) {
    const maps = source.items.filter((i) => i.type === 'map' && inSelection(selection, i.id) && args.inPlan(i));
    const { sent } = await loadSent(store, source, referencedLayerItems(maps), null);
    for (const m of maps) {
      if (await args.cancelled()) return;
      await args.tick(m.title);
      await guard('web_map', m.id, m.title, async () => {
        const built = buildWebMap({
          mapTitle: m.title,
          data: m.data,
          ctx: { sent, titleOf: (id) => source.items.find((i) => i.id === id)?.title ?? null, basemap: basemapFor(source, m.data) },
        });
        for (const n of built.notes) result.notes.push(`${m.title}: ${n}`);
        if (built.layerCount === 0) {
          result.skipped.push({ kind: 'web_map', sourceId: m.id, title: m.title, reason: 'None of its layers were sent, so there is nothing to show.' });
          return;
        }
        const fp = sha([JSON.stringify(built.webMap), m.title, m.description]);
        const existing = await store.get('web_map', m.id);
        const there = existing ? await client.itemExists(existing.targetId) : false;
        const status = statusFor(existing, fp, selection.onChanged, there);
        if (status === 'unchanged') return void result.skipped.push({ kind: 'web_map', sourceId: m.id, title: m.title, reason: 'Already sent and unchanged.' });
        if (status === 'changed_skip') return void result.skipped.push({ kind: 'web_map', sourceId: m.id, title: m.title, reason: 'Already sent and changed since; left as it is.' });
        const text = JSON.stringify(built.webMap);
        if (status === 'changed_replace' && existing) {
          await client.updateItemDescription({ username, itemId: existing.targetId, params: { title: m.title, description: m.description ?? '', tags: (m.tags ?? []).join(','), text } });
          await store.put({ ...existing, fingerprint: fp, state: 'done' });
          result.sent.push({ kind: 'web_map', sourceId: m.id, title: m.title, targetId: existing.targetId, targetUrl: null });
          return;
        }
        if (status === 'resume' && existing) await client.deleteItem(username, existing.targetId).catch(() => undefined);
        const made = await client.addWebMapItem({ username, title: m.title, description: m.description ?? '', tags: m.tags ?? [], text });
        await store.put({ kind: 'web_map', sourceId: m.id, targetId: made.itemId, targetUrl: null, state: 'done', fingerprint: fp, meta: { layers: built.layerCount } });
        result.sent.push({ kind: 'web_map', sourceId: m.id, title: m.title, targetId: made.itemId, targetUrl: null });
      });
    }
  }

  if (selection.categories.includes('sharing')) await runSharing(args, guard);
}

async function runSharing(
  args: Parameters<typeof runExtras>[0],
  guard: (kind: 'web_map' | 'group' | 'feature_layer' | 'file', id: string, title: string, fn: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const { source, selection, store, client, username, result } = args;
  const kinds: Array<{ type: string; kind: 'feature_layer' | 'file' | 'web_map' }> = [
    { type: 'data_layer', kind: 'feature_layer' },
    { type: 'file', kind: 'file' },
    { type: 'map', kind: 'web_map' },
  ];
  let shared = 0;
  let publicHere = 0;
  const wider: string[] = [];
  for (const { type, kind } of kinds) {
    for (const item of source.items.filter((i) => i.type === type && inSelection(selection, i.id))) {
      if (await args.cancelled()) return;
      const row = await store.get(kind, item.id);
      if (!row || row.state !== 'done') continue;
      const groupTargets: Array<{ ours: string; theirs: string }> = [];
      for (const sh of item.shares) {
        if (sh.principalType !== 'group') continue;
        const g = await store.get('group', sh.principalId);
        if (g && g.state === 'done') groupTargets.push({ ours: sh.principalId, theirs: g.targetId });
      }
      const org = item.access === 'org' || item.access === 'public';
      const prev = (row.meta as { shared?: SharedMeta }).shared;
      const keepTheirs = new Set(groupTargets.map((g) => g.theirs));
      const dropTheirs: string[] = [];
      for (const ours of prev?.groups ?? []) {
        const g = await store.get('group', ours);
        if (g && g.state === 'done' && !keepTheirs.has(g.targetId)) dropTheirs.push(g.targetId);
      }
      if (!org && groupTargets.length === 0 && dropTheirs.length === 0 && !prev?.org) continue;
      await args.tick(item.title);
      await guard(kind, item.id, item.title, async () => {
        if (dropTheirs.length > 0) await client.unshareItem({ username, itemId: row.targetId, groups: dropTheirs });
        if (org || groupTargets.length > 0) {
          const r = await client.shareItem({ username, itemId: row.targetId, org, groups: [...new Set(groupTargets.map((g) => g.theirs))] });
          if (r.notSharedWith.length > 0) {
            result.notes.push(`${item.title}: ArcGIS did not share it with ${r.notSharedWith.length} group(s).`);
          }
        }
        // The organization share cannot be taken back here; keep saying so until someone does.
        const stillOrg = org || prev?.org === true;
        if (!org && prev?.org) wider.push(item.title);
        await store.put({ ...row, meta: { ...row.meta, shared: { org: stillOrg, groups: groupTargets.map((g) => g.ours) } satisfies SharedMeta } });
        shared++;
        if (item.access === 'public') publicHere++;
      });
    }
  }
  if (wider.length > 0) {
    result.notes.push(`Still shared with your ArcGIS organization, though not any more here (make them private in ArcGIS): ${wider.slice(0, 20).join(', ')}${wider.length > 20 ? `, and ${wider.length - 20} more` : ''}.`);
  }
  result.notes.push(`Shared ${shared} item(s) in ArcGIS.`);
  if (publicHere > 0) result.notes.push(`${publicHere} item(s) are public here. They are shared with your ArcGIS organization, not with everyone.`);
}


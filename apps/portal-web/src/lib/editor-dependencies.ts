// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Item, ItemType } from '@gratis-gis/shared-types';

/**
 * One node in an editor's dependency chain. The matrix renders one
 * row per node. Whether a sharee can open it is asked of the server
 * (lib/principal-access.ts): item reads no longer carry other
 * people's share rosters. The
 * `rationale` line tells the author *why* this row is here -- the
 * referenced map, an editing target, a layer underneath the
 * referenced map -- so the chain reads as a story not a flat list.
 */
export interface EditorDependencyNode {
  id: string;
  title: string;
  type: ItemType;
  access: 'private' | 'org' | 'public';
  orgId: string;
  rationale: string;
  /**
   * Whether the caller may change this item's sharing (owner or org admin); undefined when not known. A node the
   * caller cannot share cannot be granted from here: the owner has to.
   */
  canAdmin?: boolean;
  /** Who owns it, for "ask X to share it". Set only for a node the caller cannot share. */
  ownerName?: string | null;
  /** Read to find the owner's name; not shown. */
  ownerId?: string;
}

/**
 * Walk an editor's dependency chain (one level + map's own layers)
 * and return the full set of items the editor needs at runtime,
 * each annotated with the metadata needed to evaluate per-principal
 * access. Used by the editor's share-time hard prompt and the
 * detail-page item-access matrix.
 *
 * Walks:
 *   editor.data.mapId            -> map item (rationale: "Referenced map")
 *   editor.data.targets[].dataLayerId -> data_layer items ("Editing target")
 *   map.data.basemap             -> basemap item ("Basemap of <map>")
 *   map.data.layers[].source.itemId  -> data_layer / arcgis_service items
 *                                       ("Layer in <map>")
 *
 * Stops there. Does not chase the editor's targets' own layer-source
 * dependencies because target data_layers are themselves the
 * authoritative items for editing -- they don't sit on top of yet
 * another item the way map layers do.
 *
 * Dedupes by id; the rationale of the first occurrence wins (the
 * highest-level reason this item is in the chain).
 *
 * Auth: the caller must have visibility on the editor item itself
 * (the request goes through visibleWhere). Dep items the caller
 * cannot see fall out of the result silently -- those rows would
 * not be actionable from the matrix anyway because the caller
 * cannot grant access to items they cannot see. The composite
 * surface flags this with a "could not resolve N items" line.
 */
export async function loadEditorDependencyChain(
  editorId: string,
  /**
   * `mapOnly` is for a data collection: its map, the map's basemap and the forms it collects with are what a phone or
   * the web app must read to open it and to collect. Reading a form is a plain item read, so a private form is refused
   * to a collector. The collection's own targets are left out on purpose: what a collector may see or change in them is
   * set by the collection's own collector settings, and view access there would widen it. Reference layers, the map's
   * layers that are not targets, are in: the collection lends no read on them, so one the person cannot read is
   * missing on the phone.
   */
  opts: { mapOnly?: boolean } = {},
): Promise<{ nodes: EditorDependencyNode[]; unresolvedCount: number }> {
  // 1. Pull the editor item itself so we know mapId + targets.
  const editorRes = await fetch(`/api/portal/items/${editorId}`);
  if (!editorRes.ok) {
    throw new Error(`Failed to load editor (${editorRes.status})`);
  }
  const editor = (await editorRes.json()) as Item & {
    data?: {
      mapId?: string;
      targets?: Array<{ dataLayerId?: string }>;
      layerForms?: Record<string, { formItemId?: string | null } | null>;
      formBindings?: Record<string, { formItemId?: string | null } | null>;
    } | null;
  };
  const editorData = editor.data ?? {};

  // 2. Collect direct dep ids + their rationales. We track rationale
  //    + insertion order side-by-side so the dedupe step can
  //    preserve the highest-level reason.
  type Pending = { id: string; rationale: string };
  const direct: Pending[] = [];
  const targetIds = new Set(
    (editorData.targets ?? [])
      .map((t: { dataLayerId?: string } | undefined) => t?.dataLayerId)
      .filter((id: string | undefined): id is string => typeof id === 'string'),
  );
  const mapId =
    typeof editorData.mapId === 'string' ? editorData.mapId : null;
  if (mapId) direct.push({ id: mapId, rationale: 'Referenced map' });
  for (const t of opts.mapOnly ? [] : (editorData.targets ?? [])) {
    if (typeof t?.dataLayerId === 'string') {
      direct.push({ id: t.dataLayerId, rationale: 'Editing target' });
    }
  }

  if (opts.mapOnly) {
    for (const bound of [editorData.layerForms, editorData.formBindings]) {
      for (const v of Object.values(bound ?? {}) as Array<{ formItemId?: string | null } | null>) {
        if (typeof v?.formItemId === 'string') {
          direct.push({ id: v.formItemId, rationale: 'Form used to collect' });
        }
      }
    }
  }

  // 3. Walk one hop deeper through the referenced map's own deps so
  //    the matrix surfaces gaps a sharee will actually hit at
  //    runtime. The map's `/dependencies` endpoint already returns
  //    its layer items (data_layer / arcgis_service) plus the
  //    basemap item id. A failure here is non-fatal: we still
  //    surface the editor's direct deps even if the map's hop
  //    can't be resolved.
  let mapTitle = 'referenced map';
  if (mapId) {
    try {
      const mapRes = await fetch(`/api/portal/items/${mapId}`);
      if (mapRes.ok) {
        const m = (await mapRes.json()) as Item;
        if (m.title) mapTitle = m.title;
      }
      const depRes = await fetch(`/api/portal/items/${mapId}/dependencies`);
      if (depRes.ok) {
        const layerDeps = (await depRes.json()) as Array<{
          id: string;
          type: ItemType;
        }>;
        for (const d of layerDeps) {
          if (d.type === 'basemap') {
            direct.push({ id: d.id, rationale: `Basemap of ${mapTitle}` });
          } else if (!opts.mapOnly || !targetIds.has(d.id)) {
            direct.push({ id: d.id, rationale: `Layer in ${mapTitle}` });
          }
        }
      }
    } catch {
      /* non-fatal: editor's direct deps still surface */
    }
  }

  // 4. Dedupe (first-seen rationale wins) and fetch each surviving
  //    item. Done in parallel; the matrix can
  //    render incrementally if we wanted but the lists are small
  //    in practice (a referenced map with ~20 layers is the high
  //    end of normal). The editor item itself is excluded -- we're
  //    auditing what the EDITOR depends on, not the editor itself,
  //    and including it would muddle the gap count.
  const seen = new Map<string, string>();
  for (const p of direct) {
    if (p.id === editorId) continue;
    if (!seen.has(p.id)) seen.set(p.id, p.rationale);
  }
  const ids = Array.from(seen.keys());
  if (ids.length === 0) return { nodes: [], unresolvedCount: 0 };

  const settled = await Promise.allSettled(
    ids.map((id) => fetch(`/api/portal/items/${id}`)),
  );

  const nodes: EditorDependencyNode[] = [];
  let unresolvedCount = 0;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]!;
    const r = settled[i];
    if (!r || r.status !== 'fulfilled' || !r.value.ok) {
      unresolvedCount += 1;
      continue;
    }
    let item: Item | null = null;
    try {
      item = (await r.value.json()) as Item;
    } catch {
      unresolvedCount += 1;
      continue;
    }
    if (!item) {
      unresolvedCount += 1;
      continue;
    }
    nodes.push({
      id: item.id,
      title: item.title,
      type: item.type,
      access: item.access,
      orgId: item.orgId,
      rationale: seen.get(id) ?? '',
      ...(item.ownerId ? { ownerId: item.ownerId } : {}),
    });
  }
  await markWhoCanShare(nodes);
  return { nodes, unresolvedCount };
}

/**
 * Sets `canAdmin` on each node from the portal's own answer, and the owner's name on the ones the caller cannot share.
 * Best effort: a failed read leaves the nodes as they were (treated as shareable, as before).
 */
async function markWhoCanShare(
  nodes: EditorDependencyNode[],
): Promise<void> {
  if (nodes.length === 0) return;
  try {
    const r = await fetch(
      `/api/portal/items/permissions?ids=${nodes.map((n) => n.id).join(',')}`,
    );
    if (!r.ok) return;
    const perms = (await r.json()) as Record<string, { canAdmin?: boolean }>;
    for (const n of nodes) {
      const p = perms[n.id];
      if (p && typeof p.canAdmin === 'boolean') n.canAdmin = p.canAdmin;
    }
  } catch {
    return;
  }
  const owners = Array.from(
    new Set(nodes.filter((n) => n.canAdmin === false && n.ownerId).map((n) => n.ownerId!)),
  );
  if (owners.length === 0) return;
  try {
    const r = await fetch(`/api/portal/users?ids=${owners.join(',')}`);
    if (!r.ok) return;
    const rows = (await r.json()) as Array<{ id: string; username: string; fullName: string | null }>;
    const names = new Map(rows.map((u) => [u.id, u.fullName || u.username]));
    for (const n of nodes) {
      if (n.canAdmin === false && n.ownerId) n.ownerName = names.get(n.ownerId) ?? null;
    }
  } catch {
    /* the owner is then not named */
  }
}

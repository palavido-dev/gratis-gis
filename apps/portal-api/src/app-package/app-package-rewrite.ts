// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AppDataSource, CustomAppData } from '@gratis-gis/shared-types';

import { referenceKey, referencedItemIds, withoutReferences } from '../items/item-references.js';
import { isUuidShape } from '../common/uuid-shape.js';

/**
 * Turns an app from another install into an app for this one (#856).
 *
 * Every id in a package names an item on the install it came from. For
 * each dependency the import has one answer: use an item here (with a
 * layer in it, for a data layer), create it from the package (a theme or
 * an image), or skip it. This applies those answers:
 *
 * - ids are replaced with the ids chosen here;
 * - a data source whose layer was skipped or has no matching layer is
 *   removed, along with any source related through it, and the widgets
 *   that read it keep their source id, which no longer exists. The
 *   runtime shows such a widget as unbound ("needs a source") instead
 *   of reading some other layer;
 * - any other reference to a skipped item is removed;
 * - any reference that is not one of the items chosen here is removed
 *   too, so an id the package did not list (the file was edited by hand)
 *   never survives into the stored app;
 * - a stored file link from the other install is replaced by the link
 *   for the file made here, or removed.
 */

export interface ResolvedDependency {
  /** Id on this install, or null when skipped. */
  newId: string | null;
  /**
   * Layer key on the source install to layer key here, null for a layer
   * with no match. Absent means keys are kept as they are (an item type
   * with no layer list).
   */
  layerKeys?: ReadonlyMap<string, string | null>;
}

export interface RewriteResult {
  app: CustomAppData;
  /** Sources taken out, with the source's own label when it had one. */
  removedSources: Array<{ id: string; label: string }>;
  /** Item ids the package named that are not used here. */
  droppedItemIds: string[];
}

const MAX_DEPTH = 64;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Replace every string equal to a key of `idMap` with its value. */
function replaceIds(value: unknown, idMap: ReadonlyMap<string, string>, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  if (typeof value === 'string') {
    if (isUuidShape(value)) return idMap.get(value.toLowerCase()) ?? value;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => replaceIds(v, idMap, depth + 1));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, replaceIds(v, idMap, depth + 1)]),
    );
  }
  return value;
}

/**
 * Remove or refresh every file link `{ kind: 'file-item', itemId }`:
 * kept (with the link for this install) when its file is one made here,
 * removed from its parent object when the file is not one of ours.
 */
function fixFileLinks(
  value: unknown,
  ours: ReadonlyMap<string, { url: string; fileName: string }>,
  allowed: ReadonlySet<string>,
  depth = 0,
): unknown {
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((v) => fixFileLinks(v, ours, allowed, depth + 1));
  if (!isRecord(value)) return value;
  const out: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(value)) {
    if (isRecord(v) && v.kind === 'file-item') {
      const id = typeof v.itemId === 'string' ? referenceKey(v.itemId) : '';
      if (!allowed.has(id)) continue; // a file we do not have: the image is left out
      const { cachedUrl: _u, cachedFileName: _n, ...rest } = v;
      void _u;
      void _n;
      const made = ours.get(id);
      out.push([k, made ? { ...rest, cachedUrl: made.url, cachedFileName: made.fileName } : rest]);
      continue;
    }
    out.push([k, fixFileLinks(v, ours, allowed, depth + 1)]);
  }
  return Object.fromEntries(out);
}

/** Pull a widget's source ids so a removed one can be marked. */
function markWidgets(widgets: unknown, removed: ReadonlySet<string>, depth = 0): unknown {
  if (!Array.isArray(widgets) || depth > MAX_DEPTH) return widgets;
  return widgets.map((w) => {
    if (!isRecord(w) || !isRecord(w.config)) return w;
    let cfg: Record<string, unknown> = w.config;
    const sid = cfg.sourceId;
    if (typeof sid === 'string' && removed.has(sid) && 'targetIndex' in cfg) {
      // No legacy index to fall back to: the source is gone, not shifted.
      cfg = { ...cfg, targetIndex: -1 };
    }
    if (Array.isArray(cfg.widgets)) cfg = { ...cfg, widgets: markWidgets(cfg.widgets, removed, depth + 1) };
    if (Array.isArray(cfg.tabs)) {
      cfg = {
        ...cfg,
        tabs: cfg.tabs.map((t) =>
          isRecord(t) ? { ...t, widgets: markWidgets(t.widgets, removed, depth + 1) } : t,
        ),
      };
    }
    return { ...w, config: cfg };
  });
}

export function rewriteAppForImport(
  appIn: CustomAppData,
  resolved: ReadonlyMap<string, ResolvedDependency>,
  opts: {
    /** Files created for this import, by id on the source install. */
    createdFiles: ReadonlyMap<string, { newId: string; url: string; fileName: string }>;
    labelFor: (sourceId: string, dataLayerId: string) => string;
  },
): RewriteResult {
  const app = JSON.parse(JSON.stringify(appIn)) as CustomAppData;

  // 1. Data sources.
  const sources: AppDataSource[] = Array.isArray(app.sources) ? app.sources : [];
  const removed = new Set<string>();
  const removedSources: RewriteResult['removedSources'] = [];
  const kept: AppDataSource[] = [];
  for (const s of sources) {
    const dep = resolved.get(referenceKey(s.layer?.dataLayerId ?? ''));
    let newKey: string | null | undefined;
    if (dep && dep.newId !== null) {
      newKey = dep.layerKeys ? (dep.layerKeys.get(s.layer.layerKey) ?? null) : s.layer.layerKey;
    } else {
      newKey = null;
    }
    if (dep && dep.newId !== null && newKey !== null && newKey !== undefined) {
      kept.push({ ...s, layer: { dataLayerId: dep.newId, layerKey: newKey } });
    } else {
      removed.add(s.id);
      removedSources.push({
        id: s.id,
        label: s.label ?? opts.labelFor(s.id, s.layer?.dataLayerId ?? ''),
      });
    }
  }
  // A source related through a removed one would read its whole layer, a
  // wider answer than the author set, so it goes too.
  let again = true;
  while (again) {
    again = false;
    for (let i = kept.length - 1; i >= 0; i--) {
      const via = kept[i]!.via;
      if (via && removed.has(via.sourceId)) {
        const [gone] = kept.splice(i, 1);
        removed.add(gone!.id);
        removedSources.push({ id: gone!.id, label: gone!.label ?? opts.labelFor(gone!.id, '') });
        again = true;
      }
    }
  }
  app.sources = kept;
  app.targets = kept.map((s) => s.layer);
  app.pages = (app.pages ?? []).map((p) => ({
    ...p,
    widgets: markWidgets(p.widgets, removed) as typeof p.widgets,
  }));

  // 2. Ids.
  const idMap = new Map<string, string>();
  const allowed = new Set<string>();
  for (const [orig, dep] of resolved) {
    if (dep.newId !== null) {
      idMap.set(orig, dep.newId);
      allowed.add(referenceKey(dep.newId));
    }
  }
  let data: unknown = replaceIds(app, idMap);

  // 3. File links, then any other reference that is not an item chosen here.
  const ours = new Map<string, { url: string; fileName: string }>();
  for (const made of opts.createdFiles.values()) {
    ours.set(referenceKey(made.newId), { url: made.url, fileName: made.fileName });
  }
  data = fixFileLinks(data, ours, allowed);
  const refs = referencedItemIds({ type: 'web_app', data: wrap(data as CustomAppData) });
  const foreign = new Set(refs.map(referenceKey).filter((r) => !allowed.has(r)));
  if (foreign.size > 0) data = withoutReferences(data, foreign);

  return { app: data as CustomAppData, removedSources, droppedItemIds: [...foreign] };
}

/** The shape item data takes for a custom app, for the reference walk. */
export function wrap(custom: CustomAppData): {
  version: 1;
  template: 'custom';
  config: { template: 'custom'; custom: CustomAppData };
} {
  return { version: 1, template: 'custom', config: { template: 'custom', custom } };
}

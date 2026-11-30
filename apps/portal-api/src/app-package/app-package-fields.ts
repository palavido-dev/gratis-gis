// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CustomAppData } from '@gratis-gis/shared-types';

/**
 * Which fields of each data source an app reads (#856), so an import
 * can check them against the layer someone picks.
 *
 * Best effort, and said so in the UI: a widget stores field names in
 * many differently named settings and inside expressions, and this
 * reads the settings whose names say "field". An expression such as
 * `{{name}}` in a template string is not parsed. A field this misses
 * is not checked, never wrongly reported missing.
 *
 * Returns source id to field names. Sources a widget reaches only by
 * the legacy `targetIndex` are resolved through the source order, as
 * the runtime does.
 */

/** Setting names that hold one field name. */
const FIELD_KEYS: ReadonlySet<string> = new Set([
  'field',
  'valuefield',
  'groupby',
  'splitby',
  'seriesby',
  'seriesfield',
  'xfield',
  'yfield',
  'titlefield',
  'subtitlefield',
  'sortfield',
  'sortby',
  'orderby',
  'detailby',
  'weightby',
  'labelfield',
  'datefield',
  'categoryfield',
  'bin',
]);

/** Setting names that hold a list of field names (strings or `{field|name}`). */
const FIELD_LIST_KEYS: ReadonlySet<string> = new Set(['fields', 'columns', 'visiblefields']);

const MAX_DEPTH = 64;

function norm(k: string): string {
  return k.toLowerCase().replace(/[-_\s]/g, '');
}

function nameOf(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    const o = entry as { field?: unknown; name?: unknown };
    if (typeof o.field === 'string') return o.field;
    if (typeof o.name === 'string') return o.name;
  }
  return null;
}

function fieldsInConfig(config: unknown, out: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH || !config || typeof config !== 'object') return;
  if (Array.isArray(config)) {
    for (const v of config) fieldsInConfig(v, out, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(config as Record<string, unknown>)) {
    const key = norm(k);
    // A nested widget list is walked by the caller with its own source.
    if (key === 'widgets' || key === 'tabs') continue;
    if (FIELD_KEYS.has(key) && typeof v === 'string' && v.length > 0) {
      out.add(v);
    } else if (FIELD_LIST_KEYS.has(key) && Array.isArray(v)) {
      for (const e of v) {
        const n = nameOf(e);
        if (n) out.add(n);
      }
    } else if (key === 'clauses' && Array.isArray(v)) {
      for (const c of v) {
        const f = (c as { field?: unknown } | null)?.field;
        if (typeof f === 'string' && f.length > 0) out.add(f);
      }
    } else if (v && typeof v === 'object') {
      fieldsInConfig(v, out, depth + 1);
    }
  }
}

export function collectFieldsBySource(app: CustomAppData): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const sources = Array.isArray(app.sources) ? app.sources : [];
  const order = sources.map((s) => s.id);
  const bucket = (id: string): Set<string> => {
    let set = result.get(id);
    if (!set) {
      set = new Set();
      result.set(id, set);
    }
    return set;
  };

  for (const s of sources) {
    // The author's fixed predicate reads fields of its own layer.
    fieldsInConfig(s.where, bucket(s.id));
    // A relate reads one field on this layer and one on its parent.
    if (s.via) {
      if (s.via.myField) bucket(s.id).add(s.via.myField);
      if (s.via.parentField && s.via.sourceId) bucket(s.via.sourceId).add(s.via.parentField);
    }
  }

  const walk = (widgets: unknown, depth: number): void => {
    if (!Array.isArray(widgets) || depth > MAX_DEPTH) return;
    for (const w of widgets) {
      const cfg = (w as { config?: unknown } | null)?.config as
        | (Record<string, unknown> & {
            sourceId?: unknown;
            targetIndex?: unknown;
            widgets?: unknown;
            tabs?: unknown;
          })
        | undefined;
      if (!cfg || typeof cfg !== 'object') continue;
      let sourceId: string | undefined;
      if (typeof cfg.sourceId === 'string') sourceId = cfg.sourceId;
      else if (typeof cfg.targetIndex === 'number') sourceId = order[cfg.targetIndex];
      if (sourceId !== undefined) fieldsInConfig(cfg, bucket(sourceId));
      walk(cfg.widgets, depth + 1);
      if (Array.isArray(cfg.tabs)) {
        for (const t of cfg.tabs) walk((t as { widgets?: unknown } | null)?.widgets, depth + 1);
      }
    }
  }
  for (const p of Array.isArray(app.pages) ? app.pages : []) walk(p?.widgets, 0);
  return result;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField } from '@gratis-gis/shared-types';

interface LayerLike {
  id?: string;
  fields?: FeatureField[];
  [key: string]: unknown;
}

const NAME_RE = /^[a-z_][a-z0-9_]*$/i;

/** Why a rename cannot go ahead, or null when it can. */
export function renameProblem(
  fields: ReadonlyArray<{ name: string }>,
  from: string,
  to: string,
): string | null {
  if (!NAME_RE.test(to) || to.startsWith('_')) {
    return 'The new name uses letters, digits and underscores, starts with a letter, and cannot start with an underscore.';
  }
  if (!fields.some((f) => f.name === from)) {
    return `This layer has no field called "${from}".`;
  }
  if (from === to) return 'The new name is the same as the old one.';
  if (fields.some((f) => f.name.toLowerCase() === to.toLowerCase())) {
    return `This layer already has a field called "${to}".`;
  }
  return null;
}

/** A copy of the item data with one layer's field renamed in place. */
export function withFieldRenamed(data: unknown, layerId: string, from: string, to: string): unknown {
  const d = data as { layers?: LayerLike[] };
  const follow = (v: unknown) => (v === from ? to : v);
  return {
    ...d,
    layers: (d.layers ?? []).map((l) => {
      if (l.id !== layerId) return l;
      const next: LayerLike = {
        ...l,
        fields: (l.fields ?? []).map((f) => (f.name === from ? { ...f, name: to } : f)),
      };
      // A related table's sort and summary fields follow the rename.
      for (const k of ['relatedSortField', 'relatedSummaryField']) {
        if (k in next) next[k] = follow(next[k]);
      }
      return next;
    }),
  };
}

/**
 * The row's properties after a rename moves `from` to `to`. On a first
 * run the value under `from` wins, replacing any stray value left under
 * `to` by an older field. When resuming a stopped rename
 * (`keepExisting`), a row that already holds `to` was written after the
 * schema moved, so it keeps that newer value and only loses the old name.
 */
export function moveFieldValue(
  props: Record<string, unknown>,
  from: string,
  to: string,
  keepExisting = false,
): Record<string, unknown> {
  const out = { ...props };
  if (!keepExisting || !Object.prototype.hasOwnProperty.call(out, to)) out[to] = props[from];
  delete out[from];
  return out;
}

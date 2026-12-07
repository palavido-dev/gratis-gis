// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataLayerDataV3, FeatureField } from '@gratis-gis/shared-types';

/** A field as the schema editor holds it: it remembers the saved name it started with. */
export type TaggedField = FeatureField & { origName?: string };

/**
 * After an edit in the schema builder, remember the saved name of any
 * field that was just renamed in place. A rename is a field whose name
 * changed at the same position while neither the old name still exists
 * nor the new name existed before, so reordering and adding are not
 * mistaken for it.
 */
export function tagRenames(
  prev: DataLayerDataV3,
  next: DataLayerDataV3,
  initial: DataLayerDataV3,
): DataLayerDataV3 {
  let changed = false;
  const layers = next.layers.map((layer) => {
    const before = prev.layers.find((l) => l.id === layer.id);
    const saved = initial.layers.find((l) => l.id === layer.id);
    if (!before || !saved || before.fields.length !== layer.fields.length) return layer;
    const beforeNames = new Set(before.fields.map((f) => f.name));
    const nextNames = new Set(layer.fields.map((f) => f.name));
    const savedNames = new Set(saved.fields.map((f) => f.name));
    const fields = layer.fields.map((f, i) => {
      const old = before.fields[i]!;
      const tagged = f as TaggedField;
      if (
        old.name !== f.name &&
        tagged.origName === undefined &&
        savedNames.has(old.name) &&
        !nextNames.has(old.name) &&
        !beforeNames.has(f.name)
      ) {
        changed = true;
        return { ...f, origName: old.name } as TaggedField;
      }
      return f;
    });
    return { ...layer, fields };
  });
  return changed ? { ...next, layers } : next;
}

/** The renames waiting to be saved, and a copy of the data with the bookkeeping removed. */
export function pendingRenames(
  data: DataLayerDataV3,
  initial: DataLayerDataV3,
): Array<{ layerId: string; from: string; to: string }> {
  const out: Array<{ layerId: string; from: string; to: string }> = [];
  for (const layer of data.layers) {
    const saved = initial.layers.find((l) => l.id === layer.id);
    if (!saved) continue;
    for (const f of layer.fields as TaggedField[]) {
      if (f.origName && f.origName !== f.name && saved.fields.some((s) => s.name === f.origName)) {
        out.push({ layerId: layer.id, from: f.origName, to: f.name });
      }
    }
  }
  return out;
}

export function stripRenameTags(data: DataLayerDataV3): DataLayerDataV3 {
  return {
    ...data,
    layers: data.layers.map((l) => ({
      ...l,
      fields: l.fields.map((f) => {
        const { origName: _o, ...rest } = f as TaggedField;
        void _o;
        return rest;
      }),
    })),
  };
}

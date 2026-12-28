// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { mapDataLayerRefs, mapLayerRef } from './collection-provenance.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The layer references a collection uses: the ones its map draws, or its targets when it has no map. */
function usedRefs(
  data: { mapId?: unknown; targets?: unknown },
  mapData: unknown | null,
): Set<string> | null {
  if (typeof data.mapId === 'string' && data.mapId.length > 0) {
    // A map that could not be read says nothing about which layers are used, so nothing is pruned.
    return mapData === null ? null : new Set(mapDataLayerRefs(mapData));
  }
  const out = new Set<string>();
  for (const t of Array.isArray(data.targets) ? data.targets : []) {
    const o = t as { dataLayerId?: unknown; layerKey?: unknown } | null;
    if (typeof o?.dataLayerId === 'string')
      out.add(mapLayerRef(o.dataLayerId, typeof o.layerKey === 'string' ? o.layerKey : undefined));
  }
  return out;
}

/**
 * The collection data to store, with `layerForms` checked and tidied: each key is a layer reference
 * (`<data layer id>|<layer key>`), each value `{ formItemId }` with a form id or null (no custom form), and an
 * entry for a layer the collection no longer uses is dropped. `formBindings` is left exactly as it is.
 * A save that carries no `layerForms` is returned as it came.
 */
export function normalizeLayerForms<T>(nextData: T, mapData: unknown | null): T {
  const data = nextData as unknown as Record<string, unknown> | null;
  if (!data || typeof data !== 'object' || data.layerForms === undefined) return nextData;
  const forms = data.layerForms;
  if (forms === null || typeof forms !== 'object' || Array.isArray(forms)) {
    throw new BadRequestException('layerForms must be an object keyed by layer reference.');
  }
  const used = usedRefs(data as { mapId?: unknown; targets?: unknown }, mapData);
  // Own-property maps, never plain-object writes under a key taken from the request.
  const kept = new Map<string, { formItemId: string | null }>();
  for (const [ref, v] of Object.entries(forms as Record<string, unknown>)) {
    const [layerId, key = ''] = ref.split('|');
    // A layer with no layer key (a v1 or v2 layer item) has the reference "<id>|", which is refused: such a layer
    // keeps using `formBindings`, which is keyed by layer key alone.
    if (!layerId || !UUID.test(layerId) || key.length === 0 || key === '__proto__') {
      throw new BadRequestException(`layerForms key "${ref}" is not a layer reference.`);
    }
    const id = (v as { formItemId?: unknown } | null)?.formItemId;
    if (!(id === null || (typeof id === 'string' && UUID.test(id)))) {
      throw new BadRequestException(
        `layerForms entry "${ref}" needs a form id, or null for no custom form.`,
      );
    }
    if (used && !used.has(ref)) continue;
    kept.set(ref, { formItemId: id });
  }
  const { layerForms: _drop, ...rest } = data;
  // A key that only one used layer has is no longer shared: line the older entry by key up with that layer's
  // own entry, so a phone that reads only the older entry shows the same form (none, for an explicit null).
  let formBindings = rest.formBindings as Record<string, unknown> | undefined;
  if (used && formBindings && typeof formBindings === 'object') {
    const perKey = new Map<string, string[]>();
    for (const ref of used) {
      const k = ref.split('|')[1] ?? '';
      if (k) perKey.set(k, [...(perKey.get(k) ?? []), ref]);
    }
    for (const [k, refs] of perKey) {
      const own = refs.length === 1 ? kept.get(refs[0]!) : undefined;
      if (!own) continue;
      const entries: Array<[string, unknown]> = Object.entries(formBindings!).filter(([name]) => name !== k);
      if (own.formItemId) entries.push([k, { formItemId: own.formItemId }]);
      formBindings = Object.fromEntries(entries);
    }
  }
  const out = formBindings === undefined ? rest : { ...rest, formBindings };
  return (kept.size > 0 ? { ...out, layerForms: Object.fromEntries(kept) } : out) as unknown as T;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who turned a map layer's "Editable in field deployments" switch on. The server writes it on the layer
 * entry (`layers[].editableSetBy`); whatever a client sends for it is discarded. A collection that lends
 * the owner's right on a layer only lends it while this person and the owner can both edit the layer.
 */
export const EDITABLE_SET_BY = 'editableSetBy';

type Data = Record<string, unknown>;

function asData(v: unknown): Data {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Data) : {};
}

function dataLayerSource(layer: Data): { itemId: string; layerKey: string } | null {
  const src = asData(layer.source);
  if (src.kind !== 'data-layer' || typeof src.itemId !== 'string') return null;
  return { itemId: src.itemId, layerKey: typeof src.layerKey === 'string' ? src.layerKey : '' };
}

/** A layer's switch counts only when it is stored as true: a missing key is not a tick. */
export function layerTicked(layer: unknown): boolean {
  return asData(asData(layer).interactions).editingEnabled === true;
}

/** The person recorded as having ticked the layer, or null. */
export function editableSetBy(layer: unknown): string | null {
  const v = asData(layer)[EDITABLE_SET_BY];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * The map data to store when `editorId` saves `next` over `prev` (null on create).
 *
 * Every layer entry first loses what the client sent for the stamp. A data layer entry whose switch is on then
 * keeps what the stored map had for it (a name, or none), as long as it was on there already and still draws
 * the same layer. Any other ticked entry (a new one, one that was off, or one that now draws another layer) is
 * stamped with `editorId`. An entry whose switch is off has no stamp.
 */
export function stampEditableSetBy(prev: unknown, next: unknown, editorId: string): unknown {
  const data = asData(next);
  if (!Array.isArray(data.layers)) return next;
  const before = new Map<string, Data>();
  for (const l of Array.isArray(asData(prev).layers) ? (asData(prev).layers as unknown[]) : []) {
    const layer = asData(l);
    if (typeof layer.id === 'string') before.set(layer.id, layer);
  }
  const layers = (data.layers as unknown[]).map((l) => {
    const { [EDITABLE_SET_BY]: _client, ...rest } = asData(l);
    const src = dataLayerSource(rest);
    if (!src || !layerTicked(rest)) return rest;
    const was = typeof rest.id === 'string' ? before.get(rest.id) : undefined;
    const wasSrc = was ? dataLayerSource(was) : null;
    const sameLayer = !!wasSrc && wasSrc.itemId === src.itemId && wasSrc.layerKey === src.layerKey;
    // A tick that is already stored stays as it is, with or without a name: a tick made before the
    // record existed is not credited to whoever saves the map next.
    if (was && sameLayer && layerTicked(was)) {
      const kept = editableSetBy(was);
      return kept ? { ...rest, [EDITABLE_SET_BY]: kept } : rest;
    }
    return { ...rest, [EDITABLE_SET_BY]: editorId };
  });
  return { ...data, layers };
}

/** The map data with the stamp removed from every layer entry (for a copy that leaves this install). */
export function withoutEditableSetBy(mapData: unknown): unknown {
  const data = asData(mapData);
  if (!Array.isArray(data.layers)) return mapData;
  return {
    ...data,
    layers: (data.layers as unknown[]).map((l) => {
      const { [EDITABLE_SET_BY]: _drop, ...rest } = asData(l);
      return rest;
    }),
  };
}

/**
 * What each data layer a map draws says about the switch, keyed by `itemId|layerKey`. A layer drawn twice is
 * ticked when any entry of it is, and carries the first name found on a ticked entry.
 */
export function mapLayerTicks(mapData: unknown): Map<string, { ticked: boolean; setBy: string | null }> {
  const out = new Map<string, { ticked: boolean; setBy: string | null }>();
  const layers = asData(mapData).layers;
  for (const l of Array.isArray(layers) ? layers : []) {
    const src = dataLayerSource(asData(l));
    if (!src) continue;
    const ref = `${src.itemId}|${src.layerKey}`;
    const prev = out.get(ref) ?? { ticked: false, setBy: null };
    const ticked = layerTicked(l);
    out.set(ref, { ticked: prev.ticked || ticked, setBy: prev.setBy ?? (ticked ? editableSetBy(l) : null) });
  }
  return out;
}

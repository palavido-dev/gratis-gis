// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who last set what a data collection lets collectors do.
 *
 * A write through a collection borrows the owner's right to edit the
 * layer. That is only sound when the person who chose the targets and
 * the collector access could edit those layers themselves. Ownership can
 * change hands, and a Manage share can change the settings, so the
 * server records who last changed them (`data.collectorAccessSetBy`) and
 * the grant is checked against that person too. The field is server
 * state: whatever a client sends for it is discarded.
 */
export const COLLECTOR_ACCESS_SET_BY = 'collectorAccessSetBy';

type Data = Record<string, unknown>;

function asData(v: unknown): Data {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Data) : {};
}

/**
 * Server-owned marker on a data collection created after layers carry the map's "Editable in field
 * deployments" switch: `'map'` means a collection lends the owner's right only on layers the map marks
 * editable. A collection without it keeps the rule it had (the layers recorded when its settings were saved).
 * Whatever a client sends for it is discarded.
 */
export const LAYER_MARKS = 'layerMarks';

/** Whether the collection lends only on layers its map marks editable. */
export function collectionUsesLayerMarks(data: unknown): boolean {
  return asData(data)[LAYER_MARKS] === 'map';
}

const GRANT_KEYS = ['collectorAccess', 'targets', 'mapId'] as const;

/** JSON text with object keys in sorted order, so stored key order never counts as a change. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Data;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

function sameGrantSettings(a: Data, b: Data): boolean {
  return GRANT_KEYS.every((k) => canonicalJson(a[k] ?? null) === canonicalJson(b[k] ?? null));
}

/** The person recorded as having set the grant settings, or null when none is. */
export function collectorAccessSetBy(data: unknown): string | null {
  const v = asData(data)[COLLECTOR_ACCESS_SET_BY];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Name of the field a save carries to confirm a change of collector settings someone else chose. Never stored. */
export const CONFIRM_COLLECTOR_ACCESS = 'confirmCollectorAccess';

/**
 * Name of the field a settings save carries with the map layers (`itemId|layerKey`) the owner was shown
 * as waiting. Never stored. It approves those layers when the owner saves; without it an owner's save
 * leaves every waiting layer waiting.
 */
export const COLLECTOR_LAYERS_SHOWN = 'collectorLayersShown';

/**
 * The layers a save says the owner was shown: from `confirmCollectorAccess: { layers }` and from
 * `collectorLayersShown`. Undefined when the save carries neither (a bare `confirmCollectorAccess: true`
 * names no layers, so it gives an empty list).
 */
export function confirmedCollectorLayers(data: unknown): string[] | undefined {
  const d = asData(data);
  const c = d[CONFIRM_COLLECTOR_ACCESS];
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  const fromConfirm = c === true ? [] : strings(asData(c).layers);
  const fromShown = strings(d[COLLECTOR_LAYERS_SHOWN]);
  if (!fromConfirm && !fromShown) return undefined;
  return [...new Set([...(fromConfirm ?? []), ...(fromShown ?? [])])];
}

/** Whether a save confirms the settings someone else chose (the confirm field, in either form). */
function confirmsSettings(data: unknown): boolean {
  const c = asData(data)[CONFIRM_COLLECTOR_ACCESS];
  return c === true || Array.isArray(asData(c).layers);
}

/** Thrown when the owner changes collector settings that someone else chose, without confirming. */
export class CollectorSettingsConfirmRequired extends Error {
  constructor() {
    super(
      'These collector settings were chosen by someone else. Check them, then confirm to change them.',
    );
  }
}

/**
 * The collection data to store after `editorId` writes `nextData` over
 * `prevData` (`prevData` null on create).
 *
 * - On create the creator is the setter.
 * - Someone other than the owner who changes the access, the targets or the
 *   map choice becomes the setter; if they change none of them the previous
 *   setter stays.
 * - The owner, when the settings were chosen by someone else (a previous owner or a
 *   co-manager): a save that changes none of the three keeps the previous setter, and a
 *   save that changes one needs `confirmCollectorAccess: true`, without which it is
 *   refused. With `confirmCollectorAccess: true` the owner becomes the setter, whether or
 *   not anything changed (the owner looked the settings over and approves them as they are).
 * - The owner otherwise is the setter.
 *
 * `confirmCollectorAccess` is `true` or `{ layers }` (see confirmedCollectorLayers). It is removed here.
 */
export function stampCollectorAccessProvenance(input: {
  ownerId: string;
  editorId: string;
  prevData: unknown;
  nextData: unknown;
}): Data {
  const prev = asData(input.prevData);
  const next: Data = { ...asData(input.nextData) };
  delete next[COLLECTOR_ACCESS_SET_BY];
  // The marker is set on create and carried on every later save, never taken from the client.
  delete next[LAYER_MARKS];
  if (input.prevData === null) next[LAYER_MARKS] = 'map';
  else if (collectionUsesLayerMarks(prev)) next[LAYER_MARKS] = 'map';
  const confirmed = confirmsSettings(next);
  delete next[CONFIRM_COLLECTOR_ACCESS];
  delete next[COLLECTOR_LAYERS_SHOWN];
  if (input.prevData === null) {
    next[COLLECTOR_ACCESS_SET_BY] = input.editorId;
    return next;
  }
  const was = collectorAccessSetBy(prev);
  const changed = !sameGrantSettings(prev, next);
  if (input.editorId === input.ownerId) {
    if (was && was !== input.ownerId && !confirmed) {
      if (!changed) {
        next[COLLECTOR_ACCESS_SET_BY] = was;
        return next;
      }
      throw new CollectorSettingsConfirmRequired();
    }
    next[COLLECTOR_ACCESS_SET_BY] = input.editorId;
    return next;
  }
  if (changed) next[COLLECTOR_ACCESS_SET_BY] = input.editorId;
  else if (was) next[COLLECTOR_ACCESS_SET_BY] = was;
  return next;
}

/**
 * The data to store when a collection changes hands. A collection with
 * no record is credited to the previous owner, so the new owner does not
 * inherit settings the previous owner could not have backed.
 */
export function collectorAccessOnReassign(data: unknown, prevOwnerId: string): Data {
  const d = { ...asData(data) };
  if (!collectorAccessSetBy(d)) d[COLLECTOR_ACCESS_SET_BY] = prevOwnerId;
  return d;
}

/**
 * The data layer sublayers a collection's map drew when its settings were
 * last saved (`data.collectorMapLayers`, server state). A map is a separate item
 * that other people may edit, so a layer added to it later is not
 * something the collection's setter chose to open to collectors.
 */
export const COLLECTOR_MAP_LAYERS = 'collectorMapLayers';

/** One reference to a sublayer: the data layer item id and the layer key ("" for the default). */
export function mapLayerRef(itemId: string, layerKey: string | undefined): string {
  return `${itemId}|${layerKey ?? ''}`;
}

/** The (item, sublayer) references a map's layer list draws, sorted. */
export function mapDataLayerRefs(mapData: unknown): string[] {
  const layers = asData(mapData).layers;
  const refs = new Set<string>();
  for (const l of Array.isArray(layers) ? layers : []) {
    const src = asData(asData(l).source);
    if (src.kind === 'data-layer' && typeof src.itemId === 'string') {
      refs.add(mapLayerRef(src.itemId, typeof src.layerKey === 'string' ? src.layerKey : undefined));
    }
  }
  return [...refs].sort();
}

/** The recorded sublayer references, or null when none were recorded (older collections). */
export function collectorMapLayers(data: unknown): string[] | null {
  const v = asData(data)[COLLECTOR_MAP_LAYERS];
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

/**
 * The collection data to store with the map's layers recorded. Anything a
 * client sent for the field is discarded. A collection with no map keeps
 * no record. Settings saved by someone who did not change the map choice
 * still refresh the record, because they saved with the map as it is.
 */
export function stampCollectorMapLayers(nextData: unknown, mapData: unknown | null): Data {
  const next: Data = { ...asData(nextData) };
  delete next[COLLECTOR_MAP_LAYERS];
  if (typeof next.mapId === 'string' && next.mapId.length > 0 && mapData !== null) {
    next[COLLECTOR_MAP_LAYERS] = mapDataLayerRefs(mapData);
  }
  return next;
}

/**
 * The collection data to store, with the map's layers recorded, when `editorId`
 * saves `nextData` over `prevData` (an existing collection).
 *
 * The owner's save records the layers the owner was shown (`confirmedLayers`) together
 * with the ones already approved, and leaves every other layer waiting; without a list
 * nothing waiting is approved. When the settings still name someone else as the person who
 * chose them (the owner has not confirmed them yet) it is treated like another person's save. Another
 * person's save that leaves the access, the targets and the map choice as they were
 * keeps what the owner already approved: layers still on the map stay
 * recorded, layers no longer on it are dropped, and layers new on it are not
 * added until the owner saves. A collection with no record yet, or a save
 * that changes the access, the targets or the map choice, records the whole
 * map as now (and the provenance stamp makes the saver the setter).
 */
export function stampCollectorMapLayersOnSave(input: {
  ownerId: string;
  editorId: string;
  prevData: unknown;
  nextData: unknown;
  mapData: unknown | null;
  /** The layers the owner was shown when confirming (see confirmedCollectorLayers), when the save confirms. */
  confirmedLayers?: string[] | undefined;
}): Data {
  const whole = stampCollectorMapLayers(input.nextData, input.mapData);
  const prev = asData(input.prevData);
  const recorded = collectorMapLayers(prev);
  const rebuilt = collectorMapLayers(whole);
  const isOwner = input.editorId === input.ownerId;
  // An owner's save that kept someone else as the setter has not confirmed the settings.
  const setBy = collectorAccessSetBy(input.nextData);
  const ownerKeepsOthers = isOwner && setBy !== null && setBy !== input.ownerId;
  const onMap = new Set(rebuilt ?? []);
  if (isOwner && !ownerKeepsOthers) {
    if (!rebuilt) return whole;
    // The owner named the layers they were shown: those and the ones already approved are recorded, and
    // a layer that came to the map after that keeps waiting.
    if (input.confirmedLayers) {
      const allowed = new Set([...(recorded ?? []), ...input.confirmedLayers]);
      return { ...whole, [COLLECTOR_MAP_LAYERS]: rebuilt.filter((ref) => allowed.has(ref)).sort() };
    }
    // No list: nothing waiting is approved. A map the collection did not have before is the owner's choice now.
    const sameMap = (prev.mapId ?? null) === (asData(input.nextData).mapId ?? null);
    if (!sameMap) return whole;
    if (recorded) return { ...whole, [COLLECTOR_MAP_LAYERS]: recorded.filter((ref) => onMap.has(ref)).sort() };
    if (typeof prev.mapId !== 'string' || prev.mapId.length === 0) return whole;
    const off = { ...whole };
    delete off[COLLECTOR_MAP_LAYERS];
    return off;
  }
  // No record yet: recording the whole map turns collecting on, on the saver's own rights. An owner
  // who has not confirmed settings someone else chose does not turn it on: it stays off until they do.
  if (!recorded && rebuilt) {
    if (!ownerKeepsOthers) return { ...whole, [COLLECTOR_ACCESS_SET_BY]: input.editorId };
    const off = { ...whole };
    delete off[COLLECTOR_MAP_LAYERS];
    return off;
  }
  if (!recorded || !rebuilt || !sameGrantSettings(prev, whole)) return whole;
  return { ...whole, [COLLECTOR_MAP_LAYERS]: recorded.filter((ref) => onMap.has(ref)).sort() };
}

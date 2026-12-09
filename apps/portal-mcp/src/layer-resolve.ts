// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Finding the layer a query tool means.
 *
 * A data_layer item holds one or more layers. The query routes need the
 * layer key, and the schema (field names and types) is what lets a tool
 * give an error that helps ("fields are: ...") before a round trip is
 * spent. Both come from one `GET /api/items/:id`.
 */
import type { PortalClient } from './portal-client.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export interface LayerField {
  name: string;
  label?: string;
  type?: string;
  nullable?: boolean;
  domain?: unknown;
  storage?: unknown;
  searchable?: boolean;
}

export interface LayerInfo {
  id: string;
  label?: string;
  name?: string;
  geometryType?: string | null;
  fields: LayerField[];
  editingEnabled?: boolean;
  attachmentsEnabled?: boolean;
  parentLayerId?: string;
  parentFkColumn?: string;
  recordName?: string;
  featureCount?: number;
  bbox?: unknown;
  updatedAt?: string;
}

export interface ResolvedLayer {
  itemId: string;
  item: Rec;
  layer: LayerInfo;
  /** Every layer in the item, for "other layers" hints. */
  layers: LayerInfo[];
  /** A table layer has no geometry. */
  isTable: boolean;
}

/** Columns every row carries besides its own fields (see features-page). */
export const SYNTHETIC_COLUMNS = [
  '_global_id',
  '_created_by',
  '_created_at',
  '_edited_by',
  '_edited_at',
] as const;

/** Columns tools drop from rows unless a caller asks for them by name. */
export const AUDIT_COLUMNS: ReadonlySet<string> = new Set([
  '_created_by',
  '_created_at',
  '_edited_by',
  '_edited_at',
]);

function toLayerInfo(raw: unknown): LayerInfo | undefined {
  if (!isRec(raw) || typeof raw.id !== 'string') return undefined;
  const fields = Array.isArray(raw.fields)
    ? raw.fields.filter(isRec).filter((f) => typeof f.name === 'string')
    : [];
  return { ...(raw as unknown as LayerInfo), fields: fields as unknown as LayerField[] };
}

/** "name (Label), name2" for an error that has to say what exists. */
export function listLayerKeys(layers: readonly LayerInfo[]): string {
  return layers
    .map((l) => (l.label && l.label !== l.id ? `${l.id} (${l.label})` : l.id))
    .join(', ');
}

/** The field names of a layer, for errors. Capped so a wide layer stays short. */
export function listFieldNames(layer: LayerInfo, max = 60): string {
  const names = layer.fields.map((f) => f.name);
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown}, and ${names.length - max} more` : shown;
}

/**
 * Fetch the item and pick the layer. Throws an Error whose message says
 * what to do next, because the model reads it and tries again.
 */
export async function resolveLayer(
  portal: PortalClient,
  itemId: string,
  layerKey: string | undefined,
): Promise<ResolvedLayer> {
  const item = await portal.get(`/api/items/${itemId}`);
  if (!isRec(item)) throw new Error(`Item ${itemId} came back in an unexpected shape.`);
  if (item.type !== 'data_layer') {
    throw new Error(
      `Item ${itemId} is a ${String(item.type)}, not a data_layer. ` +
        (item.type === 'map'
          ? 'Use describe_map to see which data layers the map draws, then query those.'
          : 'Use list_items with type "data_layer" to find the layer.'),
    );
  }
  const data = isRec(item.data) ? item.data : {};
  const layers = Array.isArray(data.layers)
    ? data.layers.map(toLayerInfo).filter((l): l is LayerInfo => !!l)
    : [];
  if (layers.length === 0) {
    throw new Error(
      `Item ${itemId} is a legacy single-table layer that the query tools do not cover. ` +
        'Use read_layer_features for its rows.',
    );
  }
  let layer: LayerInfo | undefined;
  if (layerKey !== undefined) {
    layer =
      layers.find((l) => l.id === layerKey) ??
      layers.find((l) => l.name === layerKey) ??
      layers.find((l) => (l.label ?? '').toLowerCase() === layerKey.toLowerCase());
    if (!layer) {
      throw new Error(
        `Item ${itemId} has no layer "${layerKey}". Its layers are: ${listLayerKeys(layers)}.`,
      );
    }
  } else if (layers.length === 1) {
    layer = layers[0]!;
  } else {
    throw new Error(
      `Item ${itemId} has ${layers.length} layers, so layerKey is required. Its layers are: ${listLayerKeys(layers)}.`,
    );
  }
  return {
    itemId,
    item,
    layer,
    layers,
    isTable: layer.geometryType === null || layer.geometryType === undefined,
  };
}

/** Path prefix of the per-layer routes. */
export function layerPath(r: Pick<ResolvedLayer, 'itemId' | 'layer'>): string {
  return `/api/items/${r.itemId}/layers/${encodeURIComponent(r.layer.id)}`;
}

/** The item's page in the portal, or undefined when the web address is unknown. */
export function itemUrl(portal: PortalClient, itemId: string): Promise<string | undefined> {
  return portal.webUrl(`/items/${itemId}`);
}

// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A short, model-sized description of an item's `data` blob.
 *
 * `GET /api/items/:id` returns the whole type-specific blob, which for
 * a map or web app can run to hundreds of kilobytes. An agent asking
 * "what is this item" needs the outline, not the blob; the full thing
 * stays one argument away.
 */

/** Largest `data` (as compact JSON) get_item returns with include=full. */
export const FULL_DATA_MAX_CHARS = 60_000;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function layerOutline(layers: unknown[]): unknown[] {
  return layers.filter(isRec).map((l) => ({
    layerKey: l.id,
    label: l.label,
    geometryType: l.geometryType ?? null,
    fieldCount: Array.isArray(l.fields) ? l.fields.length : 0,
    featureCount: typeof l.featureCount === 'number' ? l.featureCount : undefined,
    parentLayerId: l.parentLayerId,
  }));
}

/** Outline of `data` for the item's type. Never throws on odd shapes. */
export function summarizeItemData(type: unknown, data: unknown): unknown {
  if (!isRec(data)) return null;
  if (type === 'data_layer' && Array.isArray(data.layers)) {
    return {
      layers: layerOutline(data.layers),
      note: 'Call describe_layer for fields, pick lists and extent.',
    };
  }
  if (type === 'map' && Array.isArray(data.layers)) {
    return {
      layerCount: data.layers.length,
      layers: data.layers.filter(isRec).map((l) => ({
        id: l.id,
        title: l.title,
        visible: l.visible,
      })),
      note: 'Call describe_map for sources, filters and extent.',
    };
  }
  if (type === 'pick_list' && Array.isArray(data.entries)) {
    return { entryCount: data.entries.length, sample: data.entries.slice(0, 20) };
  }
  return {
    keys: Object.keys(data).slice(0, 40),
    approxChars: JSON.stringify(data).length,
  };
}

/**
 * Shape the item for get_item. `summary` replaces `data` with an
 * outline; `full` keeps it unless it is over the cap, in which case
 * it is replaced with the outline plus a note saying so.
 */
export function shapeItem(
  item: unknown,
  include: 'summary' | 'full',
): unknown {
  if (!isRec(item)) return item;
  const { data, ...rest } = item;
  if (data === undefined) return item;
  if (include === 'summary') {
    return { ...rest, dataSummary: summarizeItemData(item.type, data) };
  }
  const size = JSON.stringify(data).length;
  if (size <= FULL_DATA_MAX_CHARS) return item;
  return {
    ...rest,
    dataSummary: summarizeItemData(item.type, data),
    dataTrimmed:
      `The full data blob is ${size} characters, over the ${FULL_DATA_MAX_CHARS} limit, ` +
      'so only the outline is shown. Use describe_layer, describe_map or a query tool for the part you need.',
  };
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { formatCollectionId, parseCollectionId, type ParsedCollectionId } from '../public/ogc/collection-id.js';

/**
 * Layer names across WMS (LAYERS), WMTS (Layer) and WFS (typeNames).
 *
 * A collection id starts with a UUID, which can begin with a digit, and
 * an XML element name cannot. WFS output names a feature type as an
 * element, so the public name is `gg:L<itemId>__<layerKey>`, valid in
 * every service. The plain collection id is accepted on input too.
 */
export const OGC_NAME_PREFIX = 'gg';
export const OGC_NAMESPACE_URI = 'https://gratisgis.org/ogc';

export function ogcLayerName(itemId: string, layerKey: string | null): string {
  return `${OGC_NAME_PREFIX}:L${formatCollectionId(itemId, layerKey)}`;
}

/** The local part used as an XML element name, without the prefix. */
export function ogcLocalName(itemId: string, layerKey: string | null): string {
  return `L${formatCollectionId(itemId, layerKey)}`;
}

/** Read a layer name sent by a client; null when it is not one of ours. */
export function parseOgcLayerName(name: string): ParsedCollectionId | null {
  let n = name.trim();
  if (n.startsWith(`${OGC_NAME_PREFIX}:`)) n = n.slice(OGC_NAME_PREFIX.length + 1);
  if (n.startsWith('L') && n.length > 1 && /^L[0-9a-f]{8}-/i.test(n)) n = n.slice(1);
  return parseCollectionId(n);
}

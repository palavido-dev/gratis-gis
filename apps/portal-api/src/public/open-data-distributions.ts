// SPDX-License-Identifier: AGPL-3.0-or-later
import { layerDefs } from '../org-export/export-builder.js';
import { OPEN_DOWNLOAD_FORMATS } from './open-download-core.js';

const MEDIA_TYPE: Record<string, string> = {
  geojson: 'application/geo+json',
  csv: 'text/csv',
  shapefile: 'application/zip',
  gdb: 'application/zip',
};

const TITLE: Record<string, string> = {
  geojson: 'GeoJSON',
  csv: 'CSV',
  shapefile: 'Shapefile (zip)',
  gdb: 'File Geodatabase (zip)',
};

/**
 * The DCAT `distribution` entries for an open data layer: one download
 * per layer and format, plus the OGC API Features collection. A table of
 * an item with a public geographic limit is left out, as on the page.
 */
export function openDataDistributions(
  item: { id: string; data: unknown; publicGeoBoundaryId: string | null },
  base: string,
): Array<Record<string, string>> {
  const defs = layerDefs(item.data);
  const clipped = Boolean(item.publicGeoBoundaryId);
  const out: Array<Record<string, string>> = [];
  for (const l of defs) {
    const collection = defs.length === 1 ? item.id : `${item.id}__${l.id}`;
    const suffix = defs.length === 1 ? '' : ` (${l.name})`;
    if (!(clipped && l.geometryType === null)) {
      for (const f of OPEN_DOWNLOAD_FORMATS) {
        out.push({
          '@type': 'dcat:Distribution',
          title: `${TITLE[f]}${suffix}`,
          format: f,
          mediaType: MEDIA_TYPE[f]!,
          downloadURL: `${base}/api/public/open/items/${item.id}/layers/${encodeURIComponent(l.id)}/download?format=${f}`,
        });
      }
    }
    out.push({
      '@type': 'dcat:Distribution',
      title: `OGC API Features${suffix}`,
      mediaType: 'application/geo+json',
      accessURL: `${base}/api/public/ogc/collections/${collection}`,
    });
  }
  return out;
}

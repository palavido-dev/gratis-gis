// SPDX-License-Identifier: AGPL-3.0-or-later
import { withMapDataDefaults } from '@gratis-gis/shared-types';

/**
 * A map item as a client should read it: every layer carries the
 * settings blocks the readers use without checking (`interactions`,
 * `labels`, `popup`, `search`, `scale`, `access`, `filter`).
 *
 * Applied only where an item is sent to a reader (`getForReader` and the
 * public read), never inside `ItemsService.get`, which update, copy and
 * the other internal callers build on and which returns the data as it
 * was stored. `style`, `renderer` and `title` are left as stored: the
 * phones and the QGIS plugin read a missing one as "use the plain
 * palette" or "use the dataset's label", so filling them here would
 * change how those clients draw the map.
 */
export function withMapDefaultsForReader<T extends { type: string; data: unknown }>(row: T): T {
  return row.type === 'map' ? { ...row, data: withMapDataDefaults(row.data) } : row;
}

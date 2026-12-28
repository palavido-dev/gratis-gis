// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Should the row count say "155 of 188"? Only when the table is limited to the
 * map area, the whole-layer count is known, the list was not cut off, and the
 * layer really holds more than the table shows.
 */
export function showLayerTotal(args: {
  serverMode: boolean;
  extentOnly: boolean;
  layerTotal: number | null;
  truncated: boolean;
  shown: number;
}): boolean {
  return (
    args.serverMode &&
    args.extentOnly &&
    args.layerTotal !== null &&
    !args.truncated &&
    args.layerTotal > args.shown
  );
}

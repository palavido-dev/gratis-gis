// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEFAULT_MAP } from '@gratis-gis/shared-types';

/**
 * Whether adding a layer should move the camera to it. Only the first
 * layer on a map nobody has touched: no layers yet, no default-extent
 * boundary, the camera still on the default view, nobody has panned,
 * and it has not already happened.
 */
export function shouldZoomToFirstLayer(args: {
  alreadyDone: boolean;
  userMoved: boolean;
  map: {
    layers: readonly unknown[];
    defaultExtentBoundaryId?: string | undefined;
    center: readonly [number, number];
    zoom: number;
  };
}): boolean {
  const { alreadyDone, userMoved, map } = args;
  if (alreadyDone || userMoved) return false;
  if (map.layers.length > 0) return false;
  if (map.defaultExtentBoundaryId) return false;
  return (
    map.center[0] === DEFAULT_MAP.center[0] &&
    map.center[1] === DEFAULT_MAP.center[1] &&
    map.zoom === DEFAULT_MAP.zoom
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEFAULT_MAP } from '@gratis-gis/shared-types';

/**
 * Whether adding a layer should move the camera to it. Only on a map
 * nobody has touched: it was opened with no layers, has no
 * default-extent boundary, the camera is still on the default view,
 * nobody has panned, and a zoom has not already happened. A layer that
 * could not be zoomed to (empty, lookup failed) leaves the chance for
 * the next one.
 */
export function shouldZoomToFirstLayer(args: {
  alreadyDone: boolean;
  userMoved: boolean;
  openedWithLayers: boolean;
  map: {
    defaultExtentBoundaryId?: string | undefined;
    center: readonly [number, number];
    zoom: number;
  };
}): boolean {
  const { alreadyDone, userMoved, openedWithLayers, map } = args;
  if (alreadyDone || userMoved) return false;
  if (openedWithLayers) return false;
  if (map.defaultExtentBoundaryId) return false;
  return (
    map.center[0] === DEFAULT_MAP.center[0] &&
    map.center[1] === DEFAULT_MAP.center[1] &&
    map.zoom === DEFAULT_MAP.zoom
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEFAULT_MAP } from '@gratis-gis/shared-types';

/** Degrees of longitude or latitude. */
export const CENTER_TOLERANCE = 0.05;
export const ZOOM_TOLERANCE = 0.25;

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
  // MapLibre hands the camera back slightly changed (rounding, and its
  // limits on a tall or very wide window), so compare within a
  // tolerance rather than exactly.
  return (
    Math.abs(map.center[0] - DEFAULT_MAP.center[0]) <= CENTER_TOLERANCE &&
    Math.abs(map.center[1] - DEFAULT_MAP.center[1]) <= CENTER_TOLERANCE &&
    Math.abs(map.zoom - DEFAULT_MAP.zoom) <= ZOOM_TOLERANCE
  );
}

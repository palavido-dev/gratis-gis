// SPDX-License-Identifier: AGPL-3.0-or-later
// Where a network's map first looks. The extent arrives from an async fetch, usually after the map is built, so the
// first view cannot be chosen when the map is created. The map is fitted once, on whichever of "the extent arrived"
// and "the map has loaded" comes last, and never again after the person has moved it.

export type Extent = readonly [number, number, number, number];

export interface InitialFit {
  /** The extent arrived (or changed). Ignored once the map has been fitted or moved by the person. */
  setExtent: (extent: Extent | null) => void;
  /** The map's style and layers are ready. */
  mapLoaded: () => void;
  /** The person panned, zoomed or rotated the map. The view is theirs from now on. */
  userMoved: () => void;
}

export function createInitialFit(fit: (extent: Extent) => void): InitialFit {
  let extent: Extent | null = null;
  let loaded = false;
  let done = false;
  const tryFit = () => {
    if (done || !loaded || !extent) return;
    done = true;
    fit(extent);
  };
  return {
    setExtent(next) {
      extent = next;
      tryFit();
    },
    mapLoaded() {
      loaded = true;
      tryFit();
    },
    userMoved() {
      done = true;
    },
  };
}

/**
 * Where the pipes are. The stored extent of a data layer is usually null (v3 layers are drawn from tiles and many never had
 * one written), so when there is none the server is asked for the real extent of the pipes, as "Zoom to extent" does.
 * Null when neither knows, and the map then stays where it is.
 */
export async function resolvePipesExtent(
  stored: Extent | null,
  load: () => Promise<Extent | null>,
): Promise<Extent | null> {
  if (stored) return stored;
  try {
    return await load();
  } catch {
    return null;
  }
}

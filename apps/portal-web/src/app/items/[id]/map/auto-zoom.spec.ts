// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEFAULT_MAP } from '@gratis-gis/shared-types';
import { shouldZoomToFirstLayer } from './auto-zoom';

const fresh = {
  center: DEFAULT_MAP.center as [number, number],
  zoom: DEFAULT_MAP.zoom,
};
const base = { alreadyDone: false, userMoved: false, openedWithLayers: false, map: fresh };

describe('shouldZoomToFirstLayer', () => {
  it('zooms for the first layer on an untouched map', () => {
    expect(shouldZoomToFirstLayer(base)).toBe(true);
  });
  it('never on a map that was opened with layers', () => {
    expect(shouldZoomToFirstLayer({ ...base, openedWithLayers: true })).toBe(false);
  });
  it('still offers the zoom after an earlier layer could not be zoomed to', () => {
    // alreadyDone is only set by a zoom that happened, so a second
    // layer on the same untouched map qualifies.
    expect(shouldZoomToFirstLayer(base)).toBe(true);
  });
  it('never when it already happened or the person panned', () => {
    expect(shouldZoomToFirstLayer({ ...base, alreadyDone: true })).toBe(false);
    expect(shouldZoomToFirstLayer({ ...base, userMoved: true })).toBe(false);
  });
  it('never over a saved view or a default-extent boundary', () => {
    expect(shouldZoomToFirstLayer({ ...base, map: { ...fresh, zoom: fresh.zoom + 3 } })).toBe(false);
    expect(shouldZoomToFirstLayer({ ...base, map: { ...fresh, center: [1, 2] } })).toBe(false);
    expect(shouldZoomToFirstLayer({ ...base, map: { ...fresh, defaultExtentBoundaryId: 'b' } })).toBe(false);
  });
  it('reads the live camera: a search result then a second layer does not zoom away', () => {
    // First layer was empty (no zoom). The person then searched and the
    // camera flew to a result; the map state still holds the default
    // view. The rule is fed the live camera, which has moved.
    const live = { ...fresh, center: [-122.4, 37.8] as [number, number], zoom: 15 };
    expect(shouldZoomToFirstLayer({ ...base, map: live })).toBe(false);
  });
  it('tolerates the small rounding MapLibre gives back', () => {
    const near = { ...fresh, center: [fresh.center[0] + 0.001, fresh.center[1] - 0.001] as [number, number], zoom: fresh.zoom + 0.01 };
    expect(shouldZoomToFirstLayer({ ...base, map: near })).toBe(true);
  });
});

import { DEFAULT_MAP } from '@gratis-gis/shared-types';
import { shouldZoomToFirstLayer } from './auto-zoom';

const fresh = {
  layers: [] as unknown[],
  center: DEFAULT_MAP.center as [number, number],
  zoom: DEFAULT_MAP.zoom,
};
const base = { alreadyDone: false, userMoved: false, map: fresh };

describe('shouldZoomToFirstLayer', () => {
  it('zooms for the first layer on an untouched map', () => {
    expect(shouldZoomToFirstLayer(base)).toBe(true);
  });
  it('never for a later layer', () => {
    expect(shouldZoomToFirstLayer({ ...base, map: { ...fresh, layers: [{}] } })).toBe(false);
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
});

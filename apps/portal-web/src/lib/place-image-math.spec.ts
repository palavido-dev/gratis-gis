// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  fitWithin,
  fitWithinArea,
  CANVAS_MAX_PIXELS,
  screenToPicture,
  titleFromFileName,
  viewPlacement,
  zoomAround,
  type Pin,
} from './place-image-math';

describe('fitWithin', () => {
  it('leaves small pictures alone and shrinks big ones keeping shape', () => {
    expect(fitWithin({ w: 800, h: 600 }, 2048)).toEqual({ w: 800, h: 600 });
    expect(fitWithin({ w: 16000, h: 8000 }, 8000)).toEqual({ w: 8000, h: 4000 });
  });
});

describe('fitWithinArea', () => {
  it('keeps a 24 MP phone photo inside the canvas area limit', () => {
    const out = fitWithinArea({ w: 6000, h: 4000 }, 8000, CANVAS_MAX_PIXELS);
    expect(out.w * out.h).toBeLessThanOrEqual(CANVAS_MAX_PIXELS);
    expect(Math.abs(out.w / out.h - 1.5)).toBeLessThan(0.01);
  });
  it('leaves a picture under both limits alone', () => {
    expect(fitWithinArea({ w: 4000, h: 3000 }, 8000, CANVAS_MAX_PIXELS)).toEqual({ w: 4000, h: 3000 });
  });
});

describe('titleFromFileName', () => {
  it('drops the extension and tidies underscores', () => {
    expect(titleFromFileName('old_county_map.PNG')).toBe('old county map');
    expect(titleFromFileName('.png')).toBe('Placed image');
  });
});

describe('viewPlacement', () => {
  const pin = (id: number, px: number, py: number, lng: number, lat: number): Pin => ({
    id,
    px,
    py,
    lng,
    lat,
  });

  it('asks for more pins until there are two', () => {
    expect(viewPlacement([], { w: 100, h: 100 })).toEqual({ state: 'need-more', have: 0 });
    expect(viewPlacement([pin(1, 0, 0, 1, 1)], { w: 100, h: 100 })).toEqual({
      state: 'need-more',
      have: 1,
    });
  });

  it('explains pins on the same spot', () => {
    const v = viewPlacement([pin(1, 5, 5, 1, 1), pin(2, 5, 5, 1, 1)], { w: 100, h: 100 });
    expect(v.state).toBe('unusable');
  });

  it('gives corners once two pins are down', () => {
    const v = viewPlacement(
      [pin(1, 0, 0, 10, 11), pin(2, 1000, 1000, 11, 10)],
      { w: 1000, h: 1000 },
    );
    expect(v.state).toBe('ready');
    if (v.state === 'ready') {
      expect(v.offPin).toBeNull();
      expect(v.corners[0][1]).toBeGreaterThan(v.corners[3][1]);
    }
  });
});

describe('pan and zoom', () => {
  it('maps a screen point back to the picture', () => {
    const p = screenToPicture(250, 160, { left: 50, top: 10 }, { tx: 20, ty: 30, k: 2 });
    expect(p).toEqual({ px: 90, py: 60 });
  });

  it('keeps the point under the cursor fixed when zooming', () => {
    const v0 = { tx: 0, ty: 0, k: 1 };
    const v1 = zoomAround(v0, 2, { x: 100, y: 50 }, { min: 0.1, max: 8 });
    expect(v1.k).toBe(2);
    expect(v1.tx).toBe(-100);
    expect(v1.ty).toBe(-50);
  });

  it('respects the zoom limits', () => {
    expect(zoomAround({ tx: 0, ty: 0, k: 7 }, 4, { x: 0, y: 0 }, { min: 0.1, max: 8 }).k).toBe(8);
  });
});

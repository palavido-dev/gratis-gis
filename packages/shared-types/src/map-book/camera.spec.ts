// SPDX-License-Identifier: AGPL-3.0-or-later
import { pageCamera, PX_PER_INCH } from './camera';
import { scaleForZoom } from './ellipsoid';

describe('pageCamera', () => {
  const frameIn = { w: 10.5, h: 7.05 };

  it('sets the zoom so the scale is true east to west at the page centre', () => {
    const cam = pageCamera({ center: [-78.47, 38.03], bearing: 0, scaleDen: 4800 }, frameIn);
    expect(scaleForZoom(38.03, cam.zoom)).toBeCloseTo(4800, 3);
    expect(cam.frame).toEqual({ w: 10.5 * PX_PER_INCH, h: 7.05 * PX_PER_INCH });
  });

  it('draws a little bigger than the frame and shrinks along north', () => {
    const cam = pageCamera({ center: [-78.47, 38.03], bearing: 0, scaleDen: 4800 }, frameIn);
    expect(cam.canvas.w).toBeGreaterThanOrEqual(cam.frame.w);
    expect(cam.canvas.h).toBeGreaterThan(cam.frame.h);
    expect(cam.canvas.h / cam.frame.h).toBeLessThan(1.02);
    // North is up on an unrotated page, so only the vertical axis shrinks.
    expect(cam.matrix.a).toBeCloseTo(1, 9);
    expect(cam.matrix.d).toBeCloseTo(cam.correction.ratio, 9);
  });

  it('turns the correction with the page', () => {
    const cam = pageCamera({ center: [-100, 45], bearing: 63, scaleDen: 4800 }, frameIn);
    expect(Math.abs(cam.matrix.b)).toBeGreaterThan(0);
    expect(cam.bearing).toBe(63);
  });
});

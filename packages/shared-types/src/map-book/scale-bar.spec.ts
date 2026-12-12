// SPDX-License-Identifier: AGPL-3.0-or-later
import { scaleBar } from './scale-bar';

describe('scaleBar', () => {
  it('draws 400 feet as 1 inch at 1 inch = 400 ft', () => {
    const bar = scaleBar(4800, 'imperial', 2 * 96);
    // 1 inch = 400 ft, so the longest round bar under 2 inches is 500 ft (1.25 inch).
    expect(bar.label).toBe('500 ft');
    expect(bar.widthPx).toBeCloseTo(1.25 * 96, 6);
  });

  it('uses metres on a metric book', () => {
    const bar = scaleBar(25000, 'metric', 2 * 96);
    // 1 cm = 250 m, so 1 inch = 635 m; 1 km is 1.575 inch and the next, 2 km, is too long.
    expect(bar.label).toBe('1,000 m');
    expect(bar.widthPx).toBeCloseTo(1000 / ((25000 * 0.0254) / 96), 6);
  });

  it('switches to miles and kilometres at small scales', () => {
    expect(scaleBar(100000, 'imperial', 192).unit).toBe('mi');
    expect(scaleBar(250000, 'metric', 192).unit).toBe('km');
  });

  it('never exceeds the room it was given', () => {
    for (const den of [1200, 4800, 24000, 100000]) {
      expect(scaleBar(den, 'imperial', 150).widthPx).toBeLessThanOrEqual(150);
    }
  });
});

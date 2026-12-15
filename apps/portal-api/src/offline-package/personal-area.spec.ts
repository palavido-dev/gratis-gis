// SPDX-License-Identifier: AGPL-3.0-or-later
import { clampZoom, isPersonalAreaId, personalAreaId, snapBbox } from './personal-area.js';

describe('personal offline areas', () => {
  it('rounds a box outward to the grid', () => {
    expect(snapBbox([-81.6512, 38.3401, -81.6101, 38.3799])).toEqual([-81.66, 38.34, -81.61, 38.38]);
  });

  it('never shrinks a box and keeps it inside the world', () => {
    const [w, s, e, n] = snapBbox([-179.999, -89.999, 179.999, 89.999]);
    expect(w).toBe(-180);
    expect(s).toBe(-90);
    expect(e).toBe(180);
    expect(n).toBe(90);
  });

  it('gives near-identical boxes the same id and different detail a different one', () => {
    const a = snapBbox([-81.6512, 38.3401, -81.6101, 38.3799]);
    const b = snapBbox([-81.6555, 38.3455, -81.6150, 38.3702]);
    expect(personalAreaId(a, 14)).toBe(personalAreaId(b, 14));
    expect(personalAreaId(a, 14)).not.toBe(personalAreaId(a, 16));
  });

  it('keeps the old id when no imagery level is set, and tells imagery levels apart', () => {
    const a = snapBbox([-81.6512, 38.3401, -81.6101, 38.3799]);
    expect(personalAreaId(a, 14, undefined)).toBe(personalAreaId(a, 14));
    expect(personalAreaId(a, 15, 18)).not.toBe(personalAreaId(a, 15));
    expect(personalAreaId(a, 15, 18)).not.toBe(personalAreaId(a, 15, 17));
  });

  it('is told apart from an owner-drawn (uuid) area', () => {
    expect(isPersonalAreaId(personalAreaId([0, 0, 1, 1], 14))).toBe(true);
    expect(isPersonalAreaId('3f0c2a54-6a53-4f1c-9a1e-0a1f0f6f2a10')).toBe(false);
  });
});

describe('imagery zoom clamp', () => {
  it('keeps the requested level when the source has no known ceiling', () => {
    expect(clampZoom(18, undefined, 0)).toBe(18);
  });
  it('holds a deeper request to the source ceiling', () => {
    expect(clampZoom(18, 16, 0)).toBe(16);
    expect(clampZoom(14, 16, 0)).toBe(14);
  });
  it('never goes below the floor', () => {
    expect(clampZoom(5, 3, 4)).toBe(4);
  });
});

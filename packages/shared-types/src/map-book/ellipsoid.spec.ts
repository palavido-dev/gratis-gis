// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  groundMetersPerCssPx,
  groundPerMercatorMeter,
  metersPerDegreeLat,
  metersPerDegreeLon,
  moveNorth,
  northAxisCorrection,
  northSouthRatio,
  meridianDistance,
  scaleDriftPercent,
  scaleForZoom,
  zoomForScale,
  WGS84_A,
} from './ellipsoid';

const FRAME = { w: 10.5, h: 7.05 };

// Reference values from GeographicLib (WGS84 geodesics), Dec 11 2026:
// Inverse over 0.01 degree at longitude 10, divided by 0.01.
const PER_DEGREE: Array<[lat: number, perLat: number, perLon: number]> = [
  [0, 110574.2758, 111319.4908],
  [38.03, 110997.1391, 87796.6681],
  [45, 111131.8751, 78846.835],
  [60, 111412.3724, 55800.0015],
  [75, 111618.4333, 28902.0058],
];

describe('ground metres per degree', () => {
  it.each(PER_DEGREE)('matches the ellipsoid at %s degrees', (lat, perLat, perLon) => {
    // The reference is an average over the next 0.01 degree; allow 2e-5.
    expect(Math.abs(metersPerDegreeLat(lat + 0.005) / perLat - 1)).toBeLessThan(2e-5);
    expect(Math.abs(metersPerDegreeLon(lat) / perLon - 1)).toBeLessThan(2e-5);
  });
});

describe('moveNorth', () => {
  it('goes 20 km north of 38N to 38.18018313 (GeographicLib)', () => {
    expect(moveNorth(38, 20000)).toBeCloseTo(38.18018313, 7);
  });
  it('is the reverse of itself going south', () => {
    expect(moveNorth(moveNorth(51.2, 33333), -33333)).toBeCloseTo(51.2, 9);
  });
});

describe('true scale zoom', () => {
  it('gives 1.27 m of east to west ground per CSS px at 1 inch = 400 ft, at any latitude', () => {
    expect(groundMetersPerCssPx(4800)).toBeCloseTo(1.27, 10);
    for (const lat of [0, 25, 38.03, 45, 60, 70]) {
      const z = zoomForScale(lat, 4800);
      const mercPerPx = (2 * Math.PI * WGS84_A) / 512 / Math.pow(2, z);
      expect(mercPerPx * groundPerMercatorMeter(lat)).toBeCloseTo(1.27, 9);
    }
  });
  it('round trips and zooms in as the scale gets bigger', () => {
    const z1 = zoomForScale(38, 4800);
    expect(scaleForZoom(38, z1)).toBeCloseTo(4800, 6);
    expect(zoomForScale(38, 2400)).toBeCloseTo(z1 + 1, 9);
  });
  it('uses a lower zoom at higher latitude for the same ground scale', () => {
    // A Mercator pixel covers less ground the further from the equator, so
    // one pixel has to be a bigger Mercator step to cover the same ground.
    expect(zoomForScale(60, 4800)).toBeLessThan(zoomForScale(10, 4800));
  });
});

describe('north axis correction', () => {
  it('shrinks only north to south on an unrotated page', () => {
    const c = northAxisCorrection(45, 0, FRAME);
    expect(c.north.x).toBeCloseTo(0, 12);
    expect(c.north.y).toBeCloseTo(-1, 12);
    expect(c.matrix.a).toBeCloseTo(1, 12);
    expect(c.matrix.d).toBeCloseTo(northSouthRatio(45), 12);
    expect(northSouthRatio(45)).toBeCloseTo(0.99665, 4);
  });
  it('points north to the left when east is up the page', () => {
    const c = northAxisCorrection(38, 90, FRAME);
    expect(c.north.x).toBeCloseTo(-1, 12);
    expect(c.matrix.a).toBeCloseTo(northSouthRatio(38), 12);
    expect(c.matrix.d).toBeCloseTo(1, 12);
  });
  it('scales by r along north and by 1 across it, at any bearing', () => {
    for (const bearing of [-115, -45, 0, 20, 37, 63, 90, 170]) {
      const c = northAxisCorrection(52, bearing, FRAME);
      const { a, b, c: cc, d } = c.matrix;
      const n = c.north;
      const e = { x: -n.y, y: n.x };
      const apply = (v: { x: number; y: number }) => ({
        x: a * v.x + cc * v.y,
        y: b * v.x + d * v.y,
      });
      const an = apply(n);
      const ae = apply(e);
      expect(Math.hypot(an.x, an.y)).toBeCloseTo(c.ratio, 12);
      expect(Math.hypot(ae.x, ae.y)).toBeCloseTo(1, 12);
      expect(an.x * ae.x + an.y * ae.y).toBeCloseTo(0, 12);
      expect(c.oversize.x).toBeGreaterThanOrEqual(1 - 1e-12);
      expect(c.oversize.y).toBeGreaterThanOrEqual(1 - 1e-12);
    }
  });
});

describe('scale drift', () => {
  it('is 0.04 percent at the edge of a 5 km tall page at 45N', () => {
    expect(scaleDriftPercent(45, 2500)).toBeCloseTo(0.0392, 3);
  });
  it('is about 0.6 percent for an 80 km tall page at 45N', () => {
    expect(scaleDriftPercent(45, 40000)).toBeCloseTo(0.63, 1);
  });
  it('is zero at the equator', () => {
    expect(scaleDriftPercent(0, 40000)).toBe(0);
  });
});

describe('oversize covers the frame corners at any bearing', () => {
  const frames = [
    { w: 10.5, h: 7.05 },
    { w: 7.05, h: 10.5 },
    { w: 16, h: 9.95 },
  ];
  it.each(frames)('frame %j', (frame) => {
    for (const bearing of [0, 15, 30, 45, 60, 90, 120, -75]) {
      const c = northAxisCorrection(38, bearing, frame);
      // The canvas is oversize.x * w by oversize.y * h. After the shrink A, each
      // frame corner must still come from a point inside the canvas.
      const k = 1 / c.ratio - 1;
      const { x: nx, y: ny } = c.north;
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          const px = (sx * frame.w) / 2;
          const py = (sy * frame.h) / 2;
          const dot = nx * px + ny * py;
          const sourceX = px + k * dot * nx;
          const sourceY = py + k * dot * ny;
          expect(Math.abs(sourceX)).toBeLessThanOrEqual((c.oversize.x * frame.w) / 2 + 1e-9);
          expect(Math.abs(sourceY)).toBeLessThanOrEqual((c.oversize.y * frame.h) / 2 + 1e-9);
        }
      }
    }
  });
  it('needs more than the old 1/r on a tilted Letter frame', () => {
    const c = northAxisCorrection(38, 30, { w: 10.5, h: 7.05 });
    expect(Math.max(c.oversize.x, c.oversize.y)).toBeGreaterThan(1 / c.ratio);
  });
});

describe('meridianDistance', () => {
  it('is 20 km between 38N and the latitude moveNorth reaches', () => {
    expect(meridianDistance(38, 38.18018313)).toBeCloseTo(20000, 0);
  });
  it('is symmetric', () => {
    expect(meridianDistance(10, 20)).toBeCloseTo(meridianDistance(20, 10), 9);
  });
});

// GeographicLib Direct from (lat0, -78.48): [lat0, azimuth, metres, lat2, lon2].
const GROUND_POINTS: Array<[number, number, number, number, number]> = [
  [38.03, 0, 200, 38.0318018495, -78.48],
  [38.03, 0, 2000, 38.0480184701, -78.48],
  [38.03, 30, 200, 38.031560442, -78.4788609805],
  [38.03, 30, 2000, 38.0456039042, -78.4686076293],
  [38.03, 60, 200, 38.0309009083, -78.478027178],
  [38.03, 60, 2000, 38.0390075866, -78.4602696049],
  [38.03, 90, 200, 38.0299999779, -78.4777220092],
  [38.03, 90, 2000, 38.0299977933, -78.4572200927],
  [38.03, 120, 200, 38.0290990585, -78.4780272263],
  [38.03, 120, 2000, 38.0209890894, -78.4602744371],
  [38.03, 150, 200, 38.0284395466, -78.4788610288],
  [38.03, 150, 2000, 38.0143949509, -78.4686124615],
  [38.03, 180, 200, 38.0281981499, -78.48],
  [38.03, 180, 2000, 38.0119814745, -78.48],
  [38.03, 210, 200, 38.0284395466, -78.4811389712],
  [38.03, 210, 2000, 38.0143949509, -78.4913875385],
  [38.03, 240, 200, 38.0290990585, -78.4819727737],
  [38.03, 240, 2000, 38.0209890894, -78.4997255629],
  [38.03, 270, 200, 38.0299999779, -78.4822779908],
  [38.03, 270, 2000, 38.0299977933, -78.5027799073],
  [38.03, 300, 200, 38.0309009083, -78.481972822],
  [38.03, 300, 2000, 38.0390075866, -78.4997303951],
  [38.03, 330, 200, 38.031560442, -78.4811390195],
  [38.03, 330, 2000, 38.0456039042, -78.4913923707],
  [45, 0, 200, 45.001799665, -78.48],
  [45, 0, 2000, 45.0179966242, -78.48],
  [45, 30, 200, 45.0015585486, -78.4787316839],
  [45, 30, 2000, 45.0155848326, -78.4673137432],
  [45, 60, 200, 45.0008998114, -78.4778032372],
  [45, 60, 2000, 45.0089962061, -78.4580292776],
  [45, 90, 200, 44.9999999718, -78.4774634366],
  [45, 90, 2000, 44.9999971831, -78.4546343663],
  [45, 120, 200, 44.9991001462, -78.477803306],
  [45, 120, 2000, 44.9909995543, -78.4580361543],
  [45, 150, 200, 44.9984414369, -78.4787317527],
  [45, 150, 2000, 44.9844137163, -78.46732062],
  [45, 180, 200, 44.9982003344, -78.48],
  [45, 180, 2000, 44.9820033188, -78.48],
  [45, 210, 200, 44.9984414369, -78.4812682473],
  [45, 210, 2000, 44.9844137163, -78.49267938],
  [45, 240, 200, 44.9991001462, -78.482196694],
  [45, 240, 2000, 44.9909995543, -78.5019638457],
  [45, 270, 200, 44.9999999718, -78.4825365634],
  [45, 270, 2000, 44.9999971831, -78.5053656337],
  [45, 300, 200, 45.0008998114, -78.4821967628],
  [45, 300, 2000, 45.0089962061, -78.5019707224],
  [45, 330, 200, 45.0015585486, -78.4812683161],
  [45, 330, 2000, 45.0155848326, -78.4926862568],
  [60, 0, 200, 60.0017951339, -78.48],
  [60, 0, 2000, 60.0179513167, -78.48],
  [60, 30, 200, 60.0015546194, -78.4782078013],
  [60, 30, 2000, 60.0155450829, -78.4620704415],
  [60, 60, 200, 60.0008975305, -78.4768958823],
  [60, 60, 2000, 60.0089720165, -78.4489512554],
  [60, 90, 200, 59.9999999514, -78.4764157707],
  [60, 90, 2000, 59.9999951374, -78.4441577106],
  [60, 120, 200, 59.9991023964, -78.4768960505],
  [60, 120, 2000, 59.9910206773, -78.4489680717],
  [60, 150, 200, 59.9984453559, -78.4782079694],
  [60, 150, 2000, 59.9844524489, -78.4620872578],
  [60, 180, 200, 59.9982048656, -78.48],
  [60, 180, 2000, 59.9820486341, -78.48],
  [60, 210, 200, 59.9984453559, -78.4817920306],
  [60, 210, 2000, 59.9844524489, -78.4979127422],
  [60, 240, 200, 59.9991023964, -78.4831039495],
  [60, 240, 2000, 59.9910206773, -78.5110319283],
  [60, 270, 200, 59.9999999514, -78.4835842293],
  [60, 270, 2000, 59.9999951374, -78.5158422894],
  [60, 300, 200, 60.0008975305, -78.4831041177],
  [60, 300, 2000, 60.0089720165, -78.5110487446],
  [60, 330, 200, 60.0015546194, -78.4817921987],
  [60, 330, 2000, 60.0155450829, -78.4979295585],
  [-33.9, 0, 200, -33.8981969078, -78.48],
  [-33.9, 0, 2000, -33.8819690547, -78.48],
  [-33.9, 30, 200, -33.8984384717, -78.4789188557],
  [-33.9, 30, 2000, -33.8843842721, -78.4691903299],
  [-33.9, 60, 200, -33.8990984398, -78.4781273887],
  [-33.9, 60, 2000, -33.8909831109, -78.4612756603],
  [-33.9, 90, 200, -33.899999981, -78.4778376719],
  [-33.9, 90, 2000, -33.8999981023, -78.4583767196],
  [-33.9, 120, 200, -33.9009015316, -78.4781273492],
  [-33.9, 120, 2000, -33.9090140293, -78.4612717186],
  [-33.9, 150, 200, -33.9015615184, -78.4789188163],
  [-33.9, 150, 2000, -33.9156147394, -78.4691863882],
  [-33.9, 180, 200, -33.9018030916, -78.48],
  [-33.9, 180, 2000, -33.9180308925, -78.48],
  [-33.9, 210, 200, -33.9015615184, -78.4810811837],
  [-33.9, 210, 2000, -33.9156147394, -78.4908136118],
  [-33.9, 240, 200, -33.9009015316, -78.4818726508],
  [-33.9, 240, 2000, -33.9090140293, -78.4987282814],
  [-33.9, 270, 200, -33.899999981, -78.4821623281],
  [-33.9, 270, 2000, -33.8999981023, -78.5016232804],
  [-33.9, 300, 200, -33.8990984398, -78.4818726113],
  [-33.9, 300, 2000, -33.8909831109, -78.4987243397],
  [-33.9, 330, 200, -33.8984384717, -78.4810811443],
  [-33.9, 330, 2000, -33.8843842721, -78.4908096701],
  [0, 0, 200, 0.001808739, -78.48],
  [0, 0, 2000, 0.0180873895, -78.48],
  [0, 30, 200, 0.0015664139, -78.4791016847],
  [0, 30, 2000, 0.0156641388, -78.4710168469],
  [0, 60, 200, 0.0009043695, -78.4784440723],
  [0, 60, 2000, 0.0090436947, -78.4644407227],
  [0, 90, 200, 0.0, -78.4782033694],
  [0, 90, 2000, 0.0, -78.4620336943],
  [0, 120, 200, -0.0009043695, -78.4784440723],
  [0, 120, 2000, -0.0090436947, -78.4644407227],
  [0, 150, 200, -0.0015664139, -78.4791016847],
  [0, 150, 2000, -0.0156641388, -78.4710168469],
  [0, 180, 200, -0.001808739, -78.48],
  [0, 180, 2000, -0.0180873895, -78.48],
  [0, 210, 200, -0.0015664139, -78.4808983153],
  [0, 210, 2000, -0.0156641388, -78.4889831531],
  [0, 240, 200, -0.0009043695, -78.4815559277],
  [0, 240, 2000, -0.0090436947, -78.4955592773],
  [0, 270, 200, 0.0, -78.4817966306],
  [0, 270, 2000, 0.0, -78.4979663057],
  [0, 300, 200, 0.0009043695, -78.4815559277],
  [0, 300, 2000, 0.0090436947, -78.4955592773],
  [0, 330, 200, 0.0015664139, -78.4808983153],
  [0, 330, 2000, 0.0156641388, -78.4889831531],
];

describe('end to end true scale (independent of the matrix tests)', () => {
  // Project with spherical Web Mercator at zoomForScale, rotate to the bearing,
  // apply the north axis correction, read inches off the page, and compare
  // with the ground distance. 1 inch = 400 ft here (1:4800).
  const DEN = 4800;
  const toWorld = (lon: number, lat: number, z: number): [number, number] => {
    const size = 512 * Math.pow(2, z);
    const x = (lon / 360 + 0.5) * size;
    const y =
      (0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI)) * size;
    return [x, y];
  };
  it.each([0, 37, 90, -115, 170])(
    'is within 0.005 percent at 200 m and 0.3 percent at 2 km, bearing %d',
    (bearing) => {
      let worst200 = 0;
      let worst2k = 0;
      for (const [lat0, , dist, lat2, lon2] of GROUND_POINTS) {
        const z = zoomForScale(lat0, DEN);
        const c = northAxisCorrection(lat0, bearing, { w: 10.5, h: 7.05 });
        const [x0, y0] = toWorld(-78.48, lat0, z);
        const [x1, y1] = toWorld(lon2, lat2, z);
        const dx = x1 - x0;
        const dy = y1 - y0;
        // Rotate so the bearing points up: R(-bearing) in screen coordinates.
        const t = (-bearing * Math.PI) / 180;
        const sx = dx * Math.cos(t) - dy * Math.sin(t);
        const sy = dx * Math.sin(t) + dy * Math.cos(t);
        const { a, b, c: cc, d } = c.matrix;
        const px = a * sx + cc * sy;
        const py = b * sx + d * sy;
        const inches = Math.hypot(px, py) / 96;
        const groundM = inches * 0.0254 * DEN;
        const err = Math.abs(groundM / dist - 1) * 100;
        if (dist === 200) worst200 = Math.max(worst200, err);
        else worst2k = Math.max(worst2k, err);
      }
      expect(worst200).toBeLessThan(0.005);
      expect(worst2k).toBeLessThan(0.3);
    },
  );
});

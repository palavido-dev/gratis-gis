// SPDX-License-Identifier: AGPL-3.0-or-later
import { solvePlacement } from '@gratis-gis/shared-types';

import {
  assertPinsInside,
  sniffPicture,
  translateArgs,
  warpArgs,
} from './georeference.js';

describe('sniffPicture', () => {
  it('knows PNG, JPEG and TIFF by their first bytes', () => {
    expect(sniffPicture(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBe('png');
    expect(sniffPicture(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(sniffPicture(Buffer.from([0x49, 0x49, 0x2a, 0x00]))).toBe('tiff');
    expect(sniffPicture(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))).toBe('tiff');
  });

  it('refuses anything else, including a VRT or SVG renamed to .png', () => {
    expect(sniffPicture(Buffer.from('<VRTDataset rasterXSize="1"'))).toBeNull();
    expect(sniffPicture(Buffer.from('<svg xmlns='))).toBeNull();
    expect(sniffPicture(Buffer.alloc(0))).toBeNull();
  });
});

describe('translateArgs', () => {
  const pins = [
    { px: 0, py: 0, lng: 10, lat: 11 },
    { px: 1000, py: 500, lng: 11, lat: 10.5 },
  ];
  const { affine } = solvePlacement(pins);

  it('pins the driver and stamps three corner points in web mercator', () => {
    const args = translateArgs('png', { size: [1000, 500] }, affine, 'in.png', 'out.tif');
    expect(args.slice(0, 4)).toEqual(['-if', 'PNG', '-of', 'VRT']);
    expect(args.filter((a) => a === '-gcp')).toHaveLength(3);
    expect(args).toContain('EPSG:3857');
    expect(args.slice(-2)).toEqual(['in.png', 'out.tif'].slice(0, 2));
    // The first corner is the first pin, exactly.
    const i = args.indexOf('-gcp');
    expect(args.slice(i + 1, i + 3)).toEqual(['0', '0']);
    expect(Number(args[i + 3])).toBeCloseTo(1113194.907933, 3);
  });

  it('expands a palette picture and squeezes deep bands to 8 bit', () => {
    const pal = translateArgs('png', { size: [10, 10], bands: [{ colorTable: {} }] }, affine, 'a', 'b');
    expect(pal).toContain('-expand');
    const deep = translateArgs('tiff', { size: [10, 10], bands: [{ type: 'UInt16' }] }, affine, 'a', 'b');
    expect(deep).toEqual(expect.arrayContaining(['-ot', 'Byte', '-scale']));
    const many = translateArgs(
      'tiff',
      { size: [10, 10], bands: [{}, {}, {}, {}, {}, {}] },
      affine,
      'a',
      'b',
    );
    expect(many).toEqual(expect.arrayContaining(['-b', '1', '-b', '2', '-b', '3']));
  });
});

describe('warpArgs', () => {
  it('fits through the three points and leaves the outside clear', () => {
    const args = warpArgs('a.tif', 'b.tif');
    expect(args.slice(0, 2)).toEqual(['-if', 'VRT']);
    expect(args).toEqual(expect.arrayContaining(['-order', '1', '-dstalpha']));
    expect(args.slice(-2)).toEqual(['a.tif', 'b.tif']);
  });
});

describe('assertPinsInside', () => {
  it('rejects a pin well outside the picture', () => {
    expect(() => assertPinsInside([{ px: 5000, py: 1, lng: 0, lat: 0 }], 100, 100)).toThrow(/outside/);
    expect(() => assertPinsInside([{ px: 100, py: 100, lng: 0, lat: 0 }], 100, 100)).not.toThrow();
  });
});

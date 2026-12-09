// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Runs the real GDAL tools on a tiny picture. Skipped where GDAL is not
 * installed (the API image and CI have it).
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import { lngLatToMercator, mercatorToLngLat } from '@gratis-gis/shared-types';

import { georeferencePicture } from './georeference.js';

const hasGdal = spawnSync('gdalwarp', ['--version']).status === 0;
const d = hasGdal ? describe : describe.skip;

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A w x h opaque RGB PNG with a red left half and a blue right half. */
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) {
    row[1 + x * 3] = x < w / 2 ? 255 : 0;
    row[3 + x * 3] = x < w / 2 ? 0 : 255;
  }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

d('georeferencePicture with GDAL', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'georef-test-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('places the picture where the pins say, upright', async () => {
    const src = join(dir, 'in.bin');
    await writeFile(src, png(200, 100));
    // North-up truth: top-left at (ulx, uly), 10 meters per pixel.
    const [ulx, uly] = lngLatToMercator(-80, 38.5);
    const at = (px: number, py: number) =>
      mercatorToLngLat(ulx + px * 10, uly - py * 10);
    const [l1, a1] = at(0, 0);
    const [l2, a2] = at(200, 100);
    const out = await georeferencePicture(
      src,
      [
        { px: 0, py: 0, lng: l1, lat: a1 },
        { px: 200, py: 100, lng: l2, lat: a2 },
      ],
      dir,
    );
    expect([out.width, out.height]).toEqual([200, 100]);
    const info = JSON.parse(
      spawnSync('gdalinfo', ['-json', out.outputPath]).stdout.toString(),
    ) as { cornerCoordinates: { upperLeft: number[]; lowerRight: number[] } };
    expect(info.cornerCoordinates.upperLeft[0]).toBeCloseTo(ulx, 0);
    expect(info.cornerCoordinates.upperLeft[1]).toBeCloseTo(uly, 0);
    expect(info.cornerCoordinates.lowerRight[0]).toBeCloseTo(ulx + 2000, 0);
    expect(info.cornerCoordinates.lowerRight[1]).toBeCloseTo(uly - 1000, 0);
  });

  it('refuses a file that is not a picture', async () => {
    const src = join(dir, 'bad.bin');
    await writeFile(src, '<VRTDataset rasterXSize="1" rasterYSize="1"></VRTDataset>');
    await expect(
      georeferencePicture(
        src,
        [
          { px: 0, py: 0, lng: 0, lat: 0 },
          { px: 1, py: 1, lng: 1, lat: 1 },
        ],
        dir,
      ),
    ).rejects.toThrow(/PNG, JPEG or TIFF/);
  });
});

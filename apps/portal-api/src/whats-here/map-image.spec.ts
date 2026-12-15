// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';

import { reencodeReportMapImage } from './map-image.js';

async function png(w: number, h: number): Promise<string> {
  const buf = await sharp({ create: { width: w, height: h, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();
  return `data:image/png;base64,${buf.toString('base64')}`;
}

describe('reencodeReportMapImage', () => {
  it('returns a PNG data URL and shrinks an oversized picture', async () => {
    const out = await reencodeReportMapImage(await png(4000, 1000));
    expect(out.startsWith('data:image/png;base64,')).toBe(true);
    const meta = await sharp(Buffer.from(out.split(',')[1]!, 'base64')).metadata();
    expect(meta.width).toBe(2400);
  });

  it('accepts a JPEG and writes a PNG', async () => {
    const jpg = await sharp({ create: { width: 50, height: 40, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const out = await reencodeReportMapImage(`data:image/jpeg;base64,${jpg.toString('base64')}`);
    expect(out.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('refuses bytes that are not a picture', async () => {
    const junk = Buffer.from('not an image at all').toString('base64');
    await expect(reencodeReportMapImage(`data:image/png;base64,${junk}`)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses an SVG body under a PNG label', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>').toString('base64');
    await expect(reencodeReportMapImage(`data:image/png;base64,${svg}`)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a picture with a different real format behind the label', async () => {
    const gif = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).gif().toBuffer();
    await expect(
      reencodeReportMapImage(`data:image/png;base64,${gif.toString('base64')}`),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

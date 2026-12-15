// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';

/** Longest side of the map picture that goes into a report, in pixels. */
export const MAX_REPORT_MAP_SIDE = 2400;
/** Pixels the decoder will accept before it gives up. */
const MAX_INPUT_PIXELS = 24_000_000;

/**
 * Decode the picture a caller sent for a report and write it again as a
 * plain PNG. The browser that renders the report then only ever reads
 * bytes this server produced, not bytes a caller chose, and no metadata
 * or odd chunks are carried along. A picture that is not a valid PNG or
 * JPEG, or is far too large, is refused.
 */
export async function reencodeReportMapImage(dataUrl: string): Promise<string> {
  const comma = dataUrl.indexOf(',');
  const input = Buffer.from(dataUrl.slice(comma + 1), 'base64');
  try {
    const image = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });
    const meta = await image.metadata();
    if (meta.format !== 'png' && meta.format !== 'jpeg') throw new Error('format');
    const out = await image
      .resize(MAX_REPORT_MAP_SIDE, MAX_REPORT_MAP_SIDE, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
    return `data:image/png;base64,${out.toString('base64')}`;
  } catch {
    throw new BadRequestException('mapImage is not a usable PNG or JPEG picture.');
  }
}

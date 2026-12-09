// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * "Place an image on the map": turn a PNG / JPEG / TIFF picture plus the
 * user's pins into a georeferenced GeoTIFF that the normal tile-layer
 * pipeline (COG, then PMTiles) takes from there.
 *
 * The placement is solved here from the pins, never taken from the client
 * as a ready-made matrix. The picture's top-left, top-right and
 * bottom-left corners become three ground control points, and gdalwarp's
 * first-order fit through exactly three points IS that placement.
 */
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  applyAffine,
  solvePlacement,
  type Affine,
  type GeorefPin,
} from '@gratis-gis/shared-types';

import { rasterMagicMatches } from '../ingest/gdal-open-guard.js';
import { runCommand, runCommandCapture } from './tile-conversion.js';

/** A problem with the picture or pins that the user can act on. Its
 *  message is shown as written; anything else becomes a generic one. */
export class PlacementError extends Error {}

export type PictureKind = 'png' | 'jpeg' | 'tiff';

/** Largest picture we will place: pixels per side, and in total (a small
 *  file can declare a huge canvas). Beyond this gdalwarp runs the box out
 *  of memory or disk. */
export const GEOREF_MAX_SIDE_PX = 40_000;
export const GEOREF_MAX_PIXELS = 400_000_000;

const DRIVER: Record<PictureKind, string> = {
  png: 'PNG',
  jpeg: 'JPEG',
  tiff: 'GTiff',
};

/** What the bytes are, from the first bytes of the file. Null when it is
 *  none of the three. The extension is never trusted. */
export function sniffPicture(head: Buffer): PictureKind | null {
  if (
    head.length >= 8 &&
    head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return 'jpeg';
  }
  if (rasterMagicMatches('tiff', head)) return 'tiff';
  return null;
}

interface PictureInfo {
  size: [number, number];
  bands?: {
    type?: string;
    colorTable?: unknown;
    colorInterpretation?: string;
  }[];
}

/** Arguments for the first step: stamp three corner control points. */
export function translateArgs(
  kind: PictureKind,
  info: PictureInfo,
  affine: Affine,
  input: string,
  output: string,
): string[] {
  const [w, h] = info.size;
  // A VRT only names our own local file, so no pixels are written here.
  const args: string[] = ['-if', DRIVER[kind], '-of', 'VRT'];
  const first = info.bands?.[0];
  if (first?.colorTable) args.push('-expand', 'rgba');
  // More than four bands cannot be tiled; keep the first three.
  else if ((info.bands?.length ?? 0) > 4) args.push('-b', '1', '-b', '2', '-b', '3');
  const bandType = first?.type ?? 'Byte';
  if (bandType !== 'Byte') args.push('-ot', 'Byte', '-scale');
  for (const [px, py] of [
    [0, 0],
    [w, 0],
    [0, h],
  ] as const) {
    const [x, y] = applyAffine(affine, px, py);
    args.push('-gcp', String(px), String(py), x.toFixed(6), y.toFixed(6));
  }
  args.push('-a_srs', 'EPSG:3857', input, output);
  return args;
}

/** Arguments for the second step: first-order fit through those points. */
export function warpArgs(input: string, output: string): string[] {
  return [
    '-if', 'VRT',
    '-order', '1',
    '-t_srs', 'EPSG:3857',
    // Transparent outside the picture, so a turned picture shows no black wedge.
    '-dstalpha',
    '-r', 'bilinear',
    '-of', 'GTiff',
    '-co', 'COMPRESS=DEFLATE',
    '-co', 'TILED=YES',
    '-co', 'BIGTIFF=IF_SAFER',
    '-overwrite',
    input,
    output,
  ];
}

export interface GeoreferencedPicture {
  outputPath: string;
  width: number;
  height: number;
  kind: PictureKind;
}

/** Pins that sit outside the picture are a client bug or a tampered body. */
export function assertPinsInside(pins: readonly GeorefPin[], w: number, h: number): void {
  for (const p of pins) {
    if (p.px < -1 || p.py < -1 || p.px > w + 1 || p.py > h + 1) {
      throw new PlacementError('A pin sits outside the picture. Re-place it and save again.');
    }
  }
}

/**
 * Build the georeferenced GeoTIFF in `workDir` from a picture already on
 * disk at `inputPath`.
 */
export async function georeferencePicture(
  inputPath: string,
  pins: readonly GeorefPin[],
  workDir: string,
): Promise<GeoreferencedPicture> {
  const fh = await open(inputPath, 'r');
  let head: Buffer;
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    head = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  const kind = sniffPicture(head);
  if (!kind) {
    throw new PlacementError('This file is not a PNG, JPEG or TIFF picture.');
  }

  const info = JSON.parse(
    await runCommandCapture('gdalinfo', ['-if', DRIVER[kind], '-json', inputPath]),
  ) as PictureInfo;
  const [w, h] = info.size ?? [0, 0];
  if (!(w > 0) || !(h > 0)) throw new PlacementError('The picture could not be read.');
  if (w > GEOREF_MAX_SIDE_PX || h > GEOREF_MAX_SIDE_PX || w * h > GEOREF_MAX_PIXELS) {
    throw new PlacementError('This picture is too large to place. Shrink it and try again.');
  }
  assertPinsInside(pins, w, h);

  const { affine } = solvePlacement(pins);
  const gcpPath = join(workDir, 'gcp.vrt');
  const outPath = join(workDir, 'placed.tif');
  await runCommand('gdal_translate', translateArgs(kind, info, affine, inputPath, gcpPath));
  await runCommand('gdalwarp', warpArgs(gcpPath, outPath));
  await stat(outPath);
  return { outputPath: outPath, width: w, height: h, kind };
}

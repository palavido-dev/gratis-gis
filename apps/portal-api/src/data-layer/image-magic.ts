// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Whether the first bytes of a file fit an image type. Used when an
 * attachment that says it is a picture is registered, so a file named and
 * labelled as a photo is not passed on to other people as one when it is
 * something else. Only the common camera and web formats are known;
 * anything else (including SVG, which is text) is not judged here.
 */
/** ISO media brands of still pictures. Video brands (isom, mp42, qt) are not here. */
const STILL_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis',
]);

const SIGNATURES: Array<(b: Buffer) => boolean> = [
  (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, // JPEG
  (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), // PNG
  (b) => b.length >= 6 && (b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a'),
  (b) => b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  (b) => b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp' && STILL_BRANDS.has(b.toString('latin1', 8, 12)), // HEIC, HEIF, AVIF
  (b) => b.length >= 2 && b.toString('latin1', 0, 2) === 'BM',
  (b) => b.length >= 4 && (b.toString('latin1', 0, 4) === 'II*\0' || b.toString('latin1', 0, 4) === 'MM\0*'), // TIFF
];

/** Declared types this check judges. */
const CHECKED = /^image\/(jpeg|jpg|png|gif|webp|heic|heif|avif|bmp|tiff)$/i;

/** True when the label is not one this check judges, or the bytes fit an image. */
export function imageBytesMatch(mime: string, head: Buffer): boolean {
  if (!CHECKED.test(mime.trim())) return true;
  return SIGNATURES.some((fits) => fits(head));
}

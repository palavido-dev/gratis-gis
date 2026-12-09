// SPDX-License-Identifier: AGPL-3.0-or-later
// A photo picked from the phone's library can arrive as HEIC/HEIF (iOS
// Safari 17+ "Automatic" format, Samsung and some Pixel cameras). Chrome,
// Firefox and Edge cannot display HEIC, so storing it unchanged leaves a
// broken picture in every viewer but Safari. Convert it to JPEG before it
// is stored, scaled to the same 2048 px long edge the Android app uses.

export const PHOTO_MAX_EDGE = 2048;

/** True for a file the browser reports, or names, as HEIC/HEIF. */
export function isHeicLike(file: { type?: string; name?: string }): boolean {
  const type = (file.type ?? '').toLowerCase();
  if (type === 'image/heic' || type === 'image/heif' || type === 'image/heic-sequence' || type === 'image/heif-sequence') {
    return true;
  }
  return /\.(heic|heif)$/i.test(file.name ?? '');
}

/** The browser cannot decode this picture, so it cannot be converted. */
export class UnsupportedPhotoFormatError extends Error {
  constructor() {
    super('unsupported photo format');
    this.name = 'UnsupportedPhotoFormatError';
  }
}

/** Size to scale w x h to so the long edge is at most `maxEdge`; never larger. */
export function fitEdge(w: number, h: number, maxEdge = PHOTO_MAX_EDGE): [number, number] {
  const longest = Math.max(w, h);
  if (longest <= maxEdge) return [w, h];
  const scale = maxEdge / longest;
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

/**
 * Returns `file` unchanged unless it is HEIC/HEIF, in which case it
 * returns a JPEG copy. Throws UnsupportedPhotoFormatError when the
 * browser cannot decode it (most Chrome on Android) so the caller can
 * say so instead of queueing a file nobody can view.
 */
export async function photoForUpload(file: File): Promise<File> {
  if (!isHeicLike(file)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const [w, h] = fitEdge(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
    if (!blob) throw new Error('encode failed');
    const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
    return new File([blob], `${base}.jpg`, { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    throw new UnsupportedPhotoFormatError();
  }
}

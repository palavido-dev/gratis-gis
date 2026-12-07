// SPDX-License-Identifier: AGPL-3.0-or-later
import { fitEdge, isHeicLike, photoForUpload, UnsupportedPhotoFormatError } from './photo-format';

describe('isHeicLike', () => {
  it('spots HEIC by type or by name', () => {
    expect(isHeicLike({ type: 'image/heic' })).toBe(true);
    expect(isHeicLike({ type: 'image/HEIF' })).toBe(true);
    expect(isHeicLike({ type: '', name: 'IMG_0001.HEIC' })).toBe(true);
  });
  it('leaves other pictures alone', () => {
    expect(isHeicLike({ type: 'image/jpeg', name: 'a.jpg' })).toBe(false);
    expect(isHeicLike({ type: 'image/png' })).toBe(false);
    expect(isHeicLike({})).toBe(false);
  });
});

describe('fitEdge', () => {
  it('scales the long edge down and keeps the ratio', () => {
    expect(fitEdge(4000, 3000)).toEqual([2048, 1536]);
    expect(fitEdge(3000, 4000)).toEqual([1536, 2048]);
  });
  it('never scales up', () => {
    expect(fitEdge(800, 600)).toEqual([800, 600]);
  });
});

describe('photoForUpload', () => {
  it('returns a JPEG file untouched', async () => {
    const f = new File(['x'], 'a.jpg', { type: 'image/jpeg' });
    expect(await photoForUpload(f)).toBe(f);
  });
  it('refuses a HEIC the browser cannot decode', async () => {
    // node has no createImageBitmap, as with Chrome on most Androids
    const f = new File(['x'], 'a.heic', { type: 'image/heic' });
    await expect(photoForUpload(f)).rejects.toBeInstanceOf(UnsupportedPhotoFormatError);
  });
});

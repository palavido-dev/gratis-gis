// SPDX-License-Identifier: AGPL-3.0-or-later
import { imageBytesMatch } from './image-magic.js';

describe('imageBytesMatch', () => {
  it('accepts real picture headers', () => {
    expect(imageBytesMatch('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe(true);
    expect(imageBytesMatch('image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe(true);
    expect(imageBytesMatch('image/webp', Buffer.from('RIFF1234WEBPVP8 '))).toBe(true);
    expect(imageBytesMatch('image/heic', Buffer.from('\0\0\0\x18ftypheic'))).toBe(true);
    expect(imageBytesMatch('image/heic', Buffer.from('\0\0\0\x18ftypmif1'))).toBe(true);
    expect(imageBytesMatch('image/avif', Buffer.from('\0\0\0\x18ftypavif'))).toBe(true);
  });
  it('refuses a picture label on something else', () => {
    expect(imageBytesMatch('image/jpeg', Buffer.from('<html><script>'))).toBe(false);
    expect(imageBytesMatch('image/png', Buffer.from('PK\x03\x04 zip'))).toBe(false);
    expect(imageBytesMatch('image/jpeg', Buffer.from('\0\0\0\x18ftypisom\0\0'))).toBe(false);
    expect(imageBytesMatch('image/heic', Buffer.from('\0\0\0\x14ftypqt  \0\0'))).toBe(false);
  });
  it('does not judge other labels', () => {
    expect(imageBytesMatch('application/pdf', Buffer.from('%PDF'))).toBe(true);
    expect(imageBytesMatch('image/svg+xml', Buffer.from('<svg'))).toBe(true);
  });
});

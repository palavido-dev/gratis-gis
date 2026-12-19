// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { appendPhotoAnswers, parsePhotoAppend } from './form-photo-append.js';

const K1 = 'feature-attachment/aaaa-1.jpg';
const K2 = 'feature-attachment/bbbb-2.jpg';
const d = (key: string) => ({ name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 10, url: `/u/${key}`, key });
const fields = new Set(['photo', 'notes']);

describe('parsePhotoAppend', () => {
  it('accepts uploaded attachment keys on known questions', () => {
    const out = parsePhotoAppend({ answers: { photo: [d(K1)] } }, fields);
    expect(out.get('photo')?.[0]?.key).toBe(K1);
  });

  it('refuses unknown questions, internal keys and keys of other kinds', () => {
    expect(() => parsePhotoAppend({ answers: { nope: [d(K1)] } }, fields)).toThrow(BadRequestException);
    expect(() => parsePhotoAppend({ answers: { _created_by: [d(K1)] } }, new Set(['_created_by']))).toThrow(BadRequestException);
    expect(() => parsePhotoAppend({ answers: { photo: [d('public-asset/x.jpg')] } }, fields)).toThrow(BadRequestException);
    expect(() => parsePhotoAppend({ answers: {} }, fields)).toThrow(BadRequestException);
    expect(() => parsePhotoAppend({}, fields)).toThrow(BadRequestException);
  });
});

describe('appendPhotoAnswers', () => {
  const added = (...keys: string[]) => new Map([['photo', keys.map(d)]]);

  it('appends to an empty or missing answer', () => {
    expect(appendPhotoAnswers({}, added(K1)).photo).toHaveLength(1);
    expect(appendPhotoAnswers({ photo: null }, added(K1)).photo).toHaveLength(1);
    expect(appendPhotoAnswers({ photo: '' }, added(K1)).photo).toHaveLength(1);
  });

  it('keeps what the record holds and adds a key once', () => {
    const out = appendPhotoAnswers({ photo: [d(K1)] }, added(K1, K2));
    expect(out.photo?.map((x) => (x as { key: string }).key)).toEqual([K1, K2]);
  });

  it('reads an answer stored as JSON text', () => {
    const out = appendPhotoAnswers({ photo: JSON.stringify([d(K1)]) }, added(K2));
    expect(out.photo).toHaveLength(2);
  });

  it('refuses a question that does not hold photos', () => {
    expect(() => appendPhotoAnswers({ photo: 'pothole' }, added(K1))).toThrow(BadRequestException);
    expect(() => appendPhotoAnswers({ photo: [{ a: 1 }] }, added(K1))).toThrow(BadRequestException);
  });
});

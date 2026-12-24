// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { appendPhotoAnswers, formPhotoQuestionNames, formsForPhotoAppend, parsePhotoAppend } from './form-photo-append.js';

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

describe('formPhotoQuestionNames bound columns and repeats', () => {
  const schema = {
    questions: [
      { id: 'notes', type: 'text' },
      { id: 'q_photo', type: 'photo', bindTo: { layerKey: 'main', column: 'photo_col' } },
      { id: 'reps', type: 'group', repeat: { min: 0 }, children: [{ id: 'rep_photo', type: 'photo' }] },
    ],
  };

  it('names the bound column, and never a text question', () => {
    const names = formPhotoQuestionNames([schema]);
    expect(names.has('photo_col')).toBe(true);
    expect(names.has('q_photo')).toBe(true);
    expect(names.has('notes')).toBe(false);
  });

  it('looks into repeat groups only when asked', () => {
    expect(formPhotoQuestionNames([schema]).has('rep_photo')).toBe(false);
    expect(formPhotoQuestionNames([schema], { intoRepeats: true }).has('rep_photo')).toBe(true);
  });

  it('refuses an empty text question as a photo target', () => {
    const names = formPhotoQuestionNames([schema], { intoRepeats: true });
    expect(() => parsePhotoAppend({ answers: { notes: [d(K1)] } }, names)).toThrow(BadRequestException);
  });
});

describe('formPhotoQuestionNames', () => {
  const schema = {
    questions: [
      { id: 'species', type: 'select-one' },
      { id: 'notes', type: 'text' },
      { id: 'where', type: 'geopoint' },
      { id: 'photos', type: 'photo' },
      { id: 'p1', type: 'page', children: [{ id: 'close_up', type: 'photo' }, { id: 'g', type: 'group', children: [{ id: 'deep', type: 'photo' }] }] },
      { id: 'sig', type: 'signature' },
      { id: 'voice', type: 'audio' },
      { id: 'doc', type: 'file' },
      { id: 'visits', type: 'group', repeat: {}, children: [{ id: 'visit_photo', type: 'photo' }] },
    ],
  };

  it('names a photo question that is bound to no layer column (the invasive species form)', () => {
    const names = formPhotoQuestionNames([schema]);
    expect(names.has('photos')).toBe(true);
    // The route then accepts it even though the layer has no such field.
    expect(parsePhotoAppend({ answers: { photos: [{ key: K1 }] } }, names).has('photos')).toBe(true);
  });

  it('looks through pages and plain groups, not repeat groups, signature, audio and file questions too, and refuses every other question type', () => {
    expect([...formPhotoQuestionNames([schema])].sort()).toEqual(['close_up', 'deep', 'doc', 'photos', 'sig', 'voice']);
    expect(formPhotoQuestionNames([null, {}, { questions: 'x' }]).size).toBe(0);
  });
});

describe('formsForPhotoAppend', () => {
  const user = { id: 'u1', orgId: 'o1' } as never;
  const form = (linkedLayerKey?: string) => ({ data: { linkedLayerId: 'item', ...(linkedLayerKey ? { linkedLayerKey } : {}), questions: [] } });
  const make = (forms: Array<{ data: unknown }>, dc?: unknown) => {
    const findMany = jest.fn(async () => forms);
    const findFirst = jest.fn(async ({ where }: { where: { id: string; type: string } }) =>
      where.type === 'form' ? { data: { questions: [{ id: 'bound', type: 'photo' }] } } : null,
    );
    const items = { get: jest.fn(async () => dc) };
    return { prisma: { item: { findMany, findFirst } } as never, items: items as never, findMany };
  };

  it('reads this layer\'s forms, newest first, and leaves out forms for another sublayer', async () => {
    const { prisma, items, findMany } = make([form('sightings'), form('other'), form()]);
    const out = await formsForPhotoAppend(prisma, items, user, undefined, 'o1', 'item', 'sightings');
    expect(out).toHaveLength(2);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 50 }));
  });

  it('adds the collection\'s bound form to the layer\'s own forms, so a question only in another form is still accepted', async () => {
    const dc = { type: 'data_collection', data: { formBindings: { sightings: { formItemId: 'formA' } } } };
    const formB = { data: { linkedLayerId: 'item', linkedLayerKey: 'sightings', questions: [{ id: 'only_in_b', type: 'photo' }] } };
    const { prisma, items } = make([formB], dc);
    const mod = await import('./data-collection-link.js');
    const spy = jest.spyOn(mod, 'linkedDataCollection').mockResolvedValue({ item: dc } as never);
    const out = await formsForPhotoAppend(prisma, items, user, 'dc1', 'o1', 'item', 'sightings');
    spy.mockRestore();
    const names = formPhotoQuestionNames(out);
    // Form A (the bound one) names "bound"; form B on the same layer names "only_in_b". Both are accepted.
    expect(names.has('bound')).toBe(true);
    expect(parsePhotoAppend({ answers: { only_in_b: [{ key: K1 }] } }, names).has('only_in_b')).toBe(true);
  });
});

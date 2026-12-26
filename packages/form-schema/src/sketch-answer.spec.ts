// SPDX-License-Identifier: AGPL-3.0-or-later
import { validate, type FormSchema } from './index.js';

const form = (extra: object = {}): FormSchema =>
  ({
    schemaVersion: 1,
    id: 'f',
    title: 'F',
    questions: [{ id: 'sk', type: 'sketch', label: 'Sketch', ...extra }],
  }) as unknown as FormSchema;

const png = `data:image/png;base64,${'A'.repeat(1000)}`;
const jpeg = `data:image/jpeg;base64,${'A'.repeat(1000)}`;

describe('a sketch answer', () => {
  // The phones save a sketch drawn over a photo as a JPEG (a PNG of a photo is too large for the phone's database
  // and for a send), so the engine must take either picture type. It only needs a string.
  it('accepts a PNG or a JPEG data URL', () => {
    expect(validate(form(), { sk: png }).ok).toBe(true);
    expect(validate(form(), { sk: jpeg }).ok).toBe(true);
  });

  it('refuses an answer that is not a string', () => {
    expect(validate(form(), { sk: [{ url: 'x' }] }).errors).toEqual([
      { questionId: 'sk', message: 'Expected a sketch image.' },
    ]);
  });

  it('counts the same size cap for both picture types', () => {
    const big = (type: string) => `data:image/${type};base64,${'A'.repeat(4000)}`;
    for (const type of ['png', 'jpeg']) {
      expect(validate(form({ maxBytes: 2000 }), { sk: big(type) }).ok).toBe(false);
      expect(validate(form({ maxBytes: 5000 }), { sk: big(type) }).ok).toBe(true);
    }
  });

  // The phones keep one sketch to floor(maxBytes / 0.75) characters, which is the longest the server accepts.
  it('accepts the longest answer the phones will make at an author cap and refuses one character more', () => {
    const maxBytes = 3000;
    const limit = Math.floor(maxBytes / 0.75);
    const make = (n: number) => `data:image/jpeg;base64,${'A'.repeat(n - 23)}`;
    expect(validate(form({ maxBytes }), { sk: make(limit) }).ok).toBe(true);
    expect(validate(form({ maxBytes }), { sk: make(limit + 1) }).ok).toBe(false);
  });
});

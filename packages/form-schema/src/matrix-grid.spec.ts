// SPDX-License-Identifier: AGPL-3.0-or-later
import { validate, type FormSchema } from './index.js';

const form = (q: object): FormSchema =>
  ({
    schemaVersion: 1,
    id: 'f',
    title: 'F',
    questions: [
      {
        id: 'g',
        label: 'Grid',
        rows: [
          { id: 'a', label: 'Pump' },
          { id: 'b', label: 'Valve' },
        ],
        ...q,
      },
    ],
  }) as unknown as FormSchema;

const single = form({
  type: 'matrix-single',
  perRowRequired: true,
  columns: [{ value: 'ok', label: 'Working' }],
});
const rating = form({ type: 'matrix-rating', perRowRequired: true, max: 4 });

describe('a grid with every row required', () => {
  // A grid nobody touched has no answer at all; the message must name the first missing row, as it does once a row was
  // answered and then cleared (the web then keeps {}).
  it('names the first missing row whether the answer is missing, null or empty', () => {
    for (const f of [single, rating]) {
      const want = [{ questionId: 'g', message: 'Row "Pump" is required.' }];
      expect(validate(f, {}).errors).toEqual(want);
      expect(validate(f, { g: null }).errors).toEqual(want);
      expect(validate(f, { g: {} }).errors).toEqual(want);
    }
  });

  it('names the next row once the first has an answer, and passes when all have one', () => {
    expect(validate(single, { g: { a: 'ok' } }).errors).toEqual([{ questionId: 'g', message: 'Row "Valve" is required.' }]);
    expect(validate(single, { g: { a: 'ok', b: 'ok' } }).ok).toBe(true);
    expect(validate(rating, { g: { a: 3, b: 1 } }).ok).toBe(true);
  });

  it('still refuses something that is not an object', () => {
    expect(validate(single, { g: ['ok'] }).errors[0]?.message).toBe('Expected one choice per row.');
    expect(validate(rating, { g: 3 }).errors[0]?.message).toBe('Expected a rating per row.');
  });

  it('keeps a row the form no longer has without complaint', () => {
    expect(validate(single, { g: { a: 'ok', b: 'ok', gone: 'ok' } }).ok).toBe(true);
  });
});

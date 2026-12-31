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

describe('a grid with several choices per row and a minimum', () => {
  const multi = (extra: object = {}) =>
    form({
      type: 'matrix-multi',
      perRowMinSelected: 1,
      columns: [{ value: 'x', label: 'X' }],
      ...extra,
    });

  it('can be left blank when it is optional, whatever blank means', () => {
    for (const answer of [{}, { g: null }, { g: {} }, { g: { a: [] } }]) {
      expect(validate(multi(), answer).ok).toBe(true);
    }
  });

  it('is still refused when it is required and blank', () => {
    expect(validate(multi({ required: true }), { g: {} }).errors).toEqual([{ questionId: 'g', message: 'This field is required.' }]);
  });

  it('still enforces the minimum on a row that has a list', () => {
    expect(validate(multi(), { g: { a: ['x'], b: [] } }).ok).toBe(false);
    expect(validate(multi(), { g: { a: ['x'] } }).ok).toBe(true);
  });
});

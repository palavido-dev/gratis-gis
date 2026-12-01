// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FormSchema } from '@gratis-gis/form-schema';

import { cleanSubmission } from './submission-clean.js';

// B depends on A, and A is itself calculated. B is listed first so a
// single pass would read the A the client sent.
const FORM = {
  schemaVersion: 1,
  id: 'f',
  title: 'Chain',
  questions: [
    {
      id: 'b',
      type: 'calculated',
      label: 'Pass',
      calculate: {
        op: 'if',
        condition: { op: 'gte', left: { ref: 'a' }, right: { value: 10 } },
        then: { value: 'pass' },
        else: { value: 'fail' },
      },
    },
    {
      id: 'a',
      type: 'calculated',
      label: 'Total',
      calculate: { op: 'add', left: { ref: 'x' }, right: { ref: 'y' } },
    },
    { id: 'x', type: 'number', label: 'X' },
    { id: 'y', type: 'number', label: 'Y' },
  ],
} as unknown as FormSchema;

describe('cleanSubmission', () => {
  it('derives chained calculated answers from recomputed values, not client ones', () => {
    const out = cleanSubmission(FORM, { x: 6, y: 6, a: 0, b: 'fail' });
    expect(out.a).toBe(12);
    expect(out.b).toBe('pass');
  });

  it('drops a child whose hidden parent still holds a stale answer (#1002)', () => {
    const form = {
      schemaVersion: 1,
      id: 'f',
      title: 'Chain',
      questions: [
        { id: 'damage', type: 'boolean', label: 'Damage' },
        {
          id: 'kind',
          type: 'text',
          label: 'Kind',
          visibleIf: { op: 'eq', left: { ref: 'damage' }, right: { value: true } },
        },
        {
          id: 'water_depth',
          type: 'number',
          label: 'Depth',
          required: true,
          visibleIf: { op: 'eq', left: { ref: 'kind' }, right: { value: 'water' } },
        },
      ],
    } as unknown as FormSchema;
    expect(cleanSubmission(form, { damage: false, kind: 'water', water_depth: 5 })).toEqual({
      damage: false,
    });
  });
});

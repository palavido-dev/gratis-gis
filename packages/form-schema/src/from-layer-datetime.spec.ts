// SPDX-License-Identifier: AGPL-3.0-or-later
import { generateFormFromLayer } from './from-layer';

describe('date field with a time', () => {
  const gen = (storage?: { withTime?: boolean }) =>
    generateFormFromLayer(
      {
        key: 'visits',
        label: 'Visits',
        fields: [{ name: 'visited', type: 'date', ...(storage ? { storage } : {}) }],
      },
      { dataLayerId: 'x', formId: 'f' },
    ).questions[0]?.type;

  it('becomes a date and time question when the field has a time', () => {
    expect(gen({ withTime: true })).toBe('datetime');
  });
  it('stays a date question otherwise', () => {
    expect(gen()).toBe('date');
    expect(gen({ withTime: false })).toBe('date');
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { targetSelectionClause } from './chart-selection-target';

describe('targetSelectionClause', () => {
  it('matches every spelling a merged bar counted, by default', () => {
    expect(targetSelectionClause({ field: 'store' }, 'Carrefour')).toEqual({
      field: 'store',
      op: 'equals-loose',
      value: 'Carrefour',
    });
  });

  it('keeps an operator the author chose', () => {
    expect(targetSelectionClause({ field: 'store', op: 'contains' }, 'Car').op).toBe('contains');
  });

  it('selects the empty bucket as nothing recorded', () => {
    expect(targetSelectionClause({ field: 'store' }, null)).toEqual({ field: 'store', op: 'is-null', value: '' });
  });
});

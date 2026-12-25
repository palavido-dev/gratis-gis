// SPDX-License-Identifier: AGPL-3.0-or-later
import { ownSelectionClauses, targetSelectionClause } from './chart-selection-target';

describe('targetSelectionClause', () => {
  it('matches every spelling when the target field is text', () => {
    expect(targetSelectionClause({ field: 'city' }, 'Café', 'string')).toEqual({
      field: 'city',
      op: 'equals-loose',
      value: 'Café',
    });
  });

  it.each(['number', 'date', 'boolean'] as const)('keeps the exact match for a %s field', (type) => {
    expect(targetSelectionClause({ field: 'f' }, '5.50', type)).toEqual({ field: 'f', op: '==', value: '5.50' });
  });

  it('keeps the exact match for a pick-many field', () => {
    expect(targetSelectionClause({ field: 'f' }, 'a', 'multi_select').op).toBe('==');
  });

  it('falls back to the exact match when the field type is not known', () => {
    expect(targetSelectionClause({ field: 'f' }, 'x').op).toBe('==');
    expect(targetSelectionClause({ field: 'f' }, 'x', undefined).op).toBe('==');
  });

  it('keeps an operator the author chose, whatever the type', () => {
    expect(targetSelectionClause({ field: 'f', op: 'contains' }, 'x', 'string').op).toBe('contains');
    expect(targetSelectionClause({ field: 'f', op: 'contains' }, 'x', 'number').op).toBe('contains');
  });

  it('selects the empty bucket as is-null, whatever the type', () => {
    expect(targetSelectionClause({ field: 'f' }, null, 'string')).toEqual({ field: 'f', op: 'is-null', value: '' });
    expect(targetSelectionClause({ field: 'f' }, null, 'number').op).toBe('is-null');
  });
});

describe('ownSelectionClauses', () => {
  it('matches every spelling for a text field', () => {
    expect(ownSelectionClauses('city', 'Café', 'string')).toEqual([{ field: 'city', op: 'equals-loose', value: 'Café' }]);
  });

  it.each(['number', 'date', 'boolean', 'multi_select'] as const)('leaves a %s field to the exact match', (type) => {
    expect(ownSelectionClauses('f', '5.50', type)).toBeUndefined();
  });

  it('keeps the loose match when the type is not known', () => {
    expect(ownSelectionClauses('f', 'x')?.[0]?.op).toBe('equals-loose');
  });
});

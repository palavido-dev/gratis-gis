// SPDX-License-Identifier: AGPL-3.0-or-later

import { applyPopupCodeLabels, popupNumberText } from '../app/items/[id]/map/popup-code-labels';

describe('applyPopupCodeLabels', () => {
  const labels = { franchise_name: { goodwill: 'Goodwill', st_vinnies: 'St. Vincent de Paul' } };
  it('swaps a stored code for its label', () => {
    expect(applyPopupCodeLabels({ franchise_name: 'goodwill', loc: 'Mall' }, labels)).toEqual({
      franchise_name: 'Goodwill',
      loc: 'Mall',
    });
  });
  it('keeps the stored value when there is no matching label', () => {
    expect(applyPopupCodeLabels({ franchise_name: 'other' }, labels)).toEqual({ franchise_name: 'other' });
  });
  it('leaves props alone with no labels', () => {
    const p = { a: 'x' };
    expect(applyPopupCodeLabels(p, undefined)).toBe(p);
  });
});

describe('popupNumberText', () => {
  const info = {
    codes: { cond: { '1': 'Good' } },
    fields: {
      cond: { type: 'number' as const, label: 'Condition' },
      area: { type: 'number' as const, label: 'Area', display: { decimals: 1, grouping: true } },
    },
  };
  it('keeps the pick-list label for a coded number', () => {
    expect(popupNumberText(info, { cond: 1 }, 'cond', 'Good', 'en')).toBeNull();
  });
  it('formats a plain number with the field setting and locale', () => {
    expect(popupNumberText(info, { area: 1234.56 }, 'area', 1234.56, 'pt-BR')).toBe('1.234,6');
  });
  it('ignores fields it knows nothing about', () => {
    expect(popupNumberText(undefined, { a: 1 }, 'a', 1, 'en')).toBeNull();
  });
});

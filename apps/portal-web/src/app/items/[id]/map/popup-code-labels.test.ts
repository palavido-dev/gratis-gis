// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';

import { applyPopupCodeLabels } from './popup-code-labels';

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

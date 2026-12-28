// SPDX-License-Identifier: AGPL-3.0-or-later
import { startingFormTitle } from './form-title';

const UNTITLED = 'Untitled form';

describe('startingFormTitle', () => {
  it('uses the item name for a form with no title of its own', () => {
    expect(startingFormTitle(undefined, 'Culvert inspection', UNTITLED)).toBe('Culvert inspection');
    expect(startingFormTitle('', 'Culvert inspection', UNTITLED)).toBe('Culvert inspection');
  });

  it('replaces the placeholder a form was saved with', () => {
    expect(startingFormTitle(UNTITLED, 'Culvert inspection', UNTITLED)).toBe('Culvert inspection');
  });

  it('keeps a title somebody wrote on the form, even when it differs from the item name', () => {
    expect(startingFormTitle('Culvert check (v2)', 'Culvert inspection', UNTITLED)).toBe('Culvert check (v2)');
  });

  it('falls back to the placeholder only when the item has no name either', () => {
    expect(startingFormTitle(undefined, '', UNTITLED)).toBe(UNTITLED);
    expect(startingFormTitle(UNTITLED, '  ', UNTITLED)).toBe(UNTITLED);
  });
});

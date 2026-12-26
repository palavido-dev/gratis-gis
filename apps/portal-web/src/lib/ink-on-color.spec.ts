// SPDX-License-Identifier: AGPL-3.0-or-later
import { inkOnColor } from './ink-on-color';

describe('inkOnColor', () => {
  it('picks dark text on mid-tone and light backgrounds, white on dark ones', () => {
    expect(inkOnColor('#f97316')).toBe('#111827');
    expect(inkOnColor('#fde047')).toBe('#111827');
    expect(inkOnColor('#1e3a8a')).toBe('#ffffff');
    expect(inkOnColor('#000000')).toBe('#ffffff');
  });

  it('keeps white for a colour it cannot read', () => {
    expect(inkOnColor('rgb(1,2,3)')).toBe('#ffffff');
    expect(inkOnColor('')).toBe('#ffffff');
  });
});

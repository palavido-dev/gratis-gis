// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseRequirementInput } from './gps-requirement-input';

describe('parseRequirementInput', () => {
  it('accepts a value at or below the collection requirement', () => {
    expect(parseRequirementInput('3', 5)).toEqual({ kind: 'ok', value: 3 });
    expect(parseRequirementInput('5', 5)).toEqual({ kind: 'ok', value: 5 });
  });

  it('reads a comma decimal', () => {
    expect(parseRequirementInput('2,5', 5)).toEqual({ kind: 'ok', value: 2.5 });
  });

  it('does not apply a looser value', () => {
    expect(parseRequirementInput('10', 5)).toEqual({ kind: 'tooLoose' });
  });

  it('clears on empty and refuses junk or out-of-range values', () => {
    expect(parseRequirementInput('  ', 5)).toEqual({ kind: 'clear' });
    expect(parseRequirementInput('abc', 5)).toEqual({ kind: 'invalid' });
    expect(parseRequirementInput('0', 5)).toEqual({ kind: 'invalid' });
    expect(parseRequirementInput('-1', 5)).toEqual({ kind: 'invalid' });
  });
});

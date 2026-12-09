// SPDX-License-Identifier: AGPL-3.0-or-later
import { codeVariants } from './code-variants.js';

describe('codeVariants', () => {
  it('lower-cases and trims', () => {
    expect(codeVariants('  MH-0042 ')).toEqual(['mh-0042']);
  });

  it('adds the EAN-13 form of a 12-digit UPC-A code', () => {
    expect(codeVariants('012345678905')).toEqual([
      '012345678905',
      '0012345678905',
    ]);
  });

  it('adds the UPC-A form of a 13-digit code with a leading zero', () => {
    expect(codeVariants('0012345678905')).toEqual([
      '0012345678905',
      '012345678905',
    ]);
  });

  it('leaves other numbers and mixed codes alone', () => {
    expect(codeVariants('1012345678905')).toEqual(['1012345678905']);
    expect(codeVariants('12345')).toEqual(['12345']);
    expect(codeVariants('A12345678901')).toEqual(['a12345678901']);
  });

  it('is empty for a blank code', () => {
    expect(codeVariants('   ')).toEqual([]);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { logSafe } from './log-safe.js';

describe('logSafe', () => {
  it('replaces line breaks and control characters', () => {
    expect(logSafe('a\r\nb\u001b[31mc')).toBe('a  b [31mc');
  });
  it('caps length and tolerates non-strings', () => {
    expect(logSafe('x'.repeat(500))).toHaveLength(200);
    expect(logSafe(undefined)).toBe('');
  });
});

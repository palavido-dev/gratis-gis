// SPDX-License-Identifier: AGPL-3.0-or-later
import { sanitizeOfflineMessage } from './offline-message.js';

describe('sanitizeOfflineMessage params', () => {
  it('keeps scalar params and drops nested values', () => {
    expect(
      sanitizeOfflineMessage({ code: 'a.b', params: { n: 1, s: 'x', ok: true, deep: { a: 1 } } }),
    ).toEqual({ code: 'a.b', params: { n: 1, s: 'x', ok: true } });
  });

  it('does not let a param key name an object internal', () => {
    const raw = JSON.parse('{"code":"a.b","params":{"__proto__":"x","constructor":"y","prototype":"z","k":"v"}}');
    const out = sanitizeOfflineMessage(raw);
    expect(out).toEqual({ code: 'a.b', params: { k: 'v' } });
    expect(Object.getPrototypeOf(out!.params)).toBe(Object.prototype);
  });
});

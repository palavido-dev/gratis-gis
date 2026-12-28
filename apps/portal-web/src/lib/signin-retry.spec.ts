// SPDX-License-Identifier: AGPL-3.0-or-later
import { RETRY_WINDOW_MS, shouldRetryCallback } from './signin-retry';

const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('shouldRetryCallback', () => {
  it('says yes once, then no inside the window, then yes again', () => {
    const s = store();
    expect(shouldRetryCallback(s, 1_000_000)).toBe(true);
    expect(shouldRetryCallback(s, 1_000_000 + 5_000)).toBe(false);
    expect(shouldRetryCallback(s, 1_000_000 + RETRY_WINDOW_MS + 1)).toBe(true);
  });
  it('says no without storage or when storage throws', () => {
    expect(shouldRetryCallback(null)).toBe(false);
    expect(
      shouldRetryCallback({ getItem: () => { throw new Error('blocked'); }, setItem: () => undefined }),
    ).toBe(false);
  });
});

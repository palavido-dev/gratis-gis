// SPDX-License-Identifier: AGPL-3.0-or-later

const RETRY_KEY = 'gg-signin-callback-retry';
export const RETRY_WINDOW_MS = 60_000;

interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Whether to start sign-in again after a failed callback. A callback that
 * fails after the person has already signed in at the provider (the sign-in
 * cookie was gone, a second tab started over, the page was open a long
 * while) is cured by starting again, because the provider still has their
 * session and completes without asking for anything. True once per window
 * per tab, and it records that it said yes, so a cause that does not go
 * away shows the message instead of looping.
 */
export function shouldRetryCallback(store: Store | null, now: number = Date.now()): boolean {
  if (store === null) return false;
  try {
    const last = Number(store.getItem(RETRY_KEY) ?? '0');
    if (now - last < RETRY_WINDOW_MS) return false;
    store.setItem(RETRY_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

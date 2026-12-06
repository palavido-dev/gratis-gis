// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'fs';
import { join } from 'path';

import { hasUsableSession, isSessionStale } from './session-state';

describe('session state', () => {
  const live = { user: { name: 'a' }, expires: 'x' };
  const dead = { ...live, error: 'RefreshAccessTokenError' };

  it('treats a session with an error as stale and unusable', () => {
    expect(isSessionStale(dead)).toBe(true);
    expect(hasUsableSession(dead)).toBe(false);
  });

  it('treats a healthy session as usable', () => {
    expect(isSessionStale(live)).toBe(false);
    expect(hasUsableSession(live)).toBe(true);
  });

  it('treats no session as neither stale nor usable', () => {
    expect(isSessionStale(null)).toBe(false);
    expect(hasUsableSession(undefined)).toBe(false);
  });

  // An expired session shows the normal signed-out header with its one
  // Sign in button. A second banner with its own button must not return.
  it('does not mount a separate expired-session banner', () => {
    const providers = readFileSync(join(__dirname, '../app/providers.tsx'), 'utf8');
    expect(providers).not.toMatch(/SessionExpiredNotice|session-expired-notice/);
  });
});

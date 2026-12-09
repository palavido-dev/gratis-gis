// SPDX-License-Identifier: AGPL-3.0-or-later
import { pageDrawsOwnSignIn, staleSignInHref } from './stale-sign-in-paths';

describe('stale sign-in paths', () => {
  it.each(['/', '/whats-new', '/feedback', '/credits', '/signin'])(
    '%s draws its own Sign in',
    (p) => expect(pageDrawsOwnSignIn(p)).toBe(true),
  );

  it.each(['/items', '/items/abc', '/admin', '/settings/notifications', '/maps/1', '/groups', '/profile'])(
    '%s needs the chrome to supply Sign in',
    (p) => expect(pageDrawsOwnSignIn(p)).toBe(false),
  );

  it('does not match look-alike prefixes', () => {
    expect(pageDrawsOwnSignIn('/credits-extra')).toBe(false);
  });

  it('builds a sign-in link that returns to the page', () => {
    expect(staleSignInHref('/items/a b')).toBe('/signin?callbackUrl=%2Fitems%2Fa%20b');
    expect(staleSignInHref('')).toBe('/signin?callbackUrl=%2F');
  });
});

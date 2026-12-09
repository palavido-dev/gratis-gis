// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pages that draw their own signed-out top bar, with its Sign in
 * button. On every other page the chrome supplies one when the
 * session has died, so exactly one Sign in is on screen.
 */
const OWN_SIGN_IN_PATHS = /^\/(?:whats-new|feedback|credits|signin|dev\/ux-fixture)(?:\/|$)/;

export function pageDrawsOwnSignIn(pathname: string): boolean {
  return pathname === '/' || OWN_SIGN_IN_PATHS.test(pathname);
}

export function staleSignInHref(pathname: string): string {
  return `/signin?callbackUrl=${encodeURIComponent(pathname || '/')}`;
}

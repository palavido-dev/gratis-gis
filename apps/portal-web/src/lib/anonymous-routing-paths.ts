// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The travel time (#857) paths a signed-out visitor may use through the
 * portal proxy. They are a separate module so a test can read them: the
 * proxy's route file may export only request handlers.
 *
 * Both routes are @Public() in portal-api, throttled, read no table and
 * return a yes/no or shapes only.
 */

/** GET: is travel time built and answering. Forwarded as is, no `public/` mirror. */
export function anonymousRoutingGet(suffix: string): string | null {
  return suffix === 'routing/status' ? suffix : null;
}

/** POST: draw the areas for a point. Exact path. */
export function anonymousRoutingPost(suffix: string): boolean {
  return suffix === 'routing/isochrone';
}

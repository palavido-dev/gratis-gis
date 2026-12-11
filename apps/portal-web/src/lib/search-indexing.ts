// SPDX-License-Identifier: AGPL-3.0-or-later
import { headers } from 'next/headers';
import { cache } from 'react';

import { publicApiFetch } from '@/lib/api';
import { getPortalUrl } from '@/lib/portal-url';
import { IS_PUBLIC_TEST_INSTANCE } from '@/lib/seo';
import { cloudScheme, hostRoutingOn, normalizeHost } from '@/lib/tenant-host';

/**
 * Whether the organization at this address lets search engines list its
 * open data pages (its "Allow search indexing" setting). Only asked where
 * each organization has its own address; a one-org install is not gated
 * by it. Any failure reads as "no": an org is never listed by accident.
 */
export async function orgSearchIndexingOn(): Promise<boolean> {
  return (await indexingAnswer()).enabled;
}

// One API call per request, however many of the helpers below ask.
const indexingAnswer = cache(async (): Promise<{ enabled: boolean; origin?: string }> => {
  if (!hostRoutingOn() || IS_PUBLIC_TEST_INSTANCE) return { enabled: false };
  try {
    const r = await publicApiFetch<{ enabled?: boolean; origin?: unknown }>(
      '/api/public/open/indexing',
    );
    return {
      enabled: r.enabled === true,
      ...(typeof r.origin === 'string' && r.origin ? { origin: r.origin.replace(/\/+$/, '') } : {}),
    };
  } catch {
    return { enabled: false };
  }
});

/**
 * The one address search engines should know this org by: its primary
 * address when the API names one (its verified custom domain, else its
 * own address under the base domain), otherwise the address of this
 * request. An org reachable at two addresses names the same one in
 * every canonical link, sitemap and robots.txt, so the pages are not
 * crawled twice.
 */
export async function primaryOrigin(): Promise<string> {
  return (await indexingAnswer()).origin ?? (await requestOrigin());
}

/** True when this request came to the org's primary address. */
export async function onPrimaryAddress(): Promise<boolean> {
  return (await primaryOrigin()) === (await requestOrigin());
}

/**
 * The origin crawlers see for this request: the org's own address where
 * addresses route to orgs, the configured portal URL otherwise.
 */
export async function requestOrigin(): Promise<string> {
  if (!hostRoutingOn()) return getPortalUrl();
  const host = normalizeHost((await headers()).get('x-forwarded-host'));
  return host ? `${cloudScheme()}://${host}` : getPortalUrl();
}

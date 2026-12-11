// SPDX-License-Identifier: AGPL-3.0-or-later
import { headers } from 'next/headers';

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
  if (!hostRoutingOn() || IS_PUBLIC_TEST_INSTANCE) return false;
  try {
    const r = await publicApiFetch<{ enabled?: boolean }>('/api/public/open/indexing');
    return r.enabled === true;
  } catch {
    return false;
  }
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

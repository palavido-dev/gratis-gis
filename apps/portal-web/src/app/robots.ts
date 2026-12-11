// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MetadataRoute } from 'next';
import { getPortalUrl } from '@/lib/portal-url';
import { hostRoutingOn } from '@/lib/tenant-host';
import { onPrimaryAddress, orgSearchIndexingOn, primaryOrigin } from '@/lib/search-indexing';

// Per request: the answer depends on the address and the org's setting.
export const dynamic = 'force-dynamic';

/**
 * robots.txt generator (#SEO).  Next.js serves this at /robots.txt
 * automatically.  Lets crawlers index the public surface (landing,
 * /credits, /whats-new, /help/*), discourages crawling of the
 * authenticated workspace (item / form / admin routes), and points
 * at the sitemap so search engines can enumerate the public pages
 * in one request rather than discovering them by random crawl.
 *
 * Sitemap URL is built from NEXT_PUBLIC_PORTAL_URL so a self-host
 * deployment under its own origin still produces a valid absolute
 * sitemap reference -- relative sitemap URLs are technically legal
 * but several crawlers (Bing, Yandex) handle them poorly.
 */
export default async function robots(): Promise<MetadataRoute.Robots> {
  // Routed by address, an organization is indexed only when its admin
  // turned on "Allow search indexing", and then only its open data
  // pages (and their sitemap). Everything else stays closed.
  if (hostRoutingOn()) {
    if (!(await orgSearchIndexingOn())) return { rules: [{ userAgent: '*', disallow: '/' }] };
    const origin = await primaryOrigin();
    return {
      rules: [{ userAgent: '*', allow: ['/open', '/open/'], disallow: ['/'] }],
      // Only the primary address lists the sitemap. Another address of
      // the same org stays crawlable so a crawler sees the canonical
      // link to the primary one.
      ...((await onPrimaryAddress()) ? { sitemap: `${origin}/sitemap.xml` } : {}),
      host: origin,
    };
  }
  const base = getPortalUrl();
  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', '/credits', '/whats-new', '/help', '/help/', '/open', '/open/'],
        // Auth-gated workspace surfaces are noise for search engines
        // and surfacing item ids in SERP would also leak share-link
        // shape.  Block them explicitly so a crawler that finds a
        // deep link from a backlink doesn't try to follow it.
        disallow: [
          '/items/',
          '/forms/',
          '/groups/',
          '/admin/',
          '/profile/',
          '/settings/',
          '/recently-deleted/',
          '/print/',
          '/field/',
          '/signin',
          '/api/',
        ],
      },
    ],
    sitemap: `${base}/sitemap.xml`,
    host: base,
  };
}

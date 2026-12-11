// SPDX-License-Identifier: AGPL-3.0-or-later
import { hostRoutingOn } from '@/lib/tenant-host';
import type { MetadataRoute } from 'next';
import { loadAllDocs } from '@/lib/help/content';
import { portalUrl } from '@/lib/portal-url';
import { IS_PUBLIC_TEST_INSTANCE } from '@/lib/seo';
import { publicApiFetch } from '@/lib/api';
import { getPortalFeatures } from '@/lib/portal-features';
import { onPrimaryAddress, orgSearchIndexingOn, primaryOrigin } from '@/lib/search-indexing';

/**
 * sitemap.xml generator (#SEO).  Next.js serves this at
 * /sitemap.xml automatically.  Lists every public, indexable
 * page so search engines can enumerate them in one request:
 *
 *   - / (landing)
 *   - /credits              (third-party attribution)
 *   - /whats-new            (full user-visible history)
 *   - /help                 (help index)
 *   - /help/<slug>          (every doc under content/help/)
 *   - /open, /open/<id>     (open data pages, one-org installs only)
 *
 * Auth-gated routes are excluded; robots.ts disallows them
 * explicitly.  lastModified for help docs comes from frontmatter
 * `lastUpdated` when present; otherwise the build time is used so
 * crawlers still see a reasonable freshness signal.
 */
// Built per request: the open data entries come from the API, which is
// not running when the web app is built.
export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // A public test instance keeps every page out of search (see
  // lib/seo.ts), so it lists none. A sitemap of noindex pages would
  // send search engines mixed signals.
  if (IS_PUBLIC_TEST_INSTANCE) return [];
  // Routed by address, nothing is listed until the org turns indexing
  // on, and then only its open data pages.
  if (hostRoutingOn()) {
    if (!(await orgSearchIndexingOn())) return [];
    // One address per org: another address of the same org lists nothing.
    if (!(await onPrimaryAddress())) return [];
    return openDataEntries(await primaryOrigin());
  }
  const now = new Date();
  const staticEntries: MetadataRoute.Sitemap = [
    {
      url: portalUrl('/'),
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 1.0,
    },
    {
      url: portalUrl('/credits'),
      lastModified: now,
      changeFrequency: 'monthly',
      priority: 0.4,
    },
    {
      url: portalUrl('/whats-new'),
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 0.7,
    },
    {
      url: portalUrl('/help'),
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 0.9,
    },
  ];

  // Pull every help doc and emit one entry per slug.  loadAllDocs
  // already filters and sorts them; here we just project to the
  // sitemap shape.  Skip the index doc (slug === 'index') so we
  // don't duplicate the /help entry above.
  let docEntries: MetadataRoute.Sitemap = [];
  try {
    const docs = await loadAllDocs();
    docEntries = docs
      .filter((d) => d.slug !== 'index')
      .map((d) => {
        const lastUpdatedRaw = (
          d.frontmatter as { lastUpdated?: string }
        ).lastUpdated;
        const lastModified = lastUpdatedRaw
          ? new Date(lastUpdatedRaw)
          : now;
        return {
          url: portalUrl(`/help/${d.slug}`),
          lastModified: Number.isFinite(lastModified.getTime())
            ? lastModified
            : now,
          changeFrequency: 'monthly' as const,
          priority: 0.7,
        };
      });
  } catch {
    // Content tree missing (unusual in prod, occasional in CI):
    // emit the static entries anyway so the sitemap is still
    // valid rather than failing the build.
  }

  return [...staticEntries, ...docEntries, ...(await openDataEntries())];
}

/**
 * The open data catalog and every open dataset page. On a one-org
 * install, or at an org's own address (`origin`) whose setting is on.
 * An API that is down leaves them out rather than failing the sitemap.
 */
async function openDataEntries(origin?: string): Promise<MetadataRoute.Sitemap> {
  const url = (path: string): string => (origin ? `${origin}${path}` : portalUrl(path));
  try {
    if (origin === undefined && (await getPortalFeatures()).multiTenant) return [];
    const out: MetadataRoute.Sitemap = [
      { url: url('/open'), changeFrequency: 'weekly', priority: 0.8 },
    ];
    // At most 1,000 datasets (10 pages of 100); a sitemap this size is
    // plenty for one org.
    for (let page = 0; page < 10; page++) {
      const cat = await publicApiFetch<{
        total: number;
        items: Array<{ id: string; updatedAt: string }>;
      }>(`/api/public/open/catalog?limit=100&offset=${page * 100}`);
      for (const it of cat.items) {
        const d = new Date(it.updatedAt);
        out.push({
          url: url(`/open/${it.id}`),
          ...(Number.isFinite(d.getTime()) ? { lastModified: d } : {}),
          changeFrequency: 'weekly',
          priority: 0.6,
        });
      }
      if ((page + 1) * 100 >= cat.total || cat.items.length === 0) break;
    }
    return out;
  } catch {
    return [];
  }
}

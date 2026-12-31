// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import type { ItemType } from '@gratis-gis/shared-types';
import { authOptions } from '@/lib/auth';
import { getPortalUrl } from '@/lib/portal-url';
import { serializeJsonLd } from '@/lib/json-ld';
import { isSessionStale } from '@/lib/session-state';
import { loadWhatsNewEntries } from '@/lib/whats-new';
import { PublicLanding } from './public-landing';
import { OrgFinder } from './org-finder';
import { MyOrganizationsPage } from './my-organizations-page';
import { fetchMyOrganizations } from '@/lib/my-organizations';
import { classifyHost, hostRoutingOn, isCustomHostShape } from '@/lib/tenant-host';
import { apiFetch, forwardedForHeader, hasSession } from '@/lib/api';
import { isCustomHostRequest } from '@/lib/custom-host';
import { GG_VERSION } from '@/lib/version';
import { IS_PUBLIC_TEST_INSTANCE } from '@/lib/seo';
import { getPortalFeatures } from '@/lib/portal-features';
import { landingOrgSlug, withOrgQuery } from '@/lib/public-org';

// The canonical link for the home page only. Declared in the root
// layout it was inherited by every page that did not set its own, so
// /credits and /whats-new told crawlers they were copies of /.
//
// A public test instance (PUBLIC_TESTING=1, the project's demo) shows
// the same project pitch as the project website. Left indexable, its
// home page competes with that website for the project's own name, so
// it asks search engines to skip it and follow its links instead. The
// root layout does the same for every other page on such an instance.

export const metadata: Metadata = IS_PUBLIC_TEST_INSTANCE
  ? { robots: { index: false, follow: true } }
  : { alternates: { canonical: '/' } };

/**
 * SoftwareApplication JSON-LD for the landing page (#SEO).  Makes
 * GratisGIS eligible for Google's software rich-result treatment
 * (screenshot, free tag, license, repo link in the SERP card).
 * The payload mirrors the openGraph metadata in layout.tsx so the
 * search engine has consistent signals across surfaces.  Inlined
 * here rather than in a shared lib because it's only meaningful on
 * the apex page; sub-routes shouldn't impersonate the application
 * description.
 */
const RELEASE_VERSION = /^v?(\d+\.\d+\.\d+)/.exec(GG_VERSION)?.[1] ?? null;

function landingJsonLd() {
  const base = getPortalUrl();
  return {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'GratisGIS',
    description:
      'Self-hosted GIS portal, native iPhone and Android field apps, and QGIS plugin. Forms, field collection and the portal are ready for real work. Built on PostGIS, MapLibre, and Next.js.',
    url: base,
    applicationCategory: 'BusinessApplication',
    applicationSubCategory: 'Geographic Information System',
    operatingSystem: 'Web, Linux server',
    license: 'https://www.gnu.org/licenses/agpl-3.0.html',
    // From the build, so it cannot go stale on the next release. A
    // dev build has no release number and leaves the field out.
    ...(RELEASE_VERSION ? { softwareVersion: RELEASE_VERSION } : {}),
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
    author: {
      '@type': 'Organization',
      name: 'GratisGIS contributors',
      url: 'https://github.com/palavido-dev/gratis-gis',
    },
    codeRepository: 'https://github.com/palavido-dev/gratis-gis',
    programmingLanguage: ['TypeScript', 'SQL'],
    keywords: [
      'open source GIS',
      'self-hosted GIS portal',
      'web GIS',
      'PostGIS',
      'MapLibre',
      'geospatial portal',
      'web map server',
      'offline field data collection',
      'spatial data sharing',
    ].join(', '),
  };
}

export default async function HomePage(
  props: {
    searchParams?: Promise<{ preview?: string; org?: string | string[] }>;
  }
) {
  const searchParams = await props.searchParams;
  // Routed by address: the shared address (`app.` or the bare base
  // domain) offers to find an organization, an org's own address shows
  // that org, and any other address is not found.
  if (hostRoutingOn()) {
    const kind = classifyHost((await headers()).get('x-forwarded-host'));
    if (kind.kind === 'base' || (kind.kind === 'reserved' && kind.label === 'app')) {
      // Signed in at the shared address: the person's own organizations.
      const mine = kind.kind === 'reserved' ? await fetchMyOrganizations() : [];
      if (mine.length > 0) return <MyOrganizationsPage orgs={mine} />;
      return <OrgFinder />;
    }
    // An org's own address passes here; the API answers 404 (below) for
    // a name no org has verified.
    if (kind.kind !== 'tenant' && !(kind.kind === 'other' && isCustomHostShape(kind.host))) notFound();
  }
  const session = await getServerSession(authOptions);

  // A guest has no lists of the organization and no use for its landing
  // page; their home is what was shared with them (as /items sends them).
  const onCustomHost = isCustomHostRequest(await headers());
  const signedInHere = onCustomHost
    ? await hasSession()
    : Boolean(session && !isSessionStale(session));
  if (hostRoutingOn() && signedInHere) {
    const me = await apiFetch<{ orgRole?: string }>('/api/users/me').catch(() => null);
    if (me?.orgRole === 'guest') redirect('/shared-with-me');
  }

  // #274: / always shows the public landing now, including for
  // authenticated visitors. This keeps the apex domain consistent
  // for every visitor (open-source marketing + the org's public
  // items) and gives signed-in folks an "Open my items" CTA that
  // takes them into their workspace. The previous tile-grid
  // dashboard ("Hey {name}, what would you like to do?") was a
  // lightweight redirect surface that doesn't earn its place when
  // the items list, top-bar nav, and per-item deep links are all
  // one click from anywhere else in the app.
  //
  // #255: ?preview=project remains as a dev override for forcing
  // the open-source project section on regardless of the
  // NEXT_PUBLIC_PROJECT_LANDING build flag (useful for layout
  // checks on prod before flipping the per-tenant flag).
  const previewProject = searchParams?.preview === 'project';
  const [data, whatsNew] = await Promise.all([
    // The org this landing shows. A one-organization install always
    // shows its own, so the slug is passed on only when the install
    // serves many; without one that install shows the fallback below.
    loadLandingData(
      landingOrgSlug(searchParams, (await getPortalFeatures()).multiTenant),
    ),
    // Cap at 5 entries so the landing card stays compact; the
    // full history (and release grouping) lives at /whats-new.
    loadWhatsNewEntries(5),
  ]);
  return (
    <>
      {/* JSON-LD ships before the component so crawlers (which often
          read top-of-DOM before paint) pick it up reliably.  The
          script tag itself is invisible. */}
      {IS_PUBLIC_TEST_INSTANCE ? null : (
        <script
          type="application/ld+json"
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{
            __html: serializeJsonLd(landingJsonLd()),
          }}
        />
      )}
      <PublicLanding
        data={data}
        whatsNew={whatsNew}
        forceProjectSection={previewProject}
        isAuthenticated={onCustomHost ? signedInHere : !!session}
        sessionStale={isSessionStale(session)}
      />
    </>
  );
}

/**
 * Fetches landing config + public items for unauthenticated
 * visitors. Hits the portal-api's public endpoint, which doesn't
 * require a session. On failure (API down, no orgs seeded, etc.)
 * falls back to a minimal zero-items payload so the page still
 * renders with a sensible default.
 */
async function loadLandingData(orgSlug: string | undefined): Promise<
  React.ComponentProps<typeof PublicLanding>['data']
> {
  const base =
    process.env.PORTAL_API_URL ??
    process.env.NEXT_PUBLIC_PORTAL_API_URL ??
    'http://localhost:4000';
  // Routed by address, an address with no org behind it is a 404, not
  // a made-up landing page.
  const routed = hostRoutingOn();
  let unknownAddress = false;
  try {
    const url = withOrgQuery(`${base.replace(/\/$/, '')}/api/public/landing`, orgSlug);
    const res = await fetch(url, {
      // Server-to-server call; always fresh data (no Next cache)
      // since the admin might have just flipped a toggle.
      cache: 'no-store',
      // The visitor's address, so the per-address rate limit counts
      // this visitor and not every visitor at once.
      headers: await forwardedForHeader(),
    });
    if (routed && res.status === 404) {
      unknownAddress = true;
      throw new Error('no organization at this address');
    }
    if (!res.ok) throw new Error(`landing fetch ${res.status}`);
    return (await res.json()) as React.ComponentProps<
      typeof PublicLanding
    >['data'];
  } catch {
    if (unknownAddress) notFound();
    return {
      org: {
        slug: 'gratisgis',
        name: 'GratisGIS',
        title: 'GratisGIS',
        subtitle: null,
        heroImageUrl: null,
        showPublicItems: false,
      },
      items: [],
    };
  }
}

// Narrow helper for ItemType usage by callers; referenced to keep
// TypeScript from pruning the import when the shape is passed
// straight through to <PublicLanding>.
export type _LandingItemType = ItemType;

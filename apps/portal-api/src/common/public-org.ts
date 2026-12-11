// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Organization } from '@prisma/client';
import { Prisma } from '@prisma/client';

import type { PrismaService } from '../prisma/prisma.service.js';
import { currentHost } from './tenant-host.js';
import { isMultiTenant } from './tenancy.js';
import { normalizeOrgState, orgStateAllows } from '../org-state/org-state.js';

/**
 * Which organization a public (signed-out) request is about.
 *
 * This is the one place that answers that question. Naming the org a
 * new way (for example from the request's host name) is a new field
 * on PublicOrgLookup and a change here; the rules below stay put.
 *
 * On an install that routes by address, the request's own address
 * names the org (see tenant-host.ts) and `?org=` may only repeat it.
 * Otherwise the caller names the org with `?org=<slug>`:
 * - A slug that matches an org returns that org, in either mode.
 * - A slug that matches nothing returns null (the caller answers 404).
 * - No slug: in single mode, the install's organization (the oldest
 *   one), as before. In multi mode, null: a request that does not say
 *   which org it is for gets nothing, never "the first org".
 */
export type PublicOrgLookup = {
  /** The `org` query value, as the route received it. */
  slug?: string | undefined;
};

type OrgPrisma = Pick<PrismaService, 'organization'>;

/**
 * What a public page may know about an organization: the fields
 * `gg_org_by_slug()` hands back. In multi mode the organization table
 * shows a caller only its own row, so another org's page (and any page
 * an anonymous visitor opens) is read through that function.
 */
export type PublicOrg = Pick<
  Organization,
  | 'id'
  | 'slug'
  | 'name'
  | 'state'
  | 'landingTitle'
  | 'landingSubtitle'
  | 'landingHeroImageUrl'
  | 'landingShowPublicItems'
  | 'landingFeaturedItemIds'
  | 'embedOrigins'
  | 'searchIndexing'
>;

type OrgBySlugRow = {
  id: string;
  slug: string;
  name: string;
  state: string;
  landing_title: string | null;
  landing_subtitle: string | null;
  landing_hero_image_url: string | null;
  landing_show_public_items: boolean;
  landing_featured_item_ids: string[];
  embed_origins: string[];
  search_indexing: boolean;
};

/**
 * One organization's public fields, found by slug. Multi mode asks the
 * database function that the lock leaves open for this; single mode
 * reads the table, as it always has.
 */
export async function publicOrgById(
  prisma: Pick<PrismaService, 'organization' | '$queryRaw'>,
  id: string,
): Promise<PublicOrg | null> {
  if (!isMultiTenant()) {
    return prisma.organization.findFirst({ where: { id } });
  }
  const rows = await prisma.$queryRaw<OrgBySlugRow[]>(
    Prisma.sql`SELECT * FROM gg_org_by_id(${id}::uuid)`,
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

export async function publicOrgBySlug(
  prisma: Pick<PrismaService, 'organization' | '$queryRaw'>,
  slug: string,
): Promise<PublicOrg | null> {
  if (!isMultiTenant()) {
    return prisma.organization.findFirst({ where: { slug } });
  }
  const rows = await prisma.$queryRaw<OrgBySlugRow[]>(
    Prisma.sql`SELECT * FROM gg_org_by_slug(${slug})`,
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

function fromRow(r: OrgBySlugRow): PublicOrg {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    state: r.state,
    landingTitle: r.landing_title,
    landingSubtitle: r.landing_subtitle,
    landingHeroImageUrl: r.landing_hero_image_url,
    landingShowPublicItems: r.landing_show_public_items,
    landingFeaturedItemIds: r.landing_featured_item_ids,
    embedOrigins: r.embed_origins,
    searchIndexing: r.search_indexing,
  };
}

export async function resolvePublicOrg(
  prisma: Pick<PrismaService, 'organization' | '$queryRaw'>,
  lookup: PublicOrgLookup,
): Promise<PublicOrg | null> {
  const slug = typeof lookup.slug === 'string' ? lookup.slug.trim() : '';
  // A request sent to an org's own address is about that org. A
  // `?org=` that names another one is a mistake or an attempt to read
  // across, and gets no organization at all.
  const host = currentHost();
  if (host !== undefined) {
    if (slug.length > 0 && slug !== host.slug) return null;
    const org = await publicOrgById(prisma, host.orgId);
    // Public pages of an org whose state does not allow them (suspended,
    // setting up, being deleted) read as not found.
    if (org && !orgStateAllows(normalizeOrgState(org.state), 'public')) return null;
    return org;
  }
  if (slug.length > 0) {
    const org = await publicOrgBySlug(prisma, slug);
    // Many-org installs: an org whose state refuses public pages
    // (suspended, provisioning, deleting) reads as not found.
    if (org && isMultiTenant() && !orgStateAllows(normalizeOrgState(org.state), 'public')) {
      return null;
    }
    return org;
  }
  if (isMultiTenant()) return null;
  return installOrg(prisma);
}

/**
 * The install's own organization in single mode: the oldest one.
 * Only for places where single mode has always meant "the org of this
 * install". Multi mode code must not call it.
 */
export async function installOrg(prisma: OrgPrisma): Promise<Organization | null> {
  return prisma.organization.findFirst({ orderBy: { createdAt: 'asc' } });
}

// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A stand-in for the `$queryRaw` that the multi-mode public org lookups
// call (`gg_org_by_slug`, `gg_org_by_id`), for unit specs whose Prisma
// is a plain object. It reads the one bound value, finds the org with
// the caller's `find`, and answers in the function's column names.

import type { Prisma } from '@prisma/client';

type OrgLike = {
  id?: string;
  slug?: string;
  name?: string;
  state?: string;
  landingTitle?: string | null;
  landingSubtitle?: string | null;
  landingHeroImageUrl?: string | null;
  landingShowPublicItems?: boolean;
  landingFeaturedItemIds?: string[];
  embedOrigins?: string[];
  searchIndexing?: boolean;
};

export function orgQueryRaw(
  find: (key: { slug?: string; id?: string }) => OrgLike | null | undefined,
): <T>(query: Prisma.Sql) => Promise<T> {
  return (async (query: Prisma.Sql) => {
    const byId = query.strings.join('?').includes('gg_org_by_id');
    const value = String(query.values[0]);
    const org = find(byId ? { id: value } : { slug: value });
    if (!org) return [];
    return [
      {
        id: org.id,
        slug: org.slug,
        name: org.name,
        state: org.state ?? 'active',
        landing_title: org.landingTitle ?? null,
        landing_subtitle: org.landingSubtitle ?? null,
        landing_hero_image_url: org.landingHeroImageUrl ?? null,
        landing_show_public_items: org.landingShowPublicItems ?? true,
        landing_featured_item_ids: org.landingFeaturedItemIds ?? [],
        embed_origins: org.embedOrigins ?? [],
        search_indexing: org.searchIndexing ?? false,
      },
    ];
  }) as never;
}

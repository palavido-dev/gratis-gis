// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PrismaService } from '../prisma/prisma.service.js';
import { runAsSystem } from './tenant-context.js';
import { hostRoutingEnabled, orgBaseUrl } from './tenant-host.js';

/**
 * The origin for a link to something that belongs to the org with this
 * id, for work that is not serving that org's request (a queued email,
 * a script run). The org's own address on an install that routes by
 * address, the one configured URL otherwise.
 *
 * Answers from a short cache: a slug changes rarely and only through
 * the operator, and a link written a minute late with the old slug
 * still lands on the 90 day redirect.
 */
const CACHE_MS = 60_000;
const CACHE_MAX = 5_000;
const slugs = new Map<string, { at: number; slug: string | null }>();

export async function orgBaseUrlForOrgId(
  prisma: Pick<PrismaService, 'organization'>,
  orgId: string,
): Promise<string> {
  if (!hostRoutingEnabled()) return orgBaseUrl(undefined);
  const hit = slugs.get(orgId);
  let slug: string | null;
  if (hit && Date.now() - hit.at < CACHE_MS) {
    slug = hit.slug;
  } else {
    const row = await runAsSystem('org-links', async () =>
      await prisma.organization.findFirst({ where: { id: orgId }, select: { slug: true } }),
    );
    slug = row?.slug ?? null;
    if (slugs.size >= CACHE_MAX) slugs.clear();
    slugs.set(orgId, { at: Date.now(), slug });
  }
  return orgBaseUrl(slug ?? undefined);
}

/** Tests only. */
export function resetOrgLinksForTests(): void {
  slugs.clear();
}

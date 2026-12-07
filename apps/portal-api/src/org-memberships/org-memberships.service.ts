// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { runAsAnonymous } from '../common/tenant-context.js';
import { orgBaseUrl } from '../common/tenant-host.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type Membership = { slug: string; name: string; url: string | null };

/**
 * The organizations one login belongs to, for the switcher and the
 * shared address. The lookup is the one narrow database function that
 * reads member rows across organizations (gg_memberships_for_subject):
 * a verified token subject in, slug and display name out.
 */
@Injectable()
export class OrgMembershipsService {
  constructor(private readonly prisma: PrismaService) {}

  async forSubject(subject: string): Promise<Membership[]> {
    if (subject === '') return [];
    // Stamped as anonymous: no organization, but not unstamped, which is
    // what the function asks for. The function reads across organizations
    // with its owner's rights; the caller keeps none.
    const rows = await runAsAnonymous(async () =>
      await this.prisma.$queryRaw<Array<{ slug: string; name: string }>>(
        Prisma.sql`SELECT slug, name FROM gg_memberships_for_subject(${subject})`,
      ),
    );
    return rows.map((r) => ({ slug: r.slug, name: r.name, url: orgBaseUrl(r.slug) }));
  }
}

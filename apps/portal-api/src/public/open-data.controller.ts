// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, NotFoundException, Param, Query, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { Public } from '../auth/public.decorator.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { layerDefs } from '../org-export/export-builder.js';
import { absoluteBase } from './ogc/url.js';
import { PUBLIC_TIER_SELECT } from './public-geo-limit.js';
import { publicListScope } from '../common/list-scope.js';
import { installOrg } from '../common/public-org.js';
import { currentHost, hostRoutingEnabled, orgBaseUrl, tenantOrigin, tenantScheme } from '../common/tenant-host.js';
import { Prisma } from '@prisma/client';
import { OPEN_DOWNLOAD_FORMATS } from './open-download-core.js';

/**
 * What the public dataset page (/open/<id>) shows, in one call.
 *
 * Only an item that is a public, not trashed data layer with the open
 * data flag answers; anything else is a 404 that reads as "no such
 * item". The answer is a curated shape, not the item row: no owner, no
 * shares, no settings.
 */
@ApiTags('public')
@Controller('public/open')
export class OpenDataController {
  /** Tag counts per org (key '' for a one-org install), kept for a minute. */
  private readonly tagCache = new Map<string, { tags: Array<{ name: string; count: number }>; until: number }>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The org's open data catalog: every open data layer, with search,
   * a tag filter and the tags with counts. `?org=<slug>` names the org
   * on an install that serves many; an org's own address needs none.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('catalog')
  async catalog(
    @Query('org') orgSlug?: string,
    @Query('q') q?: string,
    @Query('tag') tag?: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    const { org, scope } = await publicListScope(this.prisma, { slug: orgSlug });
    const limit = Math.min(Math.max(Math.floor(Number(limitRaw)) || 24, 1), 100);
    const offset = Math.max(Math.floor(Number(offsetRaw)) || 0, 0);
    const needle = typeof q === 'string' ? q.trim().slice(0, 100) : '';
    const tagFilter = typeof tag === 'string' ? tag.trim().slice(0, 100) : '';
    const base = {
      // No scope: a one-organization install, where every public layer is its own.
      ...(scope ? { orgId: scope.orgId } : {}),
      type: 'data_layer' as const,
      access: 'public' as const,
      openData: true,
      deletedAt: null,
    };
    const where = {
      ...base,
      ...(needle
        ? {
            OR: [
              { title: { contains: needle, mode: 'insensitive' as const } },
              { description: { contains: needle, mode: 'insensitive' as const } },
              { tags: { has: needle } },
            ],
          }
        : {}),
      ...(tagFilter ? { tags: { has: tagFilter } } : {}),
    };
    const [total, rows, tagRows] = await Promise.all([
      this.prisma.item.count({ where }),
      this.prisma.item.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          title: true,
          description: true,
          tags: true,
          license: true,
          updatedAt: true,
          data: true,
        },
      }),
      this.topTags(scope?.orgId ?? '', base),
    ]);
    const tags = tagRows;
    return {
      org: org
        ? {
            slug: org.slug,
            name: org.name,
            title: org.landingTitle ?? org.name,
            subtitle: org.landingSubtitle ?? null,
          }
        : { slug: '', name: '', title: '', subtitle: null },
      total,
      limit,
      offset,
      tags,
      items: rows.map((r) => {
        const defs = layerDefs(r.data);
        return {
          id: r.id,
          title: r.title,
          description: (r.description ?? '').slice(0, 280),
          tags: r.tags ?? [],
          license: r.license,
          updatedAt: r.updatedAt,
          layerCount: defs.length,
          geometryTypes: [...new Set(defs.map((l) => l.geometryType).filter(Boolean))],
        };
      }),
    };
  }

  /**
   * Whether this address's org lets search engines list its open data
   * pages (the org's "Allow search indexing" setting). The web app asks
   * it to write robots.txt, the sitemap and the pages' robots tags. An
   * address with no org, or an org that has not turned it on, answers
   * false.
   */
  /**
   * The org's most used tags with their counts. Reads the tags of up to
   * 5,000 rows, so the answer is kept for a minute per org instead of
   * being rebuilt on every catalog request.
   */
  private async topTags(
    orgKey: string,
    base: Prisma.ItemWhereInput,
  ): Promise<Array<{ name: string; count: number }>> {
    const hit = this.tagCache.get(orgKey);
    if (hit && hit.until > Date.now()) return hit.tags;
    const rows = await this.prisma.item.findMany({ where: base, select: { tags: true }, take: 5000 });
    const counts = new Map<string, number>();
    for (const r of rows) for (const t of r.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
    const tags = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 50)
      .map(([name, count]) => ({ name, count }));
    if (this.tagCache.size >= 500) this.tagCache.clear();
    this.tagCache.set(orgKey, { tags, until: Date.now() + 60_000 });
    return tags;
  }

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @Get('indexing')
  async indexing(@Query('org') orgSlug?: string) {
    // Like every public list: an unknown org, or none named in a
    // many-org install, is a 404; the web app reads that as off.
    const { org } = await publicListScope(this.prisma, { slug: orgSlug });
    const own = org ?? (await installOrg(this.prisma));
    const enabled = own?.searchIndexing === true;
    // Where addresses route to orgs, also say which address is the org's
    // primary one, so an org served at two addresses names one in its
    // canonical links, sitemap and robots.txt: its verified custom
    // domain when it has one, else its own address under the base domain.
    if (!enabled || !own || !hostRoutingEnabled()) return { enabled };
    const rows = await this.prisma.$queryRaw<Array<{ host: string | null }>>(
      Prisma.sql`SELECT gg_org_primary_host(${own.id}::uuid) AS host`,
    );
    const custom = rows[0]?.host;
    if (custom) return { enabled, origin: `${tenantScheme()}://${custom}` };
    // Without a base domain orgBaseUrl would fall back to the platform's
    // own address, which is not this org's: name none and let the web app
    // use the address of the request.
    return tenantOrigin(own.slug) ? { enabled, origin: orgBaseUrl(own.slug) } : { enabled };
  }

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id')
  async dataset(@Param('id') id: string, @Req() req: Request) {
    if (!isUuidShape(id)) throw new NotFoundException('Item not found');
    const open = {
      id,
      type: 'data_layer' as const,
      access: 'public' as const,
      openData: true,
      deletedAt: null,
    };
    // At an org's own address only that org's datasets exist.
    const host = currentHost();
    const where = host ? { ...open, orgId: host.orgId } : open;
    const item = await this.prisma.item.findFirst({
      where,
      select: {
        id: true,
        title: true,
        description: true,
        tags: true,
        license: true,
        createdAt: true,
        updatedAt: true,
        bbox: true,
        data: true,
        ...PUBLIC_TIER_SELECT,
      },
    });
    if (!item) throw new NotFoundException('Item not found');
    const org = await runAsSystem('open-data-org-name', async () =>
      this.prisma.organization.findFirst({
        where: { id: item.orgId },
        select: { name: true, slug: true },
      }),
    );
    const base = absoluteBase(req);
    const clipped = Boolean(item.publicGeoBoundaryId);
    const defs = layerDefs(item.data);
    const layers = defs.map((l) => {
      const collection = defs.length === 1 ? item.id : `${item.id}__${l.id}`;
      // The engine does not clip a table, so a clipped item's tables are
      // not offered (the download route refuses them too).
      const offered = !(clipped && l.geometryType === null);
      return {
        id: l.id,
        name: l.name,
        offered,
        geometryType: l.geometryType,
        fields: l.fields.map((f) => ({ name: f.name, label: f.label, type: f.type })),
        downloads: offered
          ? OPEN_DOWNLOAD_FORMATS.map((format) => ({
              format,
              href: `${base}/api/public/open/items/${item.id}/layers/${encodeURIComponent(l.id)}/download?format=${format}`,
            }))
          : [],
        api: {
          ogcCollection: `${base}/api/public/ogc/collections/${collection}`,
          ogcItems: `${base}/api/public/ogc/collections/${collection}/items`,
          geojson: `${base}/api/public/items/${item.id}/layers/${encodeURIComponent(l.id)}/geojson`,
        },
      };
    });
    return {
      id: item.id,
      title: item.title,
      description: item.description,
      tags: item.tags ?? [],
      license: item.license,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      bbox: item.bbox?.length === 4 ? item.bbox : null,
      org: org ? { name: org.name, slug: org.slug } : null,
      layers,
      links: {
        page: `${base}/open/${item.id}`,
        ogcLandingPage: `${base}/api/public/ogc`,
      },
    };
  }
}

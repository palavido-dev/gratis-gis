// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Put,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import { AdminGuard } from '../admin/admin.guard.js';
import { isAdminTierLocked } from '../admin/admin-tier-lock.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { OperatorOrgGuard } from '../backup/operator-org.js';
import { runAsSystem } from '../common/tenant-context.js';
import { extractBytes, geofabrikOutlines, geofabrikRegions } from '../geocoder/geocoder-regions.js';
import type { GeocoderRefresh } from '../geocoder/geocoder-settings.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { IsochroneInputError, parseIsochroneInput } from './isochrone.js';
import { readRoutingSetting, writeRoutingSetting, type RoutingSettings } from './routing-settings.js';
import { routingAnswers, routingBase, RoutingService } from './routing.service.js';

/**
 * Largest total download one build may start from, until bigger builds
 * are measured. West Virginia is about 100 MB. Override with
 * ROUTING_MAX_EXTRACT_BYTES.
 */
export function maxExtractBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ROUTING_MAX_EXTRACT_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 1024 * 1024 * 1024;
}

/** A download size, or null when Geofabrik does not answer. */
async function sizeOf(url: string): Promise<number | null> {
  try {
    return (await extractBytes(url)) ?? null;
  } catch {
    return null;
  }
}

/** Most regions in one build. A few states is fine; a continent is not a click away. */
const MAX_REGIONS = 8;

export interface RoutingAdminView {
  /** PORTAL_LOCK_ADMIN_TIER: the page is read-only. */
  locked: boolean;
  /** ROUTING_URL is set, so the portal can reach an engine at all. */
  configured: boolean;
  /** The routing engine answers right now. */
  serving: boolean;
  settings: RoutingSettings;
}

interface SaveBody {
  regions?: Array<{ id?: unknown }>;
  refresh?: unknown;
}

/**
 * Admin -> Routing. Operator admins pick regions; portal-worker
 * downloads them and the routing container builds and serves the
 * travel time data (routing.worker.ts, infra/routing/).
 *
 * Routing is shared by the whole install, so on a many-org install the
 * page and its routes are operator-only, like the geocoder's.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard, OperatorOrgGuard)
@Controller('admin/routing')
export class RoutingAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly routing: RoutingService,
  ) {}

  @Get()
  async get(): Promise<RoutingAdminView> {
    return this.view();
  }

  @Get('regions')
  async regions() {
    try {
      return { regions: await geofabrikRegions() };
    } catch (err) {
      throw new ServiceUnavailableException(
        `Could not read the Geofabrik region list: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Region outlines one level down, for the map picker. No parent: the continents. */
  @Get('regions/outlines')
  async outlines(@Query('parent') parent?: string) {
    const p = parent && /^[A-Za-z0-9/_-]{1,100}$/.test(parent) ? parent : null;
    try {
      return await geofabrikOutlines(p);
    } catch (err) {
      throw new ServiceUnavailableException(
        `Could not read the Geofabrik region outlines: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Download size of the picked regions, for the estimate before a build. */
  @Get('regions/size')
  async regionSize(@Query('ids') ids?: string) {
    const wanted = (ids ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, MAX_REGIONS);
    const all = await geofabrikRegions().catch(() => []);
    const sizes = await Promise.all(
      wanted.map(async (id) => {
        const r = all.find((x) => x.id === id);
        return { id, bytes: r ? await sizeOf(r.pbfUrl) : null };
      }),
    );
    return { sizes };
  }

  @Put()
  async save(@CurrentUser() user: AuthUser, @Body() body: SaveBody): Promise<RoutingAdminView> {
    this.refuseWhenLocked();
    const ids = Array.isArray(body?.regions)
      ? body.regions.map((r) => (typeof r?.id === 'string' ? r.id : '')).filter(Boolean)
      : [];
    if (ids.length > MAX_REGIONS) throw new BadRequestException(`Pick at most ${MAX_REGIONS} regions.`);
    const all = ids.length > 0 ? await geofabrikRegions() : [];
    const regions = ids.map((id) => {
      const r = all.find((x) => x.id === id);
      if (!r) throw new BadRequestException(`Unknown region: ${id}`);
      return { id: r.id, name: r.name, pbfUrl: r.pbfUrl };
    });
    // Refuse a pick bigger than anything we have measured. A size that
    // cannot be read is let through; the build itself still has limits.
    if (regions.length > 0) {
      const sizes = await Promise.all(regions.map((r) => sizeOf(r.pbfUrl)));
      const total = sizes.reduce<number>((a, b) => a + (b ?? 0), 0);
      if (total > maxExtractBytes()) {
        throw new BadRequestException(
          `Those regions are too large to build travel time data from here (${Math.round(total / 1048576)} MB of map data; the limit is ${Math.round(maxExtractBytes() / 1048576)} MB). Pick fewer or smaller regions.`,
        );
      }
    }
    const refresh: GeocoderRefresh = ['off', 'monthly', 'quarterly'].includes(body?.refresh as string)
      ? (body.refresh as GeocoderRefresh)
      : 'off';
    await runAsSystem('routing-save', () =>
      writeRoutingSetting(this.prisma, { regions, refresh }, { userId: user.id }),
    );
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.routing',
      targetType: 'routing',
      targetId: 'settings',
      outcome: 'succeeded',
      detail: { regions: ids.join(','), refresh },
    });
    return this.view();
  }

  @Post('build')
  async build(@CurrentUser() user: AuthUser): Promise<RoutingAdminView> {
    this.refuseWhenLocked();
    const settings = await runAsSystem('routing-read', () => readRoutingSetting(this.prisma));
    if (settings.regions.length === 0) throw new BadRequestException('Pick at least one region first.');
    if (['queued', 'downloading', 'building'].includes(settings.status)) {
      throw new ConflictException('A build is already running.');
    }
    await runAsSystem('routing-build', () =>
      writeRoutingSetting(this.prisma, { status: 'queued', statusMessage: 'Waiting for the worker', log: [] }),
    );
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.routing',
      targetType: 'routing',
      targetId: 'build',
      outcome: 'succeeded',
      detail: { regions: settings.regions.map((r) => r.id).join(',') },
    });
    return this.view();
  }

  /** Draw a test area from the admin page. Same engine and checks as What's Here. */
  @Get('test')
  async test(
    @Query('lon') lon?: string,
    @Query('lat') lat?: string,
    @Query('mode') mode?: string,
    @Query('minutes') minutes?: string,
    @Query('direction') direction?: string,
  ) {
    let input;
    try {
      input = parseIsochroneInput({
        lon,
        lat,
        mode,
        direction,
        minutes: (minutes ?? '10').split(',').map((m) => Number(m.trim())),
      });
    } catch (e) {
      if (e instanceof IsochroneInputError) throw new BadRequestException(e.message);
      throw e;
    }
    return this.routing.isochrone(input);
  }

  private refuseWhenLocked(): void {
    if (isAdminTierLocked()) {
      throw new ForbiddenException(
        'Routing settings are locked on this portal. The operator sets them with ROUTING_REGIONS.',
      );
    }
  }

  private async view(): Promise<RoutingAdminView> {
    const settings = await runAsSystem('routing-read', () => readRoutingSetting(this.prisma));
    const base = routingBase();
    return {
      locked: isAdminTierLocked(),
      configured: base !== null,
      serving: base ? await routingAnswers(fetch, base) : false,
      settings,
    };
  }
}

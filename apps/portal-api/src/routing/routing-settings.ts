// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Admin -> Routing: the regions an admin picks to build travel time
 * data for, and the state of the build. Modelled on the managed
 * geocoder (geocoder-settings.ts) and sharing its region type, status
 * words and refresh rule, so the two admin pages behave alike. Stored
 * as one system setting row; nothing here belongs to an organization.
 */
import {
  isGeofabrikPbfUrl,
  refreshDays,
  type GeocoderRefresh,
  type GeocoderRegion,
  type GeocoderStatus,
} from '../geocoder/geocoder-settings.js';
import type { PrismaService } from '../prisma/prisma.service.js';

export const ROUTING_SETTING_KEY = 'managed-routing';

/** Lines of build output kept for the admin page. */
export const ROUTING_LOG_LINES = 60;

/** Travel modes, in the words the routing engine uses for costing. */
export const ROUTING_MODES = ['auto', 'pedestrian', 'bicycle'] as const;
export type RoutingMode = (typeof ROUTING_MODES)[number];

export interface RoutingSettings {
  regions: GeocoderRegion[];
  refresh: GeocoderRefresh;
  status: GeocoderStatus;
  /** Short human line about the current step. */
  statusMessage: string | null;
  /** When the current or last build started (ISO). */
  startedAt: string | null;
  /** When the served data was built (ISO). */
  builtAt: string | null;
  /** Regions the served data was built from. */
  builtRegions: string[];
  /** Size of the built tiles on disk, in bytes. */
  tilesBytes: number | null;
  log: string[];
}

export const EMPTY_ROUTING_SETTINGS: RoutingSettings = {
  regions: [],
  refresh: 'off',
  status: 'none',
  statusMessage: null,
  startedAt: null,
  builtAt: null,
  builtRegions: [],
  tilesBytes: null,
  log: [],
};

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Read a stored row value, dropping anything malformed. */
export function parseRoutingSettings(value: unknown): RoutingSettings {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const regions: GeocoderRegion[] = Array.isArray(v.regions)
    ? (v.regions as unknown[]).flatMap((r) => {
        const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
        const id = str(o.id);
        const name = str(o.name);
        const pbfUrl = str(o.pbfUrl);
        if (!id || !name || !pbfUrl || !isGeofabrikPbfUrl(pbfUrl)) return [];
        return [{ id, name, pbfUrl }];
      })
    : [];
  const status = ['none', 'queued', 'downloading', 'building', 'ready', 'failed'].includes(
    v.status as string,
  )
    ? (v.status as GeocoderStatus)
    : 'none';
  const refresh = ['off', 'monthly', 'quarterly'].includes(v.refresh as string)
    ? (v.refresh as GeocoderRefresh)
    : 'off';
  return {
    regions,
    refresh,
    status,
    statusMessage: str(v.statusMessage),
    startedAt: str(v.startedAt),
    builtAt: str(v.builtAt),
    builtRegions: Array.isArray(v.builtRegions)
      ? (v.builtRegions as unknown[]).filter((x): x is string => typeof x === 'string')
      : [],
    tilesBytes:
      typeof v.tilesBytes === 'number' && Number.isFinite(v.tilesBytes) ? v.tilesBytes : null,
    log: Array.isArray(v.log)
      ? (v.log as unknown[]).filter((x): x is string => typeof x === 'string').slice(-ROUTING_LOG_LINES)
      : [],
  };
}

export async function readRoutingSetting(prisma: PrismaService): Promise<RoutingSettings> {
  const row = await prisma.systemSetting.findFirst({ where: { key: ROUTING_SETTING_KEY } });
  return row ? parseRoutingSettings(row.value) : { ...EMPTY_ROUTING_SETTINGS };
}

/** Merge `patch` into the stored settings. */
export async function writeRoutingSetting(
  prisma: PrismaService,
  patch: Partial<RoutingSettings>,
  opts: { userId?: string | null | undefined } = {},
): Promise<RoutingSettings> {
  const current = await prisma.systemSetting.findFirst({ where: { key: ROUTING_SETTING_KEY } });
  const next = parseRoutingSettings({ ...parseRoutingSettings(current?.value), ...patch });
  const data = { value: next as unknown as object, updatedBy: opts.userId ?? null };
  await prisma.systemSetting.upsert({
    where: { key: ROUTING_SETTING_KEY },
    create: { key: ROUTING_SETTING_KEY, ...data },
    update: data,
  });
  return next;
}

/** True when ready data is due for its scheduled rebuild. */
export function routingRefreshDue(settings: RoutingSettings, now = Date.now()): boolean {
  const days = refreshDays(settings.refresh);
  if (days === null || settings.status !== 'ready' || !settings.builtAt) return false;
  const built = Date.parse(settings.builtAt);
  return Number.isFinite(built) && now - built >= days * 24 * 60 * 60 * 1000;
}

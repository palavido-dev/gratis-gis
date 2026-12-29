// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { runAsSystem } from '../common/tenant-context.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  IsochroneCache,
  isochroneKey,
  locateQuery,
  locateShapeChanged,
  MAX_SNAP_METERS,
  parseIsochrone,
  snapDistanceMeters,
  valhallaQuery,
  type IsochroneInput,
  type IsochroneRing,
} from './isochrone.js';
import { hasRouteQuestion, parseRoute, valhallaRouteQuery, type RouteInput, type RouteLine } from './route.js';
import { readRoutingSetting, type RoutingSettings } from './routing-settings.js';

const USER_AGENT = 'GratisGIS (https://github.com/palavido-dev/gratis-gis)';
const SETTINGS_TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** How long a status probe of the engine is reused. */
const ANSWERS_TTL_MS = 30_000;
/**
 * Isochrone requests drawn at once by one API process. The engine has a
 * few worker threads, so more than this only queues and makes everyone
 * time out. Beyond it the caller is told to try again.
 */
export const MAX_IN_FLIGHT = 4;

/** Who asks for a route: one at a time each. Anonymous callers never take the last slot. */
export interface RouteCaller {
  key: string;
  signedIn: boolean;
  /** The job that draws saved routes: it takes at most two of the engine's places, so people drawing one are not held up. */
  background?: boolean;
}

const OUTSIDE =
  'That place is outside the areas travel time was built for, or has no road or path nearby.';

/** The routing engine's base URL, or null when ROUTING_URL is unset or not http(s). */
export function routingBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.ROUTING_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return raw.replace(/\/+$/, '');
}

/** True when the engine answers its status route. */
export async function routingAnswers(
  fetchImpl: typeof fetch,
  base: string,
  timeoutMs = 1_500,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${base}/status`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface RoutingStatus {
  /** Travel time can be used now: data is built and the engine answers. */
  available: boolean;
}

@Injectable()
export class RoutingService {
  private readonly cache = new IsochroneCache();
  private settings: { at: number; value: RoutingSettings } | null = null;
  private answers: { at: number; value: boolean } | null = null;
  private inFlight = 0;
  private readonly routeCallers = new Set<string>();
  private warnedLocateShape = false;
  private readonly log = new Logger(RoutingService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async current(now = Date.now()): Promise<RoutingSettings> {
    if (this.settings && now - this.settings.at < SETTINGS_TTL_MS) return this.settings.value;
    const value = await runAsSystem('routing-read', () => readRoutingSetting(this.prisma));
    this.settings = { at: now, value };
    return value;
  }

  /** Whether the panel should offer travel time. Hidden until data is built and served. */
  async status(): Promise<RoutingStatus> {
    const base = routingBase();
    if (!base) return { available: false };
    const s = await this.current();
    if (s.status !== 'ready' || s.builtRegions.length === 0) return { available: false };
    const now = Date.now();
    if (!this.answers || now - this.answers.at >= ANSWERS_TTL_MS) {
      this.answers = { at: now, value: await routingAnswers(fetch, base) };
    }
    return { available: this.answers.value };
  }

  /**
   * One polygon per requested time. A repeat of the same point, mode
   * and times is answered from memory until the data is rebuilt.
   */
  async isochrone(input: IsochroneInput): Promise<{ rings: IsochroneRing[]; cached: boolean }> {
    const base = routingBase();
    const s = base ? await this.current() : null;
    if (!base || !s || s.status !== 'ready' || s.builtRegions.length === 0) {
      throw new ServiceUnavailableException('Travel time is not set up on this portal.');
    }
    const key = isochroneKey(input, s.builtAt ?? '');
    const hit = this.cache.get(key);
    if (hit) return { rings: hit, cached: true };

    if (this.inFlight >= MAX_IN_FLIGHT) {
      throw new ServiceUnavailableException('Travel time is busy right now. Try again in a moment.');
    }
    this.inFlight += 1;
    try {
      return await this.draw(base, input, key);
    } finally {
      this.inFlight -= 1;
    }
  }

  private async draw(
    base: string,
    input: IsochroneInput,
    key: string,
  ): Promise<{ rings: IsochroneRing[]; cached: boolean }> {
    // The engine draws an area from wherever it can snap the point, even
    // a road 26 km away or a region that was never built. Ask where it
    // would put the point first, and refuse when that is not near.
    await this.requireNearRoad(base, input);

    let res: Response;
    try {
      res = await fetch(`${base}/isochrone?${new URLSearchParams({ json: valhallaQuery(input) })}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new ServiceUnavailableException('The routing service did not answer. Try again shortly.');
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error_code?: number; error?: string } | null;
      // Engine errors for a point with no road or no tiles. A real engine can still answer 200 for
      // far points, so the /locate snap check is what refuses them.
      if (res.status === 400 && [170, 171, 172, 173].includes(body?.error_code ?? 0)) {
        throw new UnprocessableEntityException(OUTSIDE);
      }
      throw new BadGatewayException('The routing service could not draw that area.');
    }
    const rings = parseIsochrone(await res.json().catch(() => null), input.minutes);
    if (rings.length !== input.minutes.length) {
      this.log.warn(
        `Routing answer had ${rings.length} usable area(s) for ${input.minutes.length} time(s); treating the place as outside`,
      );
      throw new UnprocessableEntityException(OUTSIDE);
    }
    this.cache.set(key, rings);
    return { rings, cached: false };
  }

  /**
   * Whether this portal can draw road routes: 'ready' (data built and served), 'waiting' (it is being built, or built data
   * is not answering yet), or 'none' (no routing here: not configured, or nothing ever built). A saved route waits for
   * 'waiting' and stays a straight line for good on 'none'.
   */
  async routeAvailability(): Promise<{ state: 'ready' | 'waiting' | 'none'; build: string | null }> {
    const base = routingBase();
    if (!base) return { state: 'none', build: null };
    const s = await this.current();
    if (s.status === 'ready' && s.builtRegions.length > 0) return { state: 'ready', build: s.builtAt };
    if (['queued', 'downloading', 'building'].includes(s.status) || s.builtRegions.length > 0) return { state: 'waiting', build: null };
    return { state: 'none', build: null };
  }

  /**
   * The road line through the stops. Shares the travel-time engine's limit on drawings at once, and gives up after
   * `timeoutMs` (a save never waits long on the engine: the caller keeps the stops and asks again later).
   */
  async route(
    input: RouteInput,
    caller: RouteCaller = { key: 'system', signedIn: true },
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<RouteLine> {
    const base = routingBase();
    const s = base ? await this.current() : null;
    if (!base || !s || s.status !== 'ready' || s.builtRegions.length === 0) {
      throw new ServiceUnavailableException('Routes are not set up on this portal.');
    }
    // One route at a time per caller, so one caller cannot hold every slot; the last slot is kept for signed-in callers
    // (and for the job that fills in saved lines), so an anonymous caller can never take them all.
    if (this.routeCallers.has(caller.key)) {
      throw new HttpException('One route at a time. Wait for the first to finish.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (this.inFlight >= (caller.background ? MAX_IN_FLIGHT - 2 : caller.signedIn ? MAX_IN_FLIGHT : MAX_IN_FLIGHT - 1)) {
      throw new ServiceUnavailableException('Routing is busy right now. Try again in a moment.');
    }
    this.inFlight += 1;
    this.routeCallers.add(caller.key);
    try {
      let res: Response;
      try {
        res = await fetch(`${base}/route?${new URLSearchParams({ json: valhallaRouteQuery(input) })}`, {
          headers: { 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new ServiceUnavailableException('The routing service did not answer. Try again shortly.');
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error_code?: number } | null;
        // No road or path near a stop, or no tiles there, or no way between the stops.
        if (res.status === 400 && [170, 171, 172, 442, 443, 444, 445].includes(body?.error_code ?? 0)) {
          throw new UnprocessableEntityException(
            'No route could be found between those stops, or a stop has no road or path nearby.',
          );
        }
        // The engine's own limits (too far, too many stops): a sentence, not "could not draw".
        if (res.status === 400 && [150, 151, 152, 153, 154, 155, 156, 157, 158].includes(body?.error_code ?? 0)) {
          throw new UnprocessableEntityException('That route is longer than the routing engine draws. Use fewer or closer stops.');
        }
        throw new BadGatewayException('The routing service could not draw that route.');
      }
      const line = parseRoute(await res.json().catch(() => null));
      if (line === null) throw new BadGatewayException('The routing service could not draw that route.');
      return line;
    } finally {
      this.inFlight -= 1;
      this.routeCallers.delete(caller.key);
    }
  }

  /**
   * Whether an anonymous caller may ask for a route: only for a public form that has this route question, so the
   * portal is no free routing service. Reads no data of the form beyond its questions.
   */
  async isPublicRouteQuestion(formId: unknown, questionId: unknown): Promise<boolean> {
    if (typeof formId !== 'string' || typeof questionId !== 'string' || !isUuidShape(formId)) return false;
    const item = await runAsSystem('route-public-form', async () =>
      await this.prisma.item.findFirst({ where: { id: formId, type: 'form', access: 'public' }, select: { data: true } }),
    );
    return item !== null && hasRouteQuestion(item.data, questionId);
  }

  private async requireNearRoad(base: string, input: IsochroneInput): Promise<void> {
    let body: unknown;
    try {
      const res = await fetch(`${base}/locate?${new URLSearchParams({ json: locateQuery(input) })}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = await res.json();
    } catch {
      throw new ServiceUnavailableException('The routing service did not answer. Try again shortly.');
    }
    if (locateShapeChanged(body) && !this.warnedLocateShape) {
      this.warnedLocateShape = true;
      this.log.warn(
        'The routing /locate answer lists roads without the snapped position we read (correlated_lat, correlated_lon); every point will read as outside. The engine answer changed shape.',
      );
    }
    const meters = snapDistanceMeters(body, input);
    if (meters === null || meters > MAX_SNAP_METERS) throw new UnprocessableEntityException(OUTSIDE);
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { RoutingService } from '../routing/routing.service.js';
import type { RouteInput } from '../routing/route.js';
import { routeProfileOf } from '@gratis-gis/form-schema';
import { routeKey, routeStateOf, settleRouteAnswers, type DrawnLine } from './route-answer.js';

/**
 * Draws the road line of a saved route (see route-answer.ts) after the record is saved, never while it is being saved.
 *
 * A person saves stops; the record keeps them as a straight line (`routeState: 'pending'`) and a row waits in
 * `route_fill_job`. The worker (route-fill.worker.ts) takes the rows one at a time, asks the routing engine for the
 * road line, and fills it into the record as a quiet rewrite of the head (DataLayerEngine.rewriteHeadQuietly): same
 * author, same times, so "last edited" and "last editor" do not move, and an edit a phone made against the record
 * before the fill is not a conflict.
 *
 * Musts this keeps:
 *   - The engine is never called inside a database transaction (the fill is one short transaction after the answer).
 *   - The fill is written only if the record still holds a pending route with the same stops and mode, and under the
 *     entity's write lock, so a line is never put next to stops it was not drawn for.
 *   - An engine that cannot be reached never uses up a job (it waits 1, 5, 15, then 60 minutes between tries, up to 7
 *     days). An engine that says there is no road, or answers badly five times, leaves the straight line for good.
 *   - A line that is drawn is never drawn again because the routing data was rebuilt.
 *   - The worker uses at most two of the engine's four places at once, so people drawing a route are not held up.
 */
export type FillOutcome = 'filled' | 'straight' | 'dropped' | 'waiting';

/** A due job as the worker holds it. */
export interface RouteJob {
  id: string;
  orgId: string;
  itemId: string;
  layerId: string;
  featureId: string;
  routeKey: string;
  tries: number;
  waits: number;
  createdAt: Date;
}

/** Minutes to wait after the engine could not be reached, by how many times in a row it could not. */
export const UNREACHABLE_WAIT_MINUTES = [1, 5, 15, 60] as const;
/** A busy engine is asked again soon, and does not count. */
export const BUSY_WAIT_SECONDS = 30;
/** Answers from the engine that were not "no road" and not a line: the line stays straight after this many. */
export const MAX_BAD_ANSWERS = 5;

/** A job whose record is not there yet is looked at again every two minutes for an hour before it is dropped. */
export const ABSENT_WAIT_SECONDS = 120;
export const ABSENT_WAIT_LIMIT_MS = 60 * 60 * 1000;
/** A job that has waited this long for an engine is given up: the line stays straight. */
export const GIVE_UP_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a claimed job is held before another pass may take it (a pass that died). */
const LEASE_SECONDS = 180;
/** The engine's answer is waited for this long. */
const ENGINE_TIMEOUT_MS = 20_000;

export function unreachableWaitMinutes(waits: number): number {
  return UNREACHABLE_WAIT_MINUTES[Math.min(Math.max(0, waits), UNREACHABLE_WAIT_MINUTES.length - 1)]!;
}

type Obj = Record<string, unknown>;

/** The engine's answer for a pending route, as the worker acts on it. */
export type EngineResult =
  | { kind: 'line'; line: DrawnLine; build: string | null }
  | { kind: 'none' }
  | { kind: 'busy' }
  | { kind: 'unreachable' }
  | { kind: 'bad' };

@Injectable()
export class RouteFillService {
  private readonly log = new Logger(RouteFillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dataLayer: DataLayerEngine,
    private readonly routing: RoutingService,
  ) {}

  /** Take up to `limit` due jobs, oldest first, for a few minutes (a second worker never takes the same one). */
  async claim(limit: number): Promise<RouteJob[]> {
    const rows = await runAsSystem('job-claim', async () =>
      await this.prisma.$queryRaw<
        Array<{ id: string; org_id: string; item_id: string; layer_id: string; feature_id: string; route_key: string; tries: number; waits: number; created_at: Date }>
      >`
        UPDATE route_fill_job
        SET locked_until = now() + (${LEASE_SECONDS} * interval '1 second')
        WHERE id IN (
          SELECT id FROM route_fill_job
          WHERE next_try_at <= now() AND (locked_until IS NULL OR locked_until < now())
          ORDER BY next_try_at, created_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, org_id, item_id, layer_id, feature_id, route_key, tries, waits, created_at
      `,
    );
    return rows.map((r) => ({
      id: r.id,
      orgId: r.org_id,
      itemId: r.item_id,
      layerId: r.layer_id,
      featureId: r.feature_id,
      routeKey: r.route_key,
      tries: r.tries,
      waits: r.waits,
      createdAt: r.created_at,
    }));
  }

  /**
   * Keep the claim on these jobs for another lease. A pass runs its jobs one after another and each can take as long as
   * the engine's timeout, so the worker renews what it still holds before each job; a second worker never takes them.
   */
  async renew(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await runAsSystem('job-claim', async () =>
      await this.prisma.$executeRaw`
        UPDATE route_fill_job SET locked_until = now() + (${LEASE_SECONDS} * interval '1 second')
        WHERE id = ANY(${ids as string[]}::uuid[]) AND locked_until IS NOT NULL
      `,
    );
  }

  /**
   * The record's current attributes (the head), null when it is gone (deleted, or no attributes), or 'absent' when it has
   * no observation at all yet: an import commits its rows after it queued the job.
   */
  private async readHead(job: RouteJob): Promise<Obj | null | 'absent'> {
    const rows = await this.prisma.$queryRaw<Array<{ kind: string; attrs: unknown }>>`
      SELECT kind, attrs FROM observation
      WHERE scope = ${this.dataLayer.scope(job.itemId, job.layerId)} AND entity = ${job.featureId}::uuid
      ORDER BY valid_from DESC, tx_time DESC, id DESC
      LIMIT 1
    `;
    const head = rows[0];
    if (!head) return 'absent';
    if (head.kind === 'delete' || head.attrs === null || typeof head.attrs !== 'object' || Array.isArray(head.attrs)) return null;
    return head.attrs as Obj;
  }

  /** The stops and mode of the pending answer this job is for, found anywhere in the record, or null when there is none. */
  static pendingInput(attrs: Obj, key: string): RouteInput | null {
    let found: Obj | null = null;
    const look = (v: unknown): void => {
      if (found !== null || v === null || typeof v !== 'object') return;
      if (Array.isArray(v)) {
        for (const e of v) look(e);
        return;
      }
      const o = v as Obj;
      if (Array.isArray(o.waypoints) && routeStateOf(o) === 'pending' && routeKey(o) === key) {
        found = o;
        return;
      }
      for (const x of Object.values(o)) if (Array.isArray(x) || (x !== null && typeof x === 'object')) look(x);
    };
    look(attrs);
    if (found === null) return null;
    const o = found as Obj;
    return { waypoints: o.waypoints as Array<[number, number]>, profile: routeProfileOf(o.profile) ?? 'auto' };
  }

  /** Ask the engine, never inside a transaction. */
  async draw(input: RouteInput): Promise<EngineResult> {
    const avail = await this.routing.routeAvailability();
    if (avail.state === 'none') return { kind: 'none' };
    if (avail.state === 'waiting') return { kind: 'unreachable' };
    try {
      const line = await this.routing.route(input, { key: 'job:route-fill', signedIn: true, background: true }, ENGINE_TIMEOUT_MS);
      return { kind: 'line', line: { geometry: line.geometry, distanceMeters: line.distanceMeters, durationSec: line.durationSec }, build: avail.build };
    } catch (e) {
      if (e instanceof HttpException) {
        const status = e.getStatus();
        if (status === 422) return { kind: 'none' };
        if (status === 429 || (status === 503 && /busy/i.test(e.message))) return { kind: 'busy' };
        if (status === 503) return { kind: 'unreachable' };
      }
      return { kind: 'bad' };
    }
  }

  /** Fill in (or settle straight) in one short transaction. 'dropped': nothing waits for this job any more. */
  async write(job: RouteJob, drawn: DrawnLine | null, build: string | null): Promise<'filled' | 'dropped'> {
    const done = await this.dataLayer.commitLayerSync(job.itemId, job.layerId, async ({ tx, source }) => {
      const result = await this.dataLayer.rewriteHeadQuietly(tx, {
        itemId: job.itemId,
        layerId: job.layerId,
        entity: job.featureId,
        source,
        transform: (attrs) => {
          const out = settleRouteAnswers(attrs, job.routeKey, drawn, build);
          return out.settled > 0 ? out.props : null;
        },
      });
      return { wrote: result === 'written', value: result };
    });
    return done.value === 'written' ? 'filled' : 'dropped';
  }

  private async finish(job: RouteJob): Promise<void> {
    await this.prisma.$executeRaw`DELETE FROM route_fill_job WHERE id = ${job.id}::uuid`;
  }

  private async later(job: RouteJob, seconds: number, field: 'waits' | 'tries' | 'none'): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE route_fill_job
      SET next_try_at = now() + (${seconds} * interval '1 second'),
          locked_until = NULL,
          waits = waits + ${field === 'waits' ? 1 : 0},
          tries = tries + ${field === 'tries' ? 1 : 0}
      WHERE id = ${job.id}::uuid
    `;
  }

  /** Do one claimed job. Never throws: a failure waits and is tried again. */
  async run(job: RouteJob, now: number = Date.now()): Promise<FillOutcome> {
    try {
      return await runAsOrg(job.orgId, () => this.runInOrg(job, now));
    } catch (e) {
      this.log.warn(`route fill ${job.id}: ${e instanceof Error ? e.message : String(e)}`);
      await runAsOrg(job.orgId, () => this.later(job, unreachableWaitMinutes(job.waits) * 60, 'waits')).catch(() => undefined);
      return 'waiting';
    }
  }

  private async runInOrg(job: RouteJob, now: number): Promise<FillOutcome> {
    const attrs = await this.readHead(job);
    // A record that is not there yet may be in an import that has not committed: wait for a young job instead of
    // dropping it, or that route would stay dotted for good.
    if (attrs === 'absent' && now - job.createdAt.getTime() < ABSENT_WAIT_LIMIT_MS) {
      await this.later(job, ABSENT_WAIT_SECONDS, 'none');
      return 'waiting';
    }
    const input = attrs === null || attrs === 'absent' ? null : RouteFillService.pendingInput(attrs, job.routeKey);
    // The record is gone, or its stops changed, or the line is already there: nothing waits for this job.
    if (input === null) {
      await this.finish(job);
      return 'dropped';
    }
    const tooOld = now - job.createdAt.getTime() > GIVE_UP_AFTER_MS;
    const result = await this.draw(input);
    if (result.kind === 'line') {
      const w = await this.write(job, result.line, result.build);
      await this.finish(job);
      return w === 'filled' ? 'filled' : 'dropped';
    }
    const settleStraight = result.kind === 'none' || (result.kind === 'bad' && job.tries + 1 >= MAX_BAD_ANSWERS) || (tooOld && result.kind !== 'busy');
    if (settleStraight) {
      const w = await this.write(job, null, null);
      await this.finish(job);
      return w === 'filled' ? 'straight' : 'dropped';
    }
    if (result.kind === 'busy') await this.later(job, BUSY_WAIT_SECONDS, 'none');
    else if (result.kind === 'bad') await this.later(job, 5 * 60, 'tries');
    else await this.later(job, unreachableWaitMinutes(job.waits) * 60, 'waits');
    return 'waiting';
  }
}

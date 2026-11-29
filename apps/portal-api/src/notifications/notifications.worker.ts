// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationStatus } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { textEnv } from '../common/env.js';
import { EmailTransport } from './email-transport.js';
import { NotificationTemplateService } from './notification-template.service.js';
import { renderNotification, type RenderContext } from './templates.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { RunAsSystem, runAsOrg } from '../common/tenant-context.js';
import { hostRoutingEnabled, orgBaseUrl } from '../common/tenant-host.js';
import { isMultiTenant } from '../common/tenancy.js';
import { ORG_STATES, orgStateAllows } from '../org-state/org-state.js';

/**
 * Drains the notification queue in batches. Runs on a 30-second
 * cron when notifications are enabled; that's frequent enough that
 * a share-created email lands within seconds without pushing
 * server load. Phase 2 may swap to a listen/notify or Redis-backed
 * queue if the polling overhead becomes meaningful, but at the
 * scale we're targeting (hundreds of queued items per day on a
 * single org) polling is by far the simplest correct thing.
 *
 * Retry strategy:
 *
 *   - Each attempt that fails records lastError and bumps attempts.
 *   - scheduledAt slides forward by exponential backoff
 *     (60s, 5m, 30m, 2h, 12h) so failed messages naturally pace
 *     themselves out without us building a separate retry table.
 *   - After MAX_ATTEMPTS, the row stops attempting; admins can
 *     inspect or retry manually via the Phase 2 admin UI.
 *
 * Concurrency: the worker is single-instance per api process and
 * the cron uses a guard flag to skip a tick when the previous one
 * is still in flight. Multi-instance deploys with multiple workers
 * would need row-level locking (SELECT ... FOR UPDATE SKIP LOCKED);
 * not needed today, enforced below so a future scale-out
 * doesn't quietly double-send.
 */
/**
 * A row claimed queued -> sending whose sendingAt is older than this is
 * treated as stranded by a dead sender and reclaimed. Generous on
 * purpose: a real SMTP send resolves in seconds, so fifteen minutes of
 * a row sitting in `sending` means the process that claimed it died
 * before writing a terminal state. The wide margin also bounds the
 * at-least-once risk (see reclaimStaleSending).
 */
const SENDING_RECLAIM_AFTER_MS = 15 * 60_000;

/** The org states whose notifications are sent: the ones that run jobs. */
const SENDING_ORG_STATES = ORG_STATES.filter((s) => orgStateAllows(s, 'job'));

@Injectable()
export class NotificationsWorker {
  private readonly log = new Logger(NotificationsWorker.name);
  private busy = false;
  private readonly enabled: boolean;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  /** See expireStaleQueued(). */
  private readonly maxQueuedMs: number;
  private readonly renderCtx: RenderContext;

  constructor(
    private readonly prisma: PrismaService,
    private readonly transport: EmailTransport,
    private readonly cfg: ConfigService,
    private readonly templates: NotificationTemplateService,
    private readonly leader: LeaderElectionService,
  ) {
    this.enabled =
      (this.cfg.get<string>('NOTIFICATIONS_ENABLED') ?? '').toLowerCase() ===
      'true';
    this.batchSize = Number(
      this.cfg.get<string>('NOTIFICATIONS_BATCH_SIZE') ?? '25',
    );
    this.maxAttempts = Number(
      this.cfg.get<string>('NOTIFICATIONS_MAX_ATTEMPTS') ?? '5',
    );
    const maxQueuedHours = Number(
      this.cfg.get<string>('NOTIFICATIONS_MAX_QUEUED_HOURS') ?? '48',
    );
    this.maxQueuedMs =
      (Number.isFinite(maxQueuedHours) && maxQueuedHours > 0 ? maxQueuedHours : 48) *
      3_600_000;
    this.renderCtx = {
      orgLabel: textEnv(this.cfg.get<string>('PORTAL_NAME'), 'GratisGIS'),
      baseUrl:
        (this.cfg.get<string>('PORTAL_BASE_URL') ?? 'http://localhost:3000').replace(
          /\/$/,
          '',
        ),
    };
  }

  // The sweeps and the claim read the queue across every org; each row
  // is then sent as its recipient's org (drainBatch).
  @Cron(CronExpression.EVERY_30_SECONDS, { name: 'notifications-drain' })
  @RunAsSystem('cron:notifications-drain')
  async tick() {
    // Multi-replica safety: only the leader drains the queue. Without
    // this every replica's tick would race the same submitted-rows
    // window and SMTP-send the same notification N times. The class
    // doc above flagged this as a future TODO; it's now enforced.
    if (!this.leader.shouldRun()) return;
    if (!this.enabled) return;
    if (this.busy) {
      // Previous tick still in flight (slow SMTP, big batch). Skip
      // this tick rather than overlap; the next one is 30s away.
      return;
    }
    this.busy = true;
    try {
      // Reclaim first, and BEFORE the transport check: a row a crashed
      // replica stranded in `sending` must be rescued even while SMTP
      // is down, which is exactly when a mid-send crash is most likely.
      // Requeuing needs no transport (the row just waits in `queued`),
      // so gating it on SMTP would leave the stuck row invisible until
      // SMTP recovered. The drain itself still needs a live transport.
      await this.reclaimStaleSending();
      // Also before the transport check: this is what keeps the queue
      // from growing while SMTP is off.
      await this.expireStaleQueued();
      if (await this.transport.isAvailable()) {
        await this.drainBatch();
      }
      // else: SMTP misconfigured. Logged once per process by
      // EmailTransport; we skip the drain until the admin saves SMTP
      // via /admin/notifications and the transport reload picks it up.
    } catch (err) {
      this.log.error(
        `Drain batch failed: ${err instanceof Error ? err.message : err}`,
      );
    } finally {
      this.busy = false;
    }
  }

  /**
   * Rescue rows stranded in `sending`.
   *
   * `processOne` claims a row by flipping queued -> sending, then sends,
   * then writes a terminal state. A process that dies in that window
   * leaves the row at `sending` forever: `drainBatch` selects only
   * `queued`, so it never comes back, and the admin retry only touches
   * `failed`. This sweep, running under the same leader gate as the
   * drain, moves a stale `sending` row back to `queued` (still
   * retryable) or to `failed` (budget already spent).
   *
   * At-least-once by construction: a row that was actually sent but
   * crashed before the DB write will send again. That is the right
   * trade for notifications (a rare duplicate email beats a silently
   * dropped one), and the 15-minute threshold keeps a still-in-flight
   * send from being reclaimed out from under a slow transport. Every
   * update is guarded on status='sending' so it cannot disturb a row
   * that has since reached a terminal state.
   */
  private async reclaimStaleSending() {
    const cutoff = new Date(Date.now() - SENDING_RECLAIM_AFTER_MS);
    const requeued = await this.prisma.notification.updateMany({
      where: {
        status: NotificationStatus.sending,
        sendingAt: { lt: cutoff },
        attempts: { lt: this.maxAttempts },
      },
      data: {
        status: NotificationStatus.queued,
        scheduledAt: new Date(),
        sendingAt: null,
        // Counts as an attempt, so a row that strands every time runs
        // out of budget instead of being retried forever.
        attempts: { increment: 1 },
        lastError: 'Sending was interrupted before it completed; requeued.',
      },
    });
    // Belt and braces: a row whose retry budget is already spent cannot
    // be requeued (drainBatch caps at attempts < maxAttempts, so it
    // would sit in `sending` forever). Fail it instead.
    const failed = await this.prisma.notification.updateMany({
      where: {
        status: NotificationStatus.sending,
        sendingAt: { lt: cutoff },
        attempts: { gte: this.maxAttempts },
      },
      data: {
        status: NotificationStatus.failed,
        sendingAt: null,
        lastError:
          'Sending was interrupted after the retry budget was exhausted.',
      },
    });
    const n = requeued.count + failed.count;
    if (n > 0) {
      this.log.warn(`Reclaimed ${n} notification(s) stranded in 'sending'.`);
    }
  }

  /**
   * Give up on queued rows that have waited too long to be sent
   * (NOTIFICATIONS_MAX_QUEUED_HOURS, default 48). Enqueue only needs
   * NOTIFICATIONS_ENABLED, while sending needs a working SMTP row, so
   * with SMTP off or unset every share, mention and form receipt kept
   * queuing, and the whole backlog went out (weeks-old "expires soon"
   * warnings included) the moment SMTP came back. Marked failed with
   * a reason, so the admin list shows them and retention prunes them.
   *
   * Measured from scheduledAt, the time the row became due. A retry's
   * backoff and an admin's Retry both move it forward, so neither is
   * expired by this.
   */
  async expireStaleQueued(): Promise<number> {
    const hours = Math.round(this.maxQueuedMs / 3_600_000);
    const res = await this.prisma.notification.updateMany({
      where: {
        status: NotificationStatus.queued,
        scheduledAt: { lt: new Date(Date.now() - this.maxQueuedMs) },
      },
      data: {
        status: NotificationStatus.failed,
        lastError: `Not sent: waited more than ${hours} hours for the mail server.`,
      },
    });
    if (res.count > 0) {
      this.log.warn(`Expired ${res.count} queued notification(s) older than ${hours} hours.`);
    }
    return res.count;
  }

  /**
   * Pull up to batchSize queued rows whose scheduledAt has elapsed
   * and process them sequentially. Sequential rather than parallel
   * because nodemailer's SMTP transport is connection-pooled but
   * each outbound message still serializes on the connection;
   * parallelism here doesn't buy speed and complicates failure
   * accounting.
   */
  private async drainBatch() {
    const due = await this.prisma.notification.findMany({
      where: {
        status: NotificationStatus.queued,
        scheduledAt: { lte: new Date() },
        attempts: { lt: this.maxAttempts },
        // Many-org installs: no email goes out for an org that is
        // read-only, suspended, being set up or being deleted (RB-12).
        // The row stays queued; the expiry sweep still applies to it.
        ...(isMultiTenant()
          ? {
              user: { org: { state: { in: [...SENDING_ORG_STATES] } } },
            }
          : {}),
      },
      orderBy: { scheduledAt: 'asc' },
      take: this.batchSize,
      // The recipient's org, for the tenant context the send runs in.
      include: { user: { select: { orgId: true } } },
    });
    if (due.length === 0) return;
    this.log.debug(`Draining ${due.length} notification(s)`);
    for (const row of due) {
      try {
        const orgId = row.user?.orgId;
        const send = () => this.processOne(row.id);
        await (orgId ? runAsOrg(orgId, send) : send());
      } catch (err) {
        // One row must not stop the rest of the batch.
        this.log.warn(
          `Notification ${row.id} could not be processed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Attempt one row end to end:
   *
   *   1. Move row to `sending` (single-row guard so other workers --
   *      hypothetical, for now -- skip it).
   *   2. Render subject/body via the type's template.
   *   3. Send via the configured transport.
   *   4. On success: mark `sent` with sentAt.
   *   5. On failure: bump attempts, push scheduledAt forward by
   *      backoff, mark `queued` again so the next tick picks it
   *      up. After maxAttempts, leave it `failed` permanently.
   */
  private async processOne(id: string) {
    // Lock the row by flipping status. If it already moved (e.g.
    // an admin requeued it) we just skip.
    const claimed = await this.prisma.notification.updateMany({
      where: { id, status: NotificationStatus.queued },
      // Stamp sendingAt so the reclaim sweep can tell a genuinely
      // in-flight send from one whose sender died mid-flight.
      data: { status: NotificationStatus.sending, sendingAt: new Date() },
    });
    if (claimed.count === 0) return;

    const row = await this.prisma.notification.findFirst({ where: { id } });
    if (!row) return;

    // Phase 1: only email is wired. Other channels would dispatch
    // here based on row.channel.
    //
    // Render precedence (#229 Phase B): per-org notification_template
    // override > hardcoded default in templates.ts. The override
    // path needs the recipient's orgId, which we read off the User
    // row. Lookup is one extra row per send; given we drain in
    // batches of 25 once every 30s that's negligible.
    let rendered = null as Awaited<
      ReturnType<typeof renderNotification>
    > | null;
    try {
      const recipient = await this.prisma.user.findFirst({
        where: { id: row.userId },
        select: { orgId: true, org: { select: { slug: true } } },
      });
      // Links in the mail point at the address of the recipient's own
      // org when the install routes by address.
      const ctx = hostRoutingEnabled()
        ? { ...this.renderCtx, baseUrl: orgBaseUrl(recipient?.org.slug) }
        : this.renderCtx;
      if (recipient?.orgId) {
        rendered = await this.templates.renderOverride(
          recipient.orgId,
          row.type,
          row.channel,
          row.payload,
          ctx,
        );
      }
      if (!rendered) {
        rendered = renderNotification(row.type, row.payload, ctx);
      }
    } catch (err) {
      // A lookup or render that throws (a malformed payload, a
      // transient database error) is a failed attempt like a failed
      // send. Left outside, it stranded the row in `sending`, cut the
      // batch short, and never counted against the retry budget.
      await this.recordFailure(row, err);
      return;
    }
    if (!rendered) {
      await this.prisma.notification.update({
        where: { id },
        data: {
          status: NotificationStatus.failed,
          lastError: `No template registered for type "${row.type}"`,
          attempts: { increment: 1 },
          sendingAt: null,
        },
      });
      this.log.warn(
        `Notification ${id} type=${row.type} has no template; marked failed`,
      );
      return;
    }

    try {
      await this.transport.send({
        to: row.address,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      });
      await this.prisma.notification.update({
        where: { id },
        data: {
          status: NotificationStatus.sent,
          sentAt: new Date(),
          attempts: { increment: 1 },
          lastError: null,
          sendingAt: null,
        },
      });
    } catch (err) {
      await this.recordFailure(row, err);
    }
  }

  /** Count a failed attempt and requeue with backoff, or fail the row. */
  private async recordFailure(
    row: { id: string; attempts: number; scheduledAt: Date },
    err: unknown,
  ) {
    const id = row.id;
    const message = err instanceof Error ? err.message : String(err);
    const nextAttempts = row.attempts + 1;
    const isFinal = nextAttempts >= this.maxAttempts;
    // Backoff in milliseconds: 60s, 5m, 30m, 2h, 12h. The index
    // is the attempt-just-completed; if next attempt would still
    // be retryable, push scheduledAt forward by the matching
    // delay. The last entry is reused if we somehow exceed it.
    const backoffMs = [
      60_000,
      5 * 60_000,
      30 * 60_000,
      2 * 60 * 60_000,
      12 * 60 * 60_000,
    ];
    const delay =
      backoffMs[Math.min(nextAttempts - 1, backoffMs.length - 1)] ??
      backoffMs[backoffMs.length - 1]!;
    await this.prisma.notification.update({
      where: { id },
      data: {
        status: isFinal
          ? NotificationStatus.failed
          : NotificationStatus.queued,
        attempts: { increment: 1 },
        // Truncate at ~1KB so a verbose SMTP error doesn't blow
        // up the row size.
        lastError: message.slice(0, 1024),
        scheduledAt: isFinal ? row.scheduledAt : new Date(Date.now() + delay),
        sendingAt: null,
      },
    });
    this.log.warn(
      `Notification ${id} attempt ${nextAttempts} failed: ${message}` +
        (isFinal ? ' (final, marked failed)' : ' (will retry)'),
    );
  }
}

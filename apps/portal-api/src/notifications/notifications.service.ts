// SPDX-License-Identifier: AGPL-3.0-or-later
import { deliverableEmail } from '../auth/placeholder-email.js';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  NotificationChannel,
  NotificationStatus,
  NotificationType,
  Prisma,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationTypeDefaultService } from './notification-type-default.service.js';
import { getTypeMeta } from './notification-types.js';
import { isPlainEmailAddress } from './email-address.js';
import { parseIntEnv } from '../common/env.js';

/**
 * Public entry point for any service that wants to notify a user.
 * Resolves the user's preferences, looks up their delivery
 * address, enqueues a Notification row per enabled channel, and
 * returns. Actual delivery happens asynchronously in the worker.
 *
 * Design decisions:
 *
 *  - Resolve the address at enqueue time (not send time). A user
 *    changing their email between trigger fire and worker drain
 *    should still receive the message at the address current when
 *    the trigger fired -- that matches "this email was correct
 *    at the moment the share was created", which is what an audit
 *    of the queue should be able to reconstruct.
 *
 *  - Preferences default to enabled when no row exists. The
 *    `notification_preference` table only stores divergences from
 *    the default, so a fresh org with no per-user prefs still
 *    gets every notification. Phase 3's settings UI writes rows
 *    only when the user opts out of something.
 *
 *  - NOTIFICATIONS_ENABLED env gates the whole platform. When
 *    false, notify() is a no-op (logs a debug line). Lets an
 *    admin who doesn't want emails in their stack flip the
 *    feature off without uninstalling code.
 *
 *  - Errors during enqueue are swallowed and logged: a failure to
 *    enqueue should NOT roll back the user-facing action that
 *    triggered it. A share creation succeeding but the
 *    notification not being queued is far better than the share
 *    creation failing because the notifications table is locked.
 */
/**
 * Direct-address emails (form extra recipients) one user may queue
 * per hour. NOTIFY_ADDRESS_HOURLY_LIMIT, default 500: about a sixth
 * of what the worker sends in an hour at its default rate.
 */
export function addressHourlyLimit(): number {
  return parseIntEnv('NOTIFY_ADDRESS_HOURLY_LIMIT', 500, { min: 1 });
}

@Injectable()
export class NotificationsService {
  private readonly log = new Logger(NotificationsService.name);
  private readonly enabled: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly defaults: NotificationTypeDefaultService,
    cfg: ConfigService,
  ) {
    this.enabled =
      (cfg.get<string>('NOTIFICATIONS_ENABLED') ?? '').toLowerCase() === 'true';
    if (!this.enabled) {
      this.log.log(
        'NOTIFICATIONS_ENABLED is not "true"; notify() calls will be no-ops.',
      );
    }
  }

  /**
   * Enqueue notifications for one user across every channel that's
   * enabled for the given type. Phase 1 has only `email` so we
   * always end up with at most one row per call; the loop shape is
   * future-proofing for webhooks / in-app.
   *
   * Returns how many rows were queued (0 when notifications are off, the
   * person has no address or turned the type off, or the enqueue failed), so
   * a caller that must not lose a notice can tell nothing went out.
   */
  async notify(
    userId: string,
    type: NotificationType,
    payload: Prisma.InputJsonValue,
  ): Promise<number> {
    if (!this.enabled) return 0;
    let queued = 0;
    try {
      const user = await this.prisma.user.findFirst({
        where: { id: userId },
        select: { id: true, email: true },
      });
      if (!user) {
        this.log.warn(`notify: user ${userId} not found, dropping ${type}`);
        return 0;
      }
      // Resolve the per-(user, type, channel) preference and the
      // org-wide override in parallel. Precedence chain at dispatch
      // time:
      //   user pref > org default override > code default
      // An admin muting share_expiring platform-wide (#137) flips
      // every user who hasn't explicitly opted in -- but a user who
      // has explicitly opted in still wins.
      const [prefs, overrides] = await Promise.all([
        this.prisma.notificationPreference.findMany({
          where: { userId, type },
        }),
        this.defaults.loadOverrideMap(),
      ]);
      const prefByChannel = new Map(
        prefs.map((p) => [p.channel, p.enabled] as const),
      );

      // Phase 1: email is the only channel. Future channels iterate
      // over a list here and pick the right address per channel.
      const channels: NotificationChannel[] = ['email'];
      for (const channel of channels) {
        const userPref = prefByChannel.get(channel);
        const overrideKey = `${type}|${channel}`;
        const orgOverride = overrides.get(overrideKey);
        const enabled =
          userPref !== undefined
            ? userPref
            : orgOverride !== undefined
              ? orgOverride
              : codeDefault(type, channel);
        if (!enabled) continue;
        const address = resolveAddress(channel, user);
        if (!address) {
          this.log.warn(
            `notify: no ${channel} address for user ${userId}; skipping`,
          );
          continue;
        }
        await this.prisma.notification.create({
          data: {
            userId,
            type,
            payload,
            channel,
            address,
            status: NotificationStatus.queued,
          },
        });
        queued += 1;
      }
    } catch (err) {
      // Never let a notification enqueue error roll back the
      // caller's transaction. Surface it loudly in logs and move
      // on; the queue will be empty for this trigger but the
      // user-facing operation succeeds.
      this.log.error(
        `notify(${userId}, ${type}) failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
    return queued;
  }

  /** Convenience wrapper for fan-out cases (e.g. notifying every
   *  member of a group when their group is shared on something).
   *  Sequential enqueue rather than parallel to keep DB connection
   *  pressure bounded; in practice the fan-out is dozens, not
   *  thousands. */
  async notifyMany(
    userIds: string[],
    type: NotificationType,
    payload: Prisma.InputJsonValue,
  ): Promise<number> {
    let queued = 0;
    for (const id of userIds) {
      queued += await this.notify(id, type, payload);
    }
    return queued;
  }

  /**
   * Enqueue a notification to an arbitrary email address (#190).
   * Used for non-user recipients like form-submission CC lists,
   * where the recipient may not have a portal account at all.
   *
   * Differences from notify():
   *
   *   - Skips the per-user preference + org-default lookup. The
   *     address came from a form-author config, not from the
   *     recipient's own preferences; respecting a notification_-
   *     preference row keyed on `actingUserId` would be wrong (that
   *     row is the OWNER's preference for their own inbox, not for
   *     the people they're CC-ing).
   *   - Pins userId to `actingUserId` (the form owner) for FK +
   *     audit purposes. Notification.userId is required by schema;
   *     using the owner's id keeps "show me everything we sent on
   *     behalf of user X" queries working.
   *   - The address arg is what the worker uses; the row's
   *     resolveAddress() lookup is bypassed.
   *
   * Errors are swallowed and logged, like notify().
   */
  async notifyAddress(
    actingUserId: string,
    type: NotificationType,
    payload: Prisma.InputJsonValue,
    address: string,
  ): Promise<void> {
    if (!this.enabled) return;
    if (!isPlainEmailAddress(address)) {
      this.log.warn(
        `notifyAddress: invalid address ${JSON.stringify(address)} for ${type}; skipping`,
      );
      return;
    }
    try {
      // Hourly budget per sender. These addresses are picked by a form
      // author, not by the people receiving the mail, so a busy or
      // abused form could otherwise queue mail without limit and push
      // everyone else's notifications back behind it.
      // Rows to the sender's own address (their ordinary
      // notifications) do not count against it.
      const limit = addressHourlyLimit();
      const sender = await this.prisma.user.findFirst({
        where: { id: actingUserId },
        select: { email: true },
      });
      const sent = await this.prisma.notification.count({
        where: {
          userId: actingUserId,
          createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
          ...(sender?.email ? { NOT: { address: sender.email } } : {}),
        },
      });
      if (sent >= limit) {
        this.log.warn(
          `notifyAddress: ${actingUserId} reached ${limit} direct emails this hour; not queueing ${type}`,
        );
        return;
      }
      await this.prisma.notification.create({
        data: {
          userId: actingUserId,
          type,
          payload,
          channel: 'email',
          address,
          status: NotificationStatus.queued,
        },
      });
    } catch (err) {
      this.log.error(
        `notifyAddress(${actingUserId}, ${type}, ${address}) failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }
}

/**
 * Code-level default opt-in derived from the catalog in
 * notification-types.ts. Org admin overrides (notification_type_default)
 * and per-user prefs (notification_preference) override this in
 * dispatch.
 */
function codeDefault(
  type: NotificationType,
  channel: NotificationChannel,
): boolean {
  const meta = getTypeMeta(type);
  if (!meta) return true;
  return meta.defaultByChannel[channel] ?? true;
}

/**
 * Look up the right delivery address for a channel. Email reads
 * from the user record; webhooks and in-app would read from
 * channel-specific configuration we don't have yet.
 */
export function resolveAddress(
  channel: NotificationChannel,
  user: { email: string },
): string | null {
  if (channel === 'email') {
    return deliverableEmail(user.email);
  }
  return null;
}

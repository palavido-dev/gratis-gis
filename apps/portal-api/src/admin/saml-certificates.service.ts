// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { certDelta, lastValidDay, pendingKey, withoutExpired, type PendingCerts } from './saml-certificates.js';
import { fetchSamlMetadata, splitCertificates } from './saml-metadata.js';
import { SamlPinStore, type SamlWatch } from './saml-pin.js';
import { SecretExpiryStore } from './secret-expiry.js';

const DAY_MS = 86_400_000;
/** A reminder goes this long after a change was first seen, and a warning goes when the address has been silent this long. */
const REMIND_AFTER_DAYS = 7;

/**
 * What is stored and mailed about metadata the checks refused. The checks' own messages are fixed text, but this is the
 * one place that decides what leaves them: plain printable text without markup, and short, else a general sentence, so a
 * future check that quotes provider text cannot send it into a mail subject or a page.
 */
export function refusalReason(message: string): string {
  const plain = message.length <= 300 && /^[\x20-\x7e]+$/.test(message) && !/[<>{}]/.test(message);
  return plain ? message : 'The metadata did not pass the portal\'s checks.';
}

export type CertNoticeStep = 'new' | 'gone' | 'entity' | 'unreachable' | 'refused';

/**
 * The certificate side of SAML methods, once a day.
 *
 * 1. Keeps the date a method's signing certificates run out (the latest of those it holds) in the secret end date
 *    machinery, so the 30 day, 7 day and ended mails go without an admin entering anything. Expired certificates
 *    are dropped when a valid one remains.
 * 2. Fetches each method's metadata address and looks for a certificate it does not hold. A new certificate is never
 *    trusted on its own: the admins are mailed both fingerprints, with a reminder at 7 days, and trusting it is a
 *    click on the method's page. A certificate that disappears with no replacement is mailed too, and so is an
 *    address that has not answered for 7 days. Nothing here ever removes trust except an expired certificate.
 */
@Injectable()
export class SamlCertificatesService {
  private readonly log = new Logger(SamlCertificatesService.name);

  constructor(
    private readonly pins: SamlPinStore,
    private readonly keycloak: KeycloakAdminService,
    private readonly expiry: SecretExpiryStore,
    private readonly notifications: NotificationsService,
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
    private readonly audit: AdminAuditService,
  ) {}

  // Before the secret end notices (06:17) so a date set here is noticed the same morning.
  @Cron('0 7 6 * * *', { name: 'saml-certificates', timeZone: 'UTC' })
  @RunAsSystem('cron:saml-certificates')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun() || process.env.GRATIS_SAML !== 'on') return;
    try {
      await this.run();
    } catch (err) {
      this.log.warn(`SAML certificate pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One pass over every live SAML method. Returns what happened as `${alias}:${what}`, for tests. */
  async run(now: Date = new Date()): Promise<string[]> {
    const did: string[] = [];
    for (const w of await this.pins.live()) {
      try {
        did.push(...(await this.one(w, now)));
      } catch (err) {
        this.log.warn(`SAML certificate pass for ${w.alias} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return did;
  }

  private async one(w: SamlWatch, now: Date): Promise<string[]> {
    const did: string[] = [];
    const method = await this.keycloak.readSamlMethod(w.alias);
    if (method === null) return did;
    let config = method.config;
    // Ended certificates go, but only when another certificate valid now stays. Done holding the method's lock, with the
    // method read again inside it, so a click at the same moment cannot be overwritten.
    if (withoutExpired(splitCertificates(config.signingCertificate), now) !== null) {
      const pin = await this.pins.get(w.orgId, w.alias);
      try {
        const kept = await this.pins.withLock(w.orgId, w.alias, async () => {
          const cur = await this.keycloak.readSamlMethod(w.alias);
          const keep = cur === null ? null : withoutExpired(splitCertificates(cur.config.signingCertificate), now);
          if (cur === null || keep === null) return null;
          await this.keycloak.replaceSamlMetadata({
            alias: w.alias,
            preset: pin?.preset ?? 'other',
            identifyAttribute: pin?.identifyAttribute ?? null,
            certificatesOnly: { expected: cur.config.signingCertificate ?? '', next: keep.join(',') },
          });
          return { config: { ...cur.config, signingCertificate: keep.join(',') }, remaining: keep.length };
        });
        if (kept !== null) {
          config = kept.config;
          void this.audit.record({
            orgId: w.orgId, actorUserId: null, action: 'admin.security', targetType: 'saml', targetId: w.alias, outcome: 'succeeded',
            detail: { op: 'drop-expired-certificates', remaining: kept.remaining },
          });
          did.push(`${w.alias}:dropped-expired`);
        }
      } catch (err) {
        // Changed meanwhile, or Keycloak said no: the next pass looks again.
        this.log.warn(`Could not drop an ended certificate of ${w.alias}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const day = lastValidDay(config);
    if (day !== null) await this.expiry.set(w.orgId, w.alias, 'cert', day);
    if (w.metadataUrl !== null) did.push(...(await this.fetchOne(w, config, now)));
    return did;
  }

  private async fetchOne(w: SamlWatch, config: Record<string, string>, now: Date): Promise<string[]> {
    let xml: string;
    try {
      xml = await fetchSamlMetadata(w.metadataUrl!);
    } catch {
      return this.unreachable(w, now);
    }
    let found;
    try {
      found = await this.keycloak.inspectSamlMetadata(xml);
    } catch (err) {
      // The address answered, but with metadata the checks refuse (a weak key, no valid certificate). That is an answer, not
      // silence, so it never starts the "has not answered" count; nothing is trusted from it. A problem on our side (the
      // sign-in server being down) leaves the state alone, and the next look tries again.
      if (err instanceof BadRequestException) {
        // It is shown on the method's page, and mailed once for each new reason (again tomorrow if the mail did not queue).
        const reason = refusalReason(err.message);
        await this.pins.setWatch(w.orgId, w.alias, { fetchOkAt: now, unreachableSince: null, unreachableMailedAt: null });
        if (w.refusedReason !== reason) {
          await this.pins.setWatch(w.orgId, w.alias, { refusedReason: reason, refusedSeenAt: now, refusedMailedAt: null });
        } else if (w.refusedMailedAt !== null) return [];
        if ((await this.mail(w, 'refused', null, false, reason)) > 0) {
          await this.pins.setWatch(w.orgId, w.alias, { refusedMailedAt: now });
          return [`${w.alias}:refused`];
        }
        return [];
      }
      throw err;
    }
    const delta = certDelta(splitCertificates(config.signingCertificate), splitCertificates(found.imported.signingCertificate));
    const entityChanged = found.entityId !== w.entityId;
    if (delta.fresh.length === 0 && delta.gone.length === 0 && !entityChanged) {
      await this.pins.setWatch(w.orgId, w.alias, {
        fetchOkAt: now, unreachableSince: null, unreachableMailedAt: null, pending: null, pendingSeenAt: null, pendingMailedAt: null, pendingRemindedAt: null,
        refusedReason: null, refusedSeenAt: null, refusedMailedAt: null,
      });
      return [];
    }
    const pending: PendingCerts = {
      fresh: delta.fresh.map((c) => ({ fingerprint: c.fingerprint, notAfter: c.notAfter, notBefore: c.notBefore })),
      gone: delta.gone,
      entityChanged,
    };
    const base = { fetchOkAt: now, unreachableSince: null, unreachableMailedAt: null, refusedReason: null, refusedSeenAt: null, refusedMailedAt: null } as const;
    const same = w.pending !== null && pendingKey(w.pending) === pendingKey(pending);
    // A certificate the provider dropped while another held one is still listed is a normal rotation. It shows on the
    // page, with a way to stop trusting it, and sends nothing.
    if (!entityChanged && delta.fresh.length === 0 && delta.kept > 0) {
      if (!same) await this.pins.setWatch(w.orgId, w.alias, { ...base, pending, pendingSeenAt: now, pendingMailedAt: now, pendingRemindedAt: now });
      else await this.pins.setWatch(w.orgId, w.alias, base);
      return [];
    }
    const step: CertNoticeStep = entityChanged ? 'entity' : pending.fresh.length > 0 ? 'new' : 'gone';
    if (!same) {
      // The change is written down first, then mailed, and marked as mailed only when the mail was queued: a crash or a
      // failed mail means one more mail tomorrow, never a missing one.
      await this.pins.setWatch(w.orgId, w.alias, { ...base, pending, pendingSeenAt: now, pendingMailedAt: null, pendingRemindedAt: null });
      if ((await this.mail(w, step, pending, false)) > 0) await this.pins.setWatch(w.orgId, w.alias, { pendingMailedAt: now });
      return [`${w.alias}:${step}`];
    }
    await this.pins.setWatch(w.orgId, w.alias, base);
    const seen = w.pendingSeenAt?.getTime() ?? now.getTime();
    if (w.pendingMailedAt === null) {
      if ((await this.mail(w, step, pending, false)) > 0) await this.pins.setWatch(w.orgId, w.alias, { pendingMailedAt: now });
      return [];
    }
    if (w.pendingRemindedAt === null && now.getTime() - seen >= REMIND_AFTER_DAYS * DAY_MS) {
      if ((await this.mail(w, step, pending, true)) > 0) {
        await this.pins.setWatch(w.orgId, w.alias, { pendingRemindedAt: now });
        return [`${w.alias}:${step}-reminder`];
      }
    }
    return [];
  }

  private async unreachable(w: SamlWatch, now: Date): Promise<string[]> {
    const since = w.unreachableSince ?? now;
    if (w.unreachableSince === null) await this.pins.setWatch(w.orgId, w.alias, { unreachableSince: since });
    if (w.unreachableMailedAt !== null || now.getTime() - since.getTime() < REMIND_AFTER_DAYS * DAY_MS) return [];
    if ((await this.mail(w, 'unreachable', null, false)) === 0) return [];
    await this.pins.setWatch(w.orgId, w.alias, { unreachableMailedAt: now });
    return [`${w.alias}:unreachable`];
  }

  /** Mail every admin of the organization. Returns how many were queued. */
  private async mail(w: SamlWatch, step: CertNoticeStep, pending: PendingCerts | null, reminder: boolean, reason?: string): Promise<number> {
    try {
      const admins = await this.prisma.user.findMany({ where: { orgId: w.orgId, orgRole: 'admin', deletedAt: null, kind: 'person' }, select: { id: true } });
      if (admins.length === 0) return 0;
      return await this.notifications.notifyMany(
        admins.map((a) => a.id),
        'sign_in_address',
        {
          kind: 'cert_change',
          alias: w.alias,
          host: '',
          turnedOff: false,
          certStep: step,
          reminder,
          fresh: pending?.fresh.map((c) => ({ fingerprint: c.fingerprint, notAfter: c.notAfter, notBefore: c.notBefore })) ?? [],
          gone: pending?.gone ?? [],
          ...(reason !== undefined ? { reason } : {}),
        },
      );
    } catch (err) {
      this.log.warn(`Could not send the certificate notice: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
  }
}

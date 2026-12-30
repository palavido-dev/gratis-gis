// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { certDelta, lastValidDay, pendingKey, withoutExpired, type PendingCerts } from './saml-certificates.js';
import { fetchSamlMetadata, splitCertificates, type SamlPreset } from './saml-metadata.js';
import { SamlPinStore, type SamlWatch } from './saml-pin.js';
import { SecretExpiryStore } from './secret-expiry.js';

const DAY_MS = 86_400_000;
/** A reminder goes this long after a change was first seen, and a warning goes when the address has been silent this long. */
const REMIND_AFTER_DAYS = 7;

export type CertNoticeStep = 'new' | 'gone' | 'entity' | 'unreachable';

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
    // Expired certificates go, but only when another valid one stays.
    const keep = withoutExpired(splitCertificates(config.signingCertificate), now);
    if (keep !== null) {
      const preset: SamlPreset = (await this.pins.get(w.orgId, w.alias))?.preset ?? 'other';
      await this.keycloak.replaceSamlMetadata({ alias: w.alias, imported: { ...config, signingCertificate: keep.join(',') }, preset });
      config = { ...config, signingCertificate: keep.join(',') };
      void this.audit.record({
        orgId: w.orgId, actorUserId: null, action: 'admin.security', targetType: 'saml', targetId: w.alias, outcome: 'succeeded',
        detail: { op: 'drop-expired-certificates', remaining: keep.length },
      });
      did.push(`${w.alias}:dropped-expired`);
    }
    const day = lastValidDay(config);
    if (day !== null) await this.expiry.set(w.orgId, w.alias, 'cert', day);
    if (w.metadataUrl !== null) did.push(...(await this.fetchOne(w, config, now)));
    return did;
  }

  private async fetchOne(w: SamlWatch, config: Record<string, string>, now: Date): Promise<string[]> {
    let found;
    try {
      found = await this.keycloak.inspectSamlMetadata(await fetchSamlMetadata(w.metadataUrl!));
    } catch {
      return this.unreachable(w, now);
    }
    const delta = certDelta(splitCertificates(config.signingCertificate), splitCertificates(found.imported.signingCertificate));
    const entityChanged = found.entityId !== w.entityId;
    if (delta.fresh.length === 0 && delta.gone.length === 0 && !entityChanged) {
      await this.pins.setWatch(w.orgId, w.alias, {
        fetchOkAt: now, unreachableSince: null, unreachableMailedAt: null, pending: null, pendingSeenAt: null, pendingMailedAt: null, pendingRemindedAt: null,
      });
      return [];
    }
    const pending: PendingCerts = {
      fresh: delta.fresh.map((c) => ({ fingerprint: c.fingerprint, notAfter: c.notAfter })),
      gone: delta.gone,
      entityChanged,
    };
    const step: CertNoticeStep = entityChanged ? 'entity' : pending.fresh.length > 0 ? 'new' : 'gone';
    const same = w.pending !== null && pendingKey(w.pending) === pendingKey(pending);
    const base = { fetchOkAt: now, unreachableSince: null, unreachableMailedAt: null } as const;
    if (!same) {
      // Claim it first by writing the change down, then mail; a failed mail is retried tomorrow.
      await this.pins.setWatch(w.orgId, w.alias, { ...base, pending, pendingSeenAt: now, pendingMailedAt: now, pendingRemindedAt: null });
      if ((await this.mail(w, step, pending, false)) === 0) await this.pins.setWatch(w.orgId, w.alias, { pendingMailedAt: null });
      return [`${w.alias}:${step}`];
    }
    await this.pins.setWatch(w.orgId, w.alias, base);
    const seen = w.pendingSeenAt?.getTime() ?? now.getTime();
    if (w.pendingMailedAt === null) {
      // The earlier mail did not go out.
      if ((await this.mail(w, step, pending, false)) > 0) await this.pins.setWatch(w.orgId, w.alias, { pendingMailedAt: now });
      return [];
    }
    if (w.pendingRemindedAt === null && now.getTime() - seen >= REMIND_AFTER_DAYS * DAY_MS) {
      await this.pins.setWatch(w.orgId, w.alias, { pendingRemindedAt: now });
      if ((await this.mail(w, step, pending, true)) === 0) await this.pins.setWatch(w.orgId, w.alias, { pendingRemindedAt: null });
      return [`${w.alias}:${step}-reminder`];
    }
    return [];
  }

  private async unreachable(w: SamlWatch, now: Date): Promise<string[]> {
    const since = w.unreachableSince ?? now;
    await this.pins.setWatch(w.orgId, w.alias, { unreachableSince: since });
    if (w.unreachableMailedAt !== null || now.getTime() - since.getTime() < REMIND_AFTER_DAYS * DAY_MS) return [];
    await this.pins.setWatch(w.orgId, w.alias, { unreachableMailedAt: now });
    if ((await this.mail(w, 'unreachable', null, false)) === 0) {
      await this.pins.setWatch(w.orgId, w.alias, { unreachableMailedAt: null });
      return [];
    }
    return [`${w.alias}:unreachable`];
  }

  /** Mail every admin of the organization. Returns how many were queued. */
  private async mail(w: SamlWatch, step: CertNoticeStep, pending: PendingCerts | null, reminder: boolean): Promise<number> {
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
          fresh: pending?.fresh.map((c) => ({ fingerprint: c.fingerprint, notAfter: c.notAfter })) ?? [],
          gone: pending?.gone ?? [],
        },
      );
    } catch (err) {
      this.log.warn(`Could not send the certificate notice: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
  }
}

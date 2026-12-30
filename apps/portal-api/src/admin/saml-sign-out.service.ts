// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { ProviderCheckService } from '../auth/provider-check.service.js';
import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { SamlPinStore } from './saml-pin.js';

/**
 * Ends the sessions of everyone on a SAML method after an admin asked for it. The request is a row (the method's
 * sign-out time, written first, which already refuses older tokens), so it survives a restart: `kick` starts it at once
 * on the instance that took the click, and a minute pass on the leader takes up any request nobody is working on,
 * including one whose worker died (no sign of life for ten minutes). Two workers cannot both take a request.
 * Progress is written every 25 people, which the method's page shows.
 */
@Injectable()
export class SamlSignOutService {
  private readonly log = new Logger(SamlSignOutService.name);
  private readonly running = new Set<string>();

  constructor(
    private readonly pins: SamlPinStore,
    private readonly keycloak: KeycloakAdminService,
    private readonly providerCheck: ProviderCheckService,
    private readonly leader: LeaderElectionService,
  ) {}

  @Cron('30 * * * * *', { name: 'saml-sign-out' })
  @RunAsSystem('cron:saml-sign-out')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun() || process.env.GRATIS_SAML !== 'on') return;
    try {
      await this.runWaiting();
    } catch (err) {
      this.log.warn(`SAML sign-out pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Take up every request nobody is working on. Returns the methods worked, as `${org}:${alias}`, for tests. */
  async runWaiting(now: Date = new Date()): Promise<string[]> {
    const did: string[] = [];
    for (const w of await this.pins.waitingSignOuts(now)) {
      if (await this.runOne(w.orgId, w.alias, w.requestedAt, now)) did.push(`${w.orgId}:${w.alias}`);
    }
    return did;
  }

  /** Start the request just written, without waiting for it. A failure is left for the minute pass and the page. */
  kick(orgId: string, alias: string, requestedAt: Date): void {
    void this.runOne(orgId, alias, requestedAt, new Date()).catch((err: unknown) => {
      this.log.warn(`SAML sign-out of ${alias} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async runOne(orgId: string, alias: string, requestedAt: Date, now: Date): Promise<boolean> {
    const key = `${orgId}:${alias}`;
    if (this.running.has(key)) return false;
    this.running.add(key);
    try {
      // The worker's own id: every write below matches it, so a worker that was replaced can no longer write.
      const worker = randomUUID();
      if (!(await this.pins.claimSignOut(orgId, alias, requestedAt, worker, now))) return false;
      let linked: string[] = [];
      let lookupFailed = false;
      try {
        // A sign of life after each page of the list: with a slow Keycloak and many people the read alone can take minutes.
        linked = await this.keycloak.linkedUserIds(alias, async () => {
          if (!(await this.pins.signOutBeat(orgId, alias, requestedAt, worker, new Date()))) throw new Error('replaced');
        });
      } catch (err) {
        if (err instanceof Error && err.message === 'replaced') {
          this.log.log(`SAML sign-out of ${alias} handed over`);
          return true;
        }
        lookupFailed = true;
      }
      const at = () => new Date();
      try {
        const out = await this.providerCheck.endMethodSessions(orgId, alias, linked, (c) =>
          this.pins.signOutProgress(orgId, alias, requestedAt, worker, at(), { total: c.total, done: c.done, failed: c.failed }),
        );
        await this.pins.signOutProgress(orgId, alias, requestedAt, worker, at(), {
          total: out.total,
          done: out.total,
          failed: out.failed,
          finished: true,
          error: lookupFailed ? 'lookup' : null,
        });
      } catch (err) {
        if (err instanceof Error && err.message === 'replaced') {
          // A newer request or another worker took over: normal, and nothing more is written.
          this.log.log(`SAML sign-out of ${alias} handed over`);
          return true;
        }
        // Stopped by an error: shown as its own sentence, so the admin asks again. Not counted as a person.
        this.log.warn(`SAML sign-out of ${alias} stopped: ${err instanceof Error ? err.message : String(err)}`);
        await this.pins.signOutProgress(orgId, alias, requestedAt, worker, at(), { total: 0, done: 0, failed: 0, finished: true, error: 'stopped' });
      }
      return true;
    } finally {
      this.running.delete(key);
    }
  }
}

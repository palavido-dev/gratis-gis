// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Client as PgClient } from 'pg';

/**
 * Leader election for the polling job workers in portal-worker (the
 * managed geocoder, travel time and web address refreshes).
 *
 * These loops used to ask LeaderElectionService, the cron leader. In
 * production that never worked: portal-worker runs with
 * ENABLE_CRONS=false (it has no @Cron jobs), so it never takes the cron
 * lock, and the portal-api replicas that do take it do not run these
 * loops. Nobody was ever the leader, so a build requested on the admin
 * page was never started.
 *
 * Job workers have their own lock (scope 2, a different key from the
 * cron lock), taken by whichever portal-worker gets there first, no
 * matter what ENABLE_CRONS says. The lock is a Postgres session
 * advisory lock held on one dedicated connection, so a dropped
 * connection frees it and the next tick of another worker (or this one)
 * takes it again.
 */
const LEADER_NAMESPACE = 0x47474953; // 'GGIS', same namespace as the cron lock
export const LEADER_SCOPE_JOB_WORKERS = 2;
const POLL_MS = 15_000;

@Injectable()
export class JobLeaderService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(JobLeaderService.name);
  private client: PgClient | null = null;
  private isLeader = false;
  private connecting = false;
  private stopped = false;
  private pollTimer: NodeJS.Timeout | null = null;

  async onModuleInit(): Promise<void> {
    if (!process.env.DATABASE_URL) {
      // Nothing to elect over (a test or a one-process setup): lead.
      this.log.warn('DATABASE_URL not set; this process runs the job workers without a lock.');
      this.isLeader = true;
      return;
    }
    await this.connectAndAcquire();
    this.pollTimer = setInterval(() => {
      void this.reconcile();
    }, POLL_MS);
    this.pollTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    const client = this.client;
    this.client = null;
    this.isLeader = false;
    if (client) {
      try {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [
          LEADER_NAMESPACE,
          LEADER_SCOPE_JOB_WORKERS,
        ]);
      } catch {
        /* shutting down anyway */
      }
      try {
        await client.end();
      } catch {
        /* shutting down anyway */
      }
    }
  }

  /** True while this process holds the job worker lock. */
  shouldRun(): boolean {
    return this.isLeader;
  }

  private async connectAndAcquire(): Promise<void> {
    if (this.stopped || this.connecting || this.client) return;
    this.connecting = true;
    // keepAlive and a statement timeout so a half-dead TCP connection
    // cannot hold the lock while SELECT 1 hangs (#946).
    const client = new PgClient({
      connectionString: process.env.DATABASE_URL,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      statement_timeout: 15_000,
      query_timeout: 15_000,
    });
    // Attached before connect so a failure demotes instead of throwing
    // into the process-level handler.
    client.on('error', (err) => {
      this.log.warn(
        `Job leader lock connection error: ${err instanceof Error ? err.message : err}. Demoting; will retry.`,
      );
      void this.onClientDropped(client);
    });
    client.on('end', () => {
      void this.onClientDropped(client);
    });
    try {
      await client.connect();
      this.client = client;
      await this.tryAcquire();
    } catch (err) {
      this.log.warn(
        `Job leader connect/acquire failed: ${err instanceof Error ? err.message : err}. Staying follower; will retry.`,
      );
      this.isLeader = false;
      this.client = null;
      try {
        await client.end();
      } catch {
        /* best effort */
      }
    } finally {
      this.connecting = false;
    }
  }

  private async tryAcquire(): Promise<void> {
    if (!this.client) return;
    const result = await this.client.query<{ got: boolean }>(
      'SELECT pg_try_advisory_lock($1, $2) AS got',
      [LEADER_NAMESPACE, LEADER_SCOPE_JOB_WORKERS],
    );
    const got = result.rows[0]?.got === true;
    if (got && !this.isLeader) {
      this.isLeader = true;
      this.log.log('Job worker lock acquired; this process runs the geocoder, travel time and feed refresh loops.');
    } else if (!got) {
      this.isLeader = false;
    }
  }

  private async reconcile(): Promise<void> {
    if (this.stopped) return;
    if (!this.client) {
      await this.connectAndAcquire();
      return;
    }
    if (!this.isLeader) {
      try {
        await this.tryAcquire();
      } catch (err) {
        this.log.warn(`Job leader reacquire failed: ${err instanceof Error ? err.message : err}`);
        await this.onClientDropped(this.client);
      }
      return;
    }
    // Leading: a dead connection has already released the lock.
    try {
      await this.client.query('SELECT 1');
    } catch {
      this.log.warn('Job leader liveness check failed; the lock is gone. Demoting.');
      await this.onClientDropped(this.client);
    }
  }

  private async onClientDropped(from: PgClient): Promise<void> {
    if (this.client && this.client !== from) return;
    this.isLeader = false;
    this.client = null;
    try {
      await from.end();
    } catch {
      /* already gone */
    }
  }
}

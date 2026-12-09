// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Optional } from '@nestjs/common';

import { stagingDiskPath } from '../ingest/ingest-staging.service.js';
import { isAnalysisEnabled } from '../analysis/analysis-tiers.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';

const TIMEOUT_MS = 2000;

export type CheckState = 'ok' | 'down' | 'unconfigured';

/** An import queued longer than this means no worker is taking jobs. */
const QUEUE_STALL_MS = 10 * 60_000;

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Origin plus any base path, without credentials, query or trailing
 * slash. The NAS stack serves Keycloak under /auth, so dropping the
 * path made the identity check 404 while sign-in worked.
 */
export function baseUrlOnly(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/**
 * Privileged readiness. The public /health probe stays a database
 * check with no dependency names beyond that. This one adds object
 * storage, the identity realm, and the job queue, and it does not
 * return credentials or URLs that contain them.
 */
/**
 * Analysis is on when ANALYSIS_TIERS includes server-heavy, the same
 * switch the API uses to accept or refuse analysis work. GRATIS_ANALYSIS
 * is a NAS bootstrap input that never reaches portal-api.
 */
export function analysisConfigured(
  tiers: string | undefined = process.env.ANALYSIS_TIERS,
): 'on' | 'off' {
  return isAnalysisEnabled(tiers) ? 'on' : 'off';
}

@Injectable()
export class ReadinessService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly storage?: StorageService,
  ) {}

  async check(): Promise<{
    database: CheckState;
    objectStore: CheckState;
    identity: CheckState;
    queue: CheckState;
    analysis: { configured: string; diskWarning: boolean };
  }> {
    const database = await this.pingDatabase();
    // The bundled store has a health endpoint. An outside S3-compatible
    // store (STORAGE_MODE=external) has none that is the same
    // everywhere, so the check is a HeadBucket with the portal's own
    // credentials.
    const objectStore: CheckState =
      (process.env.STORAGE_MODE ?? '').trim().toLowerCase() === 'external'
        ? this.storage
          ? await withTimeout(this.storage.checkBucket())
              .then((ok) => (ok ? 'ok' : 'down'))
              .catch(() => 'down' as const)
          : 'unconfigured'
        : await this.ping(baseUrlOnly(process.env.MINIO_ENDPOINT), '/minio/health/live');
    const identity = await this.ping(
      baseUrlOnly(process.env.KEYCLOAK_URL),
      // Same default realm as the JWT strategy and Keycloak admin
      // client. 'gratis' named a realm that does not exist, so a bare
      // install reported identity down while sign-in worked.
      `/realms/${encodeURIComponent(process.env.KEYCLOAK_REALM || 'gratis-gis')}/.well-known/openid-configuration`,
    );
    const queue = await this.pingQueue();
    const configured = analysisConfigured();
    return {
      database,
      objectStore,
      identity,
      queue,
      analysis: {
        configured,
        diskWarning: configured === 'on' && (await this.lowDisk()),
      },
    };
  }

  private async pingDatabase(): Promise<CheckState> {
    try {
      await withTimeout(this.prisma.$queryRaw`SELECT 1`);
      return 'ok';
    } catch {
      return 'down';
    }
  }

  /**
   * The queue is down when an import has waited longer than a worker
   * takes to pick one up and nothing is running, which is what a
   * stopped worker looks like. Counting rows only proved the database
   * was up.
   */
  private async pingQueue(): Promise<CheckState> {
    try {
      // System work: the queue is shared by every org, and this is an
      // operator report on the whole install.
      const stuck = await withTimeout(
        runAsSystem('readiness-queue', async () =>
          this.prisma.importJob.count({
            where: {
              status: 'queued',
              createdAt: { lt: new Date(Date.now() - QUEUE_STALL_MS) },
            },
          }),
        ),
      );
      if (stuck === 0) return 'ok';
      // Waiting behind a long import is normal.
      const running = await withTimeout(
        runAsSystem('readiness-queue', async () =>
          this.prisma.importJob.count({ where: { status: 'running' } }),
        ),
      );
      return running > 0 ? 'ok' : 'down';
    } catch {
      return 'down';
    }
  }

  private async ping(origin: string | null, path: string): Promise<CheckState> {
    if (!origin) return 'unconfigured';
    try {
      const res = await withTimeout(fetch(`${origin}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) }));
      return res.ok ? 'ok' : 'down';
    } catch {
      return 'down';
    }
  }

  private async lowDisk(): Promise<boolean> {
    try {
      const { statfs } = await import('node:fs/promises');
      const stat = await statfs(stagingDiskPath());
      const free = BigInt(stat.bsize) * BigInt(stat.bavail);
      return free < 2n * 1024n * 1024n * 1024n;
    } catch {
      return false;
    }
  }
}

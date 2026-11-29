// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { isMultiTenant } from '../common/tenancy.js';
import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { orgOwner } from './object-keys.js';
import { StorageQuotaService } from './storage-quota.service.js';
import { StorageService } from './storage.service.js';

/**
 * Settles holds whose time ran out: an upload that was presigned and
 * never finished, or whose ledger write failed. For each, the object
 * is looked up in the store. If it is there, it goes into the usage
 * ledger at its real size (which also drops the hold), so bytes that
 * landed are never left uncounted. If it is not, the hold is dropped.
 */
@Injectable()
export class StorageHoldSweepService {
  private readonly log = new Logger(StorageHoldSweepService.name);

  constructor(
    private readonly quota: StorageQuotaService,
    private readonly storage: StorageService,
    private readonly leader: LeaderElectionService,
  ) {}

  @Cron('0 */10 * * * *', { name: 'storage-hold-sweep', timeZone: 'UTC' })
  @RunAsSystem('cron:storage-hold-sweep')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      await this.sweep();
    } catch (err) {
      this.log.warn(`Storage hold sweep failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** One pass over the holds past their time. Returns what it did. */
  async sweep(): Promise<{ recorded: number; dropped: number; kept: number }> {
    const out = { recorded: 0, dropped: 0, kept: 0 };
    if (!isMultiTenant()) return out;
    for (const hold of await this.quota.expiredHolds()) {
      try {
        const owner = orgOwner(hold.orgId);
        const size = await this.storage.headObjectSize(hold.key, owner);
        if (size === null) {
          await this.quota.dropHold(hold.id);
          out.dropped += 1;
          continue;
        }
        // Records the object and releases the hold by key. A failed
        // ledger write leaves the hold, so it is tried again next pass.
        await this.storage.recordStoredSize(hold.key, owner, size);
        out.recorded += 1;
      } catch (err) {
        out.kept += 1;
        this.log.warn(
          `Could not settle the hold on ${hold.key}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return out;
  }
}

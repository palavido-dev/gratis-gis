// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { deleteIfUnreferenced } from './key-ownership.js';
import { ObjectKeyRefusedError, orgOwner } from './object-keys.js';
import { StorageService } from './storage.service.js';

/** How long a file removed by a move's clean-up waits before its stored object is really deleted. */
export const ATTACHMENT_TRASH_DAYS = 7;

/** Rows looked at per pass of the sweep; a big backlog finishes over several passes. */
const SWEEP_BATCH = 500;

/**
 * Deletes the stored objects of files a move's clean-up removed, once they have waited
 * ATTACHMENT_TRASH_DAYS. The trash row goes first, then the object, and only when no other row still names
 * the key, so two rows sharing an object stay safe. A failed delete leaves the object for the orphan
 * sweep, which is the safe failure.
 */
@Injectable()
export class AttachmentTrashService {
  private readonly log = new Logger(AttachmentTrashService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly leader: LeaderElectionService,
  ) {}

  @Cron('0 30 3 * * *', { name: 'attachment-trash-purge', timeZone: 'UTC' })
  @RunAsSystem('cron:attachment-trash-purge')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      await this.purgeExpired();
    } catch (err) {
      this.log.warn(`Attachment trash purge failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** One sweep (all passes). Returns how many rows it dropped and objects it deleted. */
  async purgeExpired(now: Date = new Date()): Promise<{ rows: number; objects: number }> {
    const cutoff = new Date(now.getTime() - ATTACHMENT_TRASH_DAYS * 24 * 60 * 60 * 1000);
    const out = { rows: 0, objects: 0 };
    for (;;) {
      const batch = await this.prisma.featureAttachmentTrash.findMany({
        where: { deletedAt: { lt: cutoff } },
        orderBy: { deletedAt: 'asc' },
        take: SWEEP_BATCH,
        select: { id: true, orgId: true, storageKey: true },
      });
      if (batch.length === 0) return out;
      for (const t of batch) {
        // Only the sweep that removes the row goes on to the object.
        const gone = await this.prisma.featureAttachmentTrash.deleteMany({ where: { id: t.id } });
        if (gone.count === 0) continue;
        out.rows += 1;
        try {
          if (await deleteIfUnreferenced(this.prisma, this.storage, t.storageKey, orgOwner(t.orgId))) {
            out.objects += 1;
          }
        } catch (err) {
          if (!(err instanceof ObjectKeyRefusedError)) {
            this.log.warn(`Left ${t.storageKey} in storage: ${err instanceof Error ? err.message : err}`);
          }
        }
      }
      if (batch.length < SWEEP_BATCH) return out;
    }
  }
}

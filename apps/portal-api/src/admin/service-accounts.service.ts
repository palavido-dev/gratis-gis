// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ItemType, Prisma } from '@prisma/client';

import { disableLocalAccount, enableLocalAccount } from '../auth/account-disable.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { ApiKeyService, type ApiKeySummary } from '../auth/api-key.service.js';
import { serviceEmail, serviceUsername, type ServiceRole } from '../auth/service-account.js';
import { collectorAccessOnReassign } from '../data-layer/collection-provenance.js';
import { rulesSetByOnReassign } from '../data-layer/layer-rules-provenance.js';
import { provenanceOnReassign } from '../scripts/script-provenance.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** An account with no key used in this many days is flagged (a flag only: nothing is switched off). */
export const SERVICE_UNUSED_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ServiceAccountOut {
  id: string;
  name: string;
  username: string;
  note: string | null;
  role: ServiceRole;
  disabled: boolean;
  createdAt: Date;
  contact: { id: string; name: string; state: 'active' | 'disabled' | 'removed' } | null;
  activeKeys: number;
  lastUsedAt: Date | null;
  /** Reasons an admin should look at this account. */
  flags: Array<'contact_disabled' | 'contact_removed' | 'no_contact' | 'no_keys' | 'unused_90_days'>;
  /** Items and groups the account owns (a delete needs a new owner for them). */
  ownedItems: number;
  ownedGroups: number;
}

export interface ServiceKeyOut extends ApiKeySummary {
  /** Who made the key; flagged when that admin is no longer active. */
  madeBy: { id: string; name: string; active: boolean } | null;
}

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

@Injectable()
export class ServiceAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly apiKeys: ApiKeyService,
    @Optional() private readonly authSync?: AuthSyncService,
  ) {}

  private async contactOf(orgId: string, id: string): Promise<{ id: string; fullName: string; username: string }> {
    const c = await this.prisma.user.findFirst({
      where: { id, orgId, kind: 'person', deletedAt: null, disabledAt: null },
      select: { id: true, fullName: true, username: true },
    });
    if (!c) throw new BadRequestException('Pick a person who is active in this organization as the contact.');
    return c;
  }

  private async load(orgId: string, id: string) {
    const row = await this.prisma.user.findFirst({ where: { id, orgId, kind: 'service' } });
    if (!row) throw new NotFoundException('Service account not found.');
    return row;
  }

  async list(orgId: string): Promise<{ accounts: ServiceAccountOut[]; lost: Array<{ id: string; name: string }> }> {
    const rows = await this.prisma.user.findMany({
      where: { orgId, kind: 'service' },
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
      include: { serviceContact: { select: { id: true, fullName: true, deletedAt: true, disabledAt: true } } },
    });
    const ids = rows.filter((r) => r.deletedAt === null).map((r) => r.id);
    const [keys, items, groups] = await Promise.all([
      ids.length ? this.prisma.apiKey.findMany({ where: { userId: { in: ids }, revokedAt: null }, select: { userId: true, expiresAt: true, lastUsedAt: true } }) : [],
      ids.length ? this.prisma.item.groupBy({ by: ['ownerId'], where: { ownerId: { in: ids } }, _count: { _all: true } }) : [],
      ids.length ? this.prisma.group.groupBy({ by: ['ownerId'], where: { ownerId: { in: ids } }, _count: { _all: true } }) : [],
    ]);
    const now = Date.now();
    const accounts: ServiceAccountOut[] = [];
    const lost: Array<{ id: string; name: string }> = [];
    for (const r of rows) {
      if (r.deletedAt !== null) {
        // Deleted on purpose: the delete stamps disabledAt with the same moment. Anything else was removed by
        // something else (an older version's sync after a rollback) and can be restored.
        if (r.disabledAt === null || r.disabledAt.getTime() !== r.deletedAt.getTime()) lost.push({ id: r.id, name: r.fullName });
        continue;
      }
      const live = keys.filter((k) => k.userId === r.id && (k.expiresAt === null || k.expiresAt.getTime() > now));
      const lastUsed = live.reduce<Date | null>((a, k) => (k.lastUsedAt !== null && (a === null || k.lastUsedAt > a) ? k.lastUsedAt : a), null);
      const c = r.serviceContact;
      const flags: ServiceAccountOut['flags'] = [];
      if (c === null) flags.push(r.serviceContactId === null ? 'no_contact' : 'contact_removed');
      else if (c.deletedAt !== null) flags.push('contact_removed');
      else if (c.disabledAt !== null) flags.push('contact_disabled');
      if (live.length === 0) flags.push('no_keys');
      else if ((lastUsed?.getTime() ?? r.createdAt.getTime()) < now - SERVICE_UNUSED_DAYS * DAY_MS) flags.push('unused_90_days');
      accounts.push({
        id: r.id,
        name: r.fullName,
        username: r.username,
        note: r.serviceNote,
        role: r.orgRole === 'contributor' ? 'contributor' : 'viewer',
        disabled: r.disabledAt !== null,
        createdAt: r.createdAt,
        contact: c === null ? null : { id: c.id, name: c.fullName, state: c.deletedAt !== null ? 'removed' : c.disabledAt !== null ? 'disabled' : 'active' },
        activeKeys: live.length,
        lastUsedAt: lastUsed,
        flags,
        ownedItems: items.find((i) => i.ownerId === r.id)?._count._all ?? 0,
        ownedGroups: groups.find((g) => g.ownerId === r.id)?._count._all ?? 0,
      });
    }
    return { accounts, lost };
  }

  async create(orgId: string, input: { name: string; note?: string | null; role: ServiceRole; contactId: string }): Promise<{ id: string }> {
    const name = input.name.trim();
    if (name === '') throw new BadRequestException('Give the account a name.');
    await this.contactOf(orgId, input.contactId);
    const id = randomUUID();
    await this.prisma.user.create({
      data: {
        id,
        orgId,
        kind: 'service',
        username: serviceUsername(name, id),
        email: serviceEmail(id),
        fullName: name,
        orgRole: input.role,
        subject: null,
        serviceContactId: input.contactId,
        serviceNote: input.note?.trim() ? input.note.trim() : null,
      },
    });
    return { id };
  }

  /** Change the name, note or role, or name another contact. A new contact can also replace the keys. */
  async update(
    orgId: string,
    id: string,
    input: { name?: string; note?: string | null; role?: ServiceRole; contactId?: string; revokeKeys?: boolean },
  ): Promise<{ revokedKeys: number; previousContactId: string | null }> {
    const row = await this.load(orgId, id);
    if (row.deletedAt !== null) throw new NotFoundException('Service account not found.');
    const previousContactId = row.serviceContactId;
    if (input.contactId !== undefined) await this.contactOf(orgId, input.contactId);
    const data: Record<string, unknown> = {};
    if (input.name !== undefined) {
      if (input.name.trim() === '') throw new BadRequestException('Give the account a name.');
      data.fullName = input.name.trim();
    }
    if (input.note !== undefined) data.serviceNote = input.note?.trim() ? input.note.trim() : null;
    if (input.role !== undefined) data.orgRole = input.role;
    if (input.contactId !== undefined) data.serviceContactId = input.contactId;
    let revokedKeys = 0;
    await this.prisma.$transaction(async (tx) => {
      if (Object.keys(data).length > 0) await tx.user.update({ where: { id }, data });
      if (input.revokeKeys === true) {
        revokedKeys = (await tx.apiKey.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } })).count;
      }
    });
    this.authSync?.invalidate(id);
    return { revokedKeys, previousContactId };
  }

  async setDisabled(orgId: string, id: string, disabled: boolean): Promise<{ revokedKeys: number }> {
    const row = await this.load(orgId, id);
    // A delete made here is final: it is not switched back on.
    if (row.deletedAt !== null) throw new NotFoundException('Service account not found.');
    this.authSync?.invalidate(id);
    if (disabled) {
      const r = await disableLocalAccount(this.prisma, id);
      return { revokedKeys: r.revokedKeys };
    }
    await enableLocalAccount(this.prisma, id);
    return { revokedKeys: 0 };
  }

  async keys(orgId: string, id: string): Promise<ServiceKeyOut[]> {
    await this.load(orgId, id);
    const rows = await this.prisma.apiKey.findMany({ where: { userId: id }, orderBy: { createdAt: 'desc' }, take: 200 });
    const makers = rows.map((r) => r.createdById).filter((m): m is string => m !== null);
    const people = makers.length ? await this.prisma.user.findMany({ where: { id: { in: makers } }, select: { id: true, fullName: true, disabledAt: true, deletedAt: true } }) : [];
    return rows.map((r) => {
      const p = people.find((x) => x.id === r.createdById);
      return {
        id: r.id,
        name: r.name,
        prefix: r.prefix,
        readOnly: r.readOnly,
        expiresAt: r.expiresAt,
        lastUsedAt: r.lastUsedAt,
        revokedAt: r.revokedAt,
        createdAt: r.createdAt,
        madeBy: p ? { id: p.id, name: p.fullName, active: p.disabledAt === null && p.deletedAt === null } : null,
      };
    });
  }

  /** An admin makes a key for the account. The token is shown once, here, and never recorded. */
  async mintKey(
    orgId: string,
    id: string,
    admin: AuthUser,
    input: { name: string; readOnly?: boolean; expiresInDays?: number | null },
  ): Promise<ApiKeySummary & { token: string }> {
    await this.load(orgId, id);
    // The check and the new key are one step, so a switch-off in between cannot leave a live key on a switched-off
    // account, and the maker is written with the key.
    return this.prisma.$transaction(async (tx) => {
      // A no-op update takes the row lock a switch-off also takes, and checks the conditions again after waiting for it.
      const live = await tx.user.updateMany({ where: { id, orgId, kind: 'service', deletedAt: null, disabledAt: null }, data: { disabledAt: null } });
      if (live.count === 0) throw new ConflictException('This account is switched off. Switch it on to make a key.');
      return this.apiKeys.create({ ...admin, id } as AuthUser, { ...input, createdById: admin.id }, tx);
    });
  }

  async revokeKey(orgId: string, id: string, keyId: string): Promise<ApiKeySummary> {
    const row = await this.load(orgId, id);
    if (row.deletedAt !== null) throw new NotFoundException('Service account not found.');
    return this.apiKeys.revoke(id, keyId);
  }

  /**
   * Delete: keys are revoked first (so a long move cannot keep one working), what the account owns goes to a new
   * owner, and the row is kept as a marked tombstone because other records still point at it.
   */
  async remove(orgId: string, id: string, newOwnerId: string | undefined): Promise<{ movedItems: number; movedGroups: number; movedItemIds: string[] }> {
    const row = await this.load(orgId, id);
    if (row.deletedAt !== null) throw new NotFoundException('Service account not found.');
    const [items, groups] = await Promise.all([
      this.prisma.item.count({ where: { ownerId: id } }),
      this.prisma.group.count({ where: { ownerId: id } }),
    ]);
    if ((items > 0 || groups > 0) && newOwnerId === undefined) {
      throw new ConflictException(`This account owns ${items} item(s), counting any in the trash, and ${groups} group(s). Pick a new owner for them.`);
    }
    if (newOwnerId !== undefined) await this.contactOf(orgId, newOwnerId);
    const at = new Date();
    await disableLocalAccount(this.prisma, id, at);
    let movedItems = 0;
    let movedGroups = 0;
    const movedItemIds: string[] = [];
    await this.prisma.$transaction(async (tx: Tx) => {
      if (newOwnerId !== undefined) {
        // The same stamps a normal owner change writes: code, collector settings and layer rules keep naming whoever set them, and a scheduled script stays paused until the new owner saves it.
        const STAMPED: ItemType[] = ['data_collection', 'data_layer', 'script'];
        const owned = await tx.item.findMany({ where: { ownerId: id, type: { notIn: STAMPED } }, select: { id: true } });
        const stamped = await tx.item.findMany({ where: { ownerId: id, type: { in: STAMPED } }, select: { id: true, type: true, data: true } });
        const plain: string[] = owned.map((o: { id: string }) => o.id);
        movedItemIds.push(...plain);
        for (const it of stamped) {
          movedItemIds.push(it.id);
          const data =
            it.type === 'data_collection' ? collectorAccessOnReassign(it.data, id)
            : it.type === 'data_layer' ? rulesSetByOnReassign(it.data, id)
            : it.type === 'script' ? provenanceOnReassign(it.data, id)
            : undefined;
          await tx.item.update({ where: { id: it.id }, data: { ownerId: newOwnerId, data: data as Prisma.InputJsonValue } });
        }
        if (plain.length > 0) await tx.item.updateMany({ where: { id: { in: plain } }, data: { ownerId: newOwnerId } });
        movedItems = movedItemIds.length;
        movedGroups = (await tx.group.updateMany({ where: { ownerId: id }, data: { ownerId: newOwnerId } })).count;
      }
      // disabledAt and deletedAt carry the same moment: that is how a delete made here is told from a removal made by an older version.
      await tx.user.update({ where: { id }, data: { disabledAt: at, deletedAt: at } });
      await tx.apiKey.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: at } });
    }, { maxWait: 10_000, timeout: 120_000 });
    this.authSync?.invalidate(id);
    return { movedItems, movedGroups, movedItemIds };
  }

  /** Bring back an account an older version removed. Its keys come back too, so the admin revokes any that should stay off. */
  async restore(orgId: string, id: string): Promise<void> {
    const row = await this.load(orgId, id);
    if (row.deletedAt === null) return;
    // Only an account something else removed comes back; a delete made here (disabledAt stamped with the same moment) does not.
    if (row.disabledAt !== null && row.disabledAt.getTime() === row.deletedAt.getTime()) {
      throw new NotFoundException('Service account not found.');
    }
    await this.prisma.user.update({ where: { id }, data: { deletedAt: null } });
    this.authSync?.invalidate(id);
  }
}

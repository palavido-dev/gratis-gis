// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ASSISTANT_TAG, parseCreateLimits, type CreateLimits } from './limits.js';

/** The connection a create call runs under. Only an assistant's create credential has one. */
export interface CreateCaller {
  user: AuthUser;
  grantId: string;
  /** Client name the portal can vouch for, else null. */
  client: string | null;
}

export function callerOf(user: AuthUser | undefined): CreateCaller {
  if (!user || user.authKind !== 'mcp_call' || !user.mcpGrant) {
    // The route is also marked so only a create credential gets here at
    // all; this keeps a future change from opening it to other callers.
    throw new ForbiddenException('This route is for connected assistants only.');
  }
  return { user, grantId: user.mcpGrant.id, client: user.mcpGrant.client };
}

/** What a create route makes. Only some may be shared to groups at creation. */
export type CreateKind = 'osm_layer' | 'geojson_layer' | 'query_layer' | 'map' | 'dashboard' | 'app';
const SHAREABLE_KINDS: ReadonlySet<CreateKind> = new Set(['osm_layer', 'map', 'dashboard', 'app']);

export interface Reservation {
  eventId: string;
  batchId: string;
}

export type ReserveResult =
  | { kind: 'reserved'; reservation: Reservation }
  | { kind: 'repeat'; itemId: string };

/**
 * What the create door does around every create: the runaway guards,
 * idempotent retries, provenance stamping, placing in a folder, sharing
 * to the person's own groups, and the audit entry. The per-kind routes
 * build the item; this makes sure each one is made the same careful way.
 */
@Injectable()
export class AssistantCreateService {
  private readonly log = new Logger(AssistantCreateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  async limitsFor(orgId: string): Promise<CreateLimits> {
    const org = await this.prisma.organization.findFirst({
      where: { id: orgId },
      select: { assistantCreateLimits: true },
    });
    return parseCreateLimits(org?.assistantCreateLimits);
  }

  /**
   * Count this create against the guards BEFORE making the item, and
   * release the count if the create fails. ItemsService makes several
   * rows with no transaction, so the count is reserved first (insert,
   * then count including itself; two racing calls may both be refused,
   * never both let through past the limit by more than the race).
   * A repeated requestId returns the item the first call made.
   */
  async reserve(caller: CreateCaller, requestId: string | undefined): Promise<ReserveResult> {
    const { user, grantId } = caller;
    if (requestId !== undefined) {
      const prior = await this.prisma.assistantCreateEvent.findFirst({
        where: { orgId: user.orgId, grantId, requestId },
        select: { itemId: true },
      });
      if (prior?.itemId) return { kind: 'repeat', itemId: prior.itemId };
      if (prior) {
        throw new HttpException(
          'That request is still being processed. Wait a moment and ask again.',
          HttpStatus.CONFLICT,
        );
      }
    }
    const limits = await this.limitsFor(user.orgId);
    const live = await this.prisma.item.count({
      where: { orgId: user.orgId, ownerId: user.id, createdViaGrantId: { not: null }, deletedAt: null },
    });
    if (live >= limits.liveItemsPerUser) {
      this.tooMany(`You already hold ${live} items made by assistants. Ask the person to remove some before creating more.`);
    }
    let eventId: string;
    try {
      const ev = await this.prisma.assistantCreateEvent.create({
        data: { orgId: user.orgId, grantId, userId: user.id, requestId: requestId ?? null },
        select: { id: true },
      });
      eventId = ev.id;
    } catch {
      // The unique (grant, request) key: a racing duplicate of the same request.
      throw new HttpException('That request is already being processed.', HttpStatus.CONFLICT);
    }
    const hour = new Date(Date.now() - 3600_000);
    const day = new Date(Date.now() - 24 * 3600_000);
    const [perHour, perDay, perUser, perOrg] = await Promise.all([
      this.prisma.assistantCreateEvent.count({ where: { orgId: user.orgId, grantId, createdAt: { gte: hour } } }),
      this.prisma.assistantCreateEvent.count({ where: { orgId: user.orgId, grantId, createdAt: { gte: day } } }),
      this.prisma.assistantCreateEvent.count({ where: { orgId: user.orgId, userId: user.id, createdAt: { gte: day } } }),
      this.prisma.assistantCreateEvent.count({ where: { orgId: user.orgId, createdAt: { gte: day } } }),
    ]);
    let over: string | null = null;
    if (perHour > limits.perGrantPerHour) over = `${limits.perGrantPerHour} items an hour for this connection`;
    else if (perDay > limits.perGrantPerDay) over = `${limits.perGrantPerDay} items a day for this connection`;
    else if (perUser > limits.perUserPerDay) over = `${limits.perUserPerDay} items a day for this person`;
    else if (perOrg > limits.perOrgPerDay) over = `${limits.perOrgPerDay} items a day for this organization`;
    if (over !== null) {
      await this.release(user.orgId, eventId);
      this.tooMany(`The limit of ${over} is reached. Stop creating and tell the person; an admin can raise the limits.`);
    }
    return { kind: 'reserved', reservation: { eventId, batchId: randomUUID() } };
  }

  private tooMany(message: string): never {
    throw new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
  }

  async release(orgId: string, eventId: string): Promise<void> {
    await this.prisma.assistantCreateEvent.deleteMany({ where: { id: eventId, orgId } }).catch(() => undefined);
  }

  /** Mark an item as made by the assistant, and note it on the reservation. */
  async stamp(caller: CreateCaller, r: Reservation, itemId: string): Promise<void> {
    // The reservation learns its item first: if anything after this fails, a
    // retry with the same request id finds the item instead of a stuck 409.
    await this.prisma.assistantCreateEvent.updateMany({
      where: { id: r.eventId, orgId: caller.user.orgId },
      data: { itemId },
    });
    const item = await this.prisma.item.findFirst({ where: { id: itemId, orgId: caller.user.orgId }, select: { tags: true } });
    const tags = Array.from(new Set([...(item?.tags ?? []), ASSISTANT_TAG]));
    await this.prisma.item.updateMany({
      where: { id: itemId, orgId: caller.user.orgId, ownerId: caller.user.id },
      data: { createdViaGrantId: caller.grantId, createdViaBatchId: r.batchId, createdViaClient: caller.client, tags },
    });
  }

  /**
   * Groups the person may share to: only ones they belong to right now.
   * The principal is rebuilt from the database for each call, so removal
   * from a group takes effect at once.
   */
  assertOwnGroups(user: AuthUser, groupIds: readonly string[] | undefined): string[] {
    const wanted = Array.from(new Set(groupIds ?? []));
    const bad = wanted.filter((g) => !user.groupIds.includes(g));
    if (bad.length > 0) {
      throw new ForbiddenException(
        'You can only share with groups the person belongs to. Share with anyone else from the portal.',
      );
    }
    return wanted;
  }

  /** A folder the person owns (smart folders excluded), or a refusal. */
  async assertOwnFolder(user: AuthUser, folderId: string | undefined): Promise<void> {
    if (folderId === undefined) return;
    const f = await this.prisma.item.findFirst({
      where: { id: folderId, orgId: user.orgId, type: 'folder', ownerId: user.id, deletedAt: null },
      select: { data: true },
    });
    if (!f) throw new BadRequestException('folderId must be a folder the person owns.');
    const data = (f.data ?? {}) as { smartQuery?: unknown };
    if (data.smartQuery !== undefined && data.smartQuery !== null) {
      throw new BadRequestException('folderId is a smart folder, which lists items by a saved search. Pick a regular folder.');
    }
  }

  /**
   * Put the new item in the folder and share it, as the person, through the
   * portal's own paths (so every check they have runs). A failure here does
   * not undo the item: it stays private and the response says what did not happen.
   */
  async place(
    caller: CreateCaller,
    itemId: string,
    opts: { kind: CreateKind; folderId?: string | undefined; groupIds: string[] },
  ): Promise<{ folderId: string | null; sharedWith: string[]; warnings: string[] }> {
    const { user } = caller;
    const warnings: string[] = [];
    // Group sharing is only for kinds whose content cannot copy rows the
    // person read or text the model wrote into readers' reach. A kind that
    // copies rows (GeoJSON, from-query layers) is not on the list, so a
    // later route cannot pass groups through by accident.
    if (opts.groupIds.length > 0 && !SHAREABLE_KINDS.has(opts.kind)) {
      throw new ForbiddenException('This kind of item cannot be shared by an assistant. The person can share it from the portal.');
    }
    let folderId: string | null = null;
    if (opts.folderId) {
      // Reads the folder's list, then writes it back: a person editing the same
      // folder at that instant could lose one of the two changes. Accepted.
      try {
        const folder = await this.items.get(user, opts.folderId);
        const data = (folder.data ?? {}) as Record<string, unknown>;
        const kids = Array.isArray(data.childItemIds) ? (data.childItemIds as unknown[]).map(String) : [];
        await this.items.update(user, opts.folderId, {
          data: { ...data, childItemIds: [...kids.filter((k) => k !== itemId), itemId] } as never,
        });
        folderId = opts.folderId;
      } catch (err) {
        this.log.warn(`folder placement failed: ${err instanceof Error ? err.message : 'unknown'}`);
        warnings.push('The layer was made but could not be put in that folder.');
      }
    }
    const sharedWith: string[] = [];
    for (const gid of opts.groupIds) {
      try {
        await this.items.share(user, itemId, { principalType: 'group', principalId: gid, permission: 'view' });
        sharedWith.push(gid);
      } catch (err) {
        this.log.warn(`share failed: ${err instanceof Error ? err.message : 'unknown'}`);
        warnings.push('The layer was made but could not be shared with one of the groups. It is private to the person.');
      }
    }
    return { folderId, sharedWith, warnings };
  }

  async record(
    caller: CreateCaller,
    outcome: 'succeeded' | 'failed' | 'denied',
    detail: Record<string, unknown>,
    targetId: string,
  ): Promise<void> {
    await this.audit?.record({
      orgId: caller.user.orgId,
      actorUserId: caller.user.id,
      action: 'assistant.create',
      targetType: 'item',
      targetId,
      outcome,
      detail: { grant: caller.grantId, client: caller.client ?? 'unverified', ...detail },
    });
  }
}

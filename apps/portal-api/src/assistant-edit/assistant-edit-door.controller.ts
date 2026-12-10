// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, ForbiddenException, HttpException, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { McpEditable } from '../auth/mcp-decorators.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AssistantEditService, type BulkOperation } from './assistant-edit.service.js';

/** Plans one connection may leave waiting for the person at once. */
export const MAX_OPEN_PLANS = 20;
/** Plans one connection may make in an hour. */
export const MAX_PLANS_PER_HOUR = 60;
/** Plan scans one org may have running at once on this server. A scan reads a whole layer. */
export const MAX_CONCURRENT_SCANS = 2;
const scans = new Map<string, number>();
const KINDS: ReadonlySet<string> = new Set([
  'add_field',
  'calculate_field',
  'map_values',
  'update_where',
  'update_rows',
  'add_rows',
  'delete_rows',
]);

class PlanDto {
  @IsUUID('loose') itemId!: string;
  @IsString() @MaxLength(200) layerKey!: string;
  @IsObject() operation!: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(100) requestId?: string;
}

class StatusDto {
  @IsUUID('loose') batchId!: string;
}

/**
 * The edit door: the only routes an assistant's edit credential reaches.
 * An assistant PLANS here and nothing more. A plan writes nothing to the
 * data: the person looks at what it would change and approves it in the
 * portal, a route an assistant credential cannot reach. Nothing here
 * approves, applies, cancels or undoes, and there is no handler that does
 * so for a connection. The plan is stored for the person who connected the
 * assistant, who is the only one that can act on it.
 *
 * Adding @McpEditable() anywhere else is a security decision: the route
 * table test lists every handler that carries it.
 */
@ApiExcludeController()
@Controller('assistant-edit-door')
export class AssistantEditDoorController {
  constructor(
    private readonly edits: AssistantEditService,
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  /** Plan an edit of existing data. Returns the plan; the person approves it in the portal. */
  @McpEditable()
  @Post('plan')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async plan(@CurrentUser() user: AuthUser, @Body() dto: PlanDto) {
    const grant = this.grantOf(user);
    const kind = (dto.operation as { kind?: unknown }).kind;
    if (typeof kind !== 'string' || !KINDS.has(kind)) {
      throw new HttpException(`operation.kind must be one of: ${[...KINDS].join(', ')}.`, 400);
    }
    // Runaway guards. Counted per connection, in the person's own org.
    // A plan that was never approved stops counting once it has expired.
    const now = new Date();
    const open = await this.prisma.assistantEditBatch.count({
      where: {
        orgId: user.orgId,
        grantId: grant.id,
        OR: [
          { status: { in: ['queued', 'running'] } },
          { status: { in: ['planned', 'awaiting_review'] }, expiresAt: { gt: now } },
        ],
      },
    });
    if (open >= MAX_OPEN_PLANS) {
      throw new HttpException(
        `${open} plans are already waiting for the person. Ask them to approve or cancel some, then plan again.`,
        429,
      );
    }
    const hour = await this.prisma.assistantEditBatch.count({
      where: { orgId: user.orgId, grantId: grant.id, createdAt: { gt: new Date(Date.now() - 3_600_000) } },
    });
    if (hour >= MAX_PLANS_PER_HOUR) {
      throw new HttpException('Too many plans in the last hour for this connection. Wait a while before planning more.', 429);
    }
    const busy = scans.get(user.orgId) ?? 0;
    if (busy >= MAX_CONCURRENT_SCANS) {
      throw new HttpException('Other plans for this organization are still being worked out. Wait a minute and plan again.', 429);
    }
    scans.set(user.orgId, busy + 1);
    let out;
    try {
      out = await this.edits.plan(user, {
        itemId: dto.itemId,
        layerKey: dto.layerKey,
        operation: dto.operation as unknown as BulkOperation,
        grantId: grant.id,
        ...(grant.client ? { clientLabel: grant.client } : {}),
        ...(dto.requestId ? { requestId: dto.requestId } : {}),
      });
    } catch (err) {
      await this.record(user, dto.itemId, 'failed', { kind, grantId: grant.id, client: grant.client ?? '' });
      throw err;
    } finally {
      const left = (scans.get(user.orgId) ?? 1) - 1;
      if (left <= 0) scans.delete(user.orgId);
      else scans.set(user.orgId, left);
    }
    await this.record(user, dto.itemId, 'succeeded', {
      kind,
      rows: out.rowsTotal,
      batch: out.batchId,
      grantId: grant.id,
      client: grant.client ?? '',
    });
    return this.forAssistant(out);
  }

  /** Where a plan stands: waiting, running, applied. Only plans this connection made. */
  @McpEditable()
  @Post('status')
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async status(@CurrentUser() user: AuthUser, @Body() dto: StatusDto) {
    const grant = this.grantOf(user);
    return this.forAssistant(await this.edits.getForGrant(user, grant.id, dto.batchId));
  }

  /** The plan without the stored operation: the assistant sent it and does not need it back. */
  private forAssistant<T extends { operation?: unknown }>(view: T): Omit<T, 'operation'> & { next: string } {
    const { operation: _operation, ...rest } = view;
    void _operation;
    return {
      ...rest,
      next: 'Nothing has been changed. The person must open the portal and approve this plan before it is applied.',
    };
  }

  private grantOf(user: AuthUser): { id: string; client: string | null } {
    if (user.authKind !== 'mcp_call' || !user.mcpGrant) {
      throw new ForbiddenException('This route is for connected assistants only.');
    }
    return user.mcpGrant;
  }

  private async record(user: AuthUser, itemId: string, outcome: 'succeeded' | 'failed', detail: Record<string, string | number>) {
    await this.audit
      .record({ orgId: user.orgId, actorUserId: user.id, action: 'assistant.edit_plan', targetType: 'item', targetId: itemId, outcome, detail })
      .catch(() => undefined);
  }
}

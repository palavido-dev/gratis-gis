// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

import { AdminAuditService, type AuditAction } from '../admin/admin-audit.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AssistantEditService } from './assistant-edit.service.js';

class ApproveDto {
  /** The hash the plan returned: an approval is for exactly that operation. */
  @IsString() @MaxLength(100) planHash!: string;
  /** Ticked by the person when the plan replaces many values or removes data. */
  @IsOptional() @IsBoolean() confirmed?: boolean;
}

/**
 * The person's side of assistant edits: look at what an assistant planned,
 * approve it, stop it, undo it. Signed-in portal sessions only. Nothing here
 * carries an MCP decorator, so an assistant's own credential cannot reach it
 * and cannot approve its own plan. Every call is scoped to the caller's own
 * batches by the service.
 */
@ApiExcludeController()
@Controller('assistant-edit')
export class AssistantEditController {
  constructor(
    private readonly edits: AssistantEditService,
    private readonly audit: AdminAuditService,
  ) {}

  /** Who approved, stopped or undid which batch. Never the data. A failed audit write never fails the action. */
  private async record(user: AuthUser, action: AuditAction, batchId: string, outcome: 'succeeded' | 'failed') {
    await this.audit
      .record({ orgId: user.orgId, actorUserId: user.id, action, targetType: 'assistant_edit', targetId: batchId, outcome, detail: {} })
      .catch(() => undefined);
  }

  private async audited<T>(user: AuthUser, action: AuditAction, batchId: string, run: () => Promise<T>): Promise<T> {
    // Approving, stopping and undoing are a person's own acts: a portal
    // sign-in, not a personal API key or another script credential.
    if (user.authKind !== 'jwt' && user.authKind !== 'custom_session') {
      throw new ForbiddenException('Sign in to the portal to approve, stop or undo assistant edits.');
    }
    try {
      const out = await run();
      await this.record(user, action, batchId, 'succeeded');
      return out;
    } catch (err) {
      await this.record(user, action, batchId, 'failed');
      throw err;
    }
  }

  @Get('batches')
  list(@CurrentUser() user: AuthUser) {
    return this.edits.list(user);
  }

  @Get('batches/:id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.edits.get(user, id);
  }

  @Post('batches/:id/approve')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ApproveDto) {
    return this.audited(user, 'assistant.edit_approve', id, async () => {
      // A plan that replaces many values or removes data needs the person's tick, here and not only
      // in the page. The plan hash still binds the approval to exactly this plan.
      if (dto.confirmed !== true) {
        const plan = await this.edits.get(user, id);
        if ((plan.summary as { confirmRequired?: boolean } | null)?.confirmRequired === true) {
          throw new BadRequestException('This plan replaces many values or removes data. Confirm it first.');
        }
      }
      return this.edits.approve(user, id, dto.planHash);
    });
  }

  @Post('batches/:id/cancel')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.audited(user, 'assistant.edit_cancel', id, () => this.edits.cancel(user, id));
  }

  @Post('batches/:id/undo')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  undo(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.audited(user, 'assistant.edit_undo', id, () => this.edits.undo(user, id));
  }
}

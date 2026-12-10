// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AssistantEditService } from './assistant-edit.service.js';

class ApproveDto {
  /** The hash the plan returned: an approval is for exactly that operation. */
  @IsString() @MaxLength(100) planHash!: string;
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
  constructor(private readonly edits: AssistantEditService) {}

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
    return this.edits.approve(user, id, dto.planHash);
  }

  @Post('batches/:id/cancel')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.edits.cancel(user, id);
  }

  @Post('batches/:id/undo')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  undo(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.edits.undo(user, id);
  }
}

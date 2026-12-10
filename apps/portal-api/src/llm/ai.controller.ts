// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Type } from 'class-transformer';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { currentHost, forwardedHost } from '../common/tenant-host.js';
import { AiAskService } from './ai-ask.service.js';
import { AiBuildService } from './ai-build.service.js';
import { AiDraftService } from './ai-draft.service.js';
import { AiFeaturesService } from './ai-features.service.js';
import { AiReviseService } from './ai-revise.service.js';

class BuildAiDto {
  @IsString() @MinLength(1) @MaxLength(4000) instruction!: string;
}

class AnswerDto {
  @IsString() @MinLength(1) @MaxLength(200) question!: string;
  @IsString() @MinLength(1) @MaxLength(300) answer!: string;
}

class PreviewBuildDto extends BuildAiDto {
  /** Answers to the questions a first preview asked. At most three. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => AnswerDto)
  answers?: AnswerDto[];
}

class ReviseDto {
  @IsUUID('loose') itemId!: string;
  @IsString() @MinLength(1) @MaxLength(2000) instruction!: string;
}

class ApproveReviseDto {
  @IsUUID('loose') itemId!: string;
  /** The change from a revise preview, as the person left it. */
  @IsObject() revision!: Record<string, unknown>;
  /** The map's updatedAt from the preview. A newer save makes the approval a 409. Required. */
  @IsString() @MaxLength(64) baseUpdatedAt!: string;
}

class UndoReviseDto {
  @IsUUID('loose') itemId!: string;
  @IsUUID('loose') snapshotId!: string;
  /** The updatedAt the change returned. A later save makes undo a 409. */
  @IsString() @MaxLength(64) baseUpdatedAt!: string;
}

class ApproveBuildDto {
  /** The plan from a preview, as the person edited it. Read like model text. */
  @IsObject() plan!: Record<string, unknown>;
}

class DraftAiDto {
  @IsUUID('loose') itemId!: string;
  @IsString() @MinLength(1) @MaxLength(2000) instruction!: string;
}

class AskFeaturesDto {
  @IsUUID('loose') itemId!: string;
  @IsString() @MinLength(1) @MaxLength(500) question!: string;
  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
  layerId?: string;
}

class AskToolsDto extends AskFeaturesDto {}

class ChatMessageDto {
  @IsIn(['user', 'assistant']) role!: 'user' | 'assistant';
  @IsString() @MinLength(1) @MaxLength(4000) text!: string;
}

class ChatContextDto {
  @IsOptional() @IsUUID('loose') itemId?: string;
  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
  layerKey?: string;
}

class ChatDto {
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ChatMessageDto)
  messages!: ChatMessageDto[];
  @IsOptional() @ValidateNested() @Type(() => ChatContextDto)
  context?: ChatContextDto;
}

/**
 * Signed-in draft assist. Sharing is enforced inside the service
 * via ItemsService.get, which 404s when the caller cannot read
 * the item. Nothing here writes an item.
 */
@ApiTags('ai')
@ApiBearerAuth()
@Controller('ai')
export class AiController {
  constructor(
    private readonly drafts: AiDraftService,
    private readonly builds: AiBuildService,
    private readonly features: AiFeaturesService,
    private readonly revisions: AiReviseService,
    private readonly asker: AiAskService,
  ) {}

  @Get('status')
  async status(@CurrentUser() user: AuthUser) {
    const [base, chat] = await Promise.all([this.drafts.status(user), this.asker.chatState(user)]);
    return { ...base, chat };
  }

  /**
   * Ask a question about one layer. The model reads the layer through
   * the same tools the assistant connector serves, as the caller, so
   * answers are computed over the rows they can see, not a sample.
   * Creates nothing. Off until an org admin turns the assistant on.
   */
  @Post('ask')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  ask(@CurrentUser() user: AuthUser, @Body() dto: AskToolsDto, @Req() req: Request) {
    const proto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'].split(',')[0]!.trim() : req.protocol;
    return this.asker.ask(
      user,
      {
        host: currentHost()?.host ?? forwardedHost(req),
        clientIp: typeof req.ip === 'string' ? req.ip : '',
        proto: proto || 'https',
      },
      { itemId: dto.itemId, layerKey: dto.layerId, question: dto.question },
    );
  }

  /**
   * One turn of the chat drawer. The browser sends the conversation so
   * far; nothing is stored here. Same limits, quota and tool route as
   * ask, with a wider set of read tools. Creates nothing.
   */
  @Post('chat')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  chat(@CurrentUser() user: AuthUser, @Body() dto: ChatDto, @Req() req: Request) {
    const proto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'].split(',')[0]!.trim() : req.protocol;
    return this.asker.chat(
      user,
      {
        host: currentHost()?.host ?? forwardedHost(req),
        clientIp: typeof req.ip === 'string' ? req.ip : '',
        proto: proto || 'https',
      },
      { messages: dto.messages, context: dto.context },
    );
  }

  @Post('draft')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  draft(@CurrentUser() user: AuthUser, @Body() dto: DraftAiDto) {
    return this.drafts.draft(user, dto.itemId, dto.instruction);
  }

  /**
   * Turn a description into layers, a styled map, a form, and a
   * viewer app. Creates real items. The caller must be allowed
   * to publish, and the model may only reuse layers the caller
   * can already read.
   */
  @Post('build')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 8 } })
  build(@CurrentUser() user: AuthUser, @Body() dto: BuildAiDto) {
    return this.builds.build(user, dto.instruction);
  }

  /**
   * Ask the model for a plan and hand it back to look at and edit.
   * Creates nothing. Spends one use of the AI allowance.
   */
  @Post('build/preview')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 8 } })
  buildPreview(@CurrentUser() user: AuthUser, @Body() dto: PreviewBuildDto) {
    return this.builds.preview(user, dto.instruction, dto.answers ?? []);
  }

  /**
   * Create what an approved plan describes. The plan is parsed again
   * with every check, as the caller, so editing it cannot reach more
   * than the model could. Makes no model call.
   */
  @Post('build/approve')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  buildApprove(@CurrentUser() user: AuthUser, @Body() dto: ApproveBuildDto) {
    return this.builds.approve(user, dto.plan);
  }

  /**
   * Ask the model for a change to a map that already exists. Creates
   * and changes nothing. Spends one use of the AI allowance.
   */
  @Post('revise/preview')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 8 } })
  revisePreview(@CurrentUser() user: AuthUser, @Body() dto: ReviseDto) {
    return this.revisions.preview(user, dto.itemId, dto.instruction);
  }

  /**
   * Write an approved change to the map, in place. Read again with
   * every check as the caller. Makes no model call.
   */
  @Post('revise/approve')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  reviseApprove(@CurrentUser() user: AuthUser, @Body() dto: ApproveReviseDto) {
    return this.revisions.approve(user, dto.itemId, dto.revision, dto.baseUpdatedAt);
  }

  /**
   * Put an item back as it was before one AI change. Only while
   * nothing has saved it since. Makes no model call.
   */
  @Post('revise/undo')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  reviseUndo(@CurrentUser() user: AuthUser, @Body() dto: UndoReviseDto) {
    return this.revisions.undo(user, dto.itemId, dto.snapshotId, dto.baseUpdatedAt);
  }

  /**
   * Answer a question from attribute text the caller can already
   * read. Geometries stay on the server. Returned ids are a
   * subset of the sample that was sent.
   */
  @Post('features')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  featuresAsk(@CurrentUser() user: AuthUser, @Body() dto: AskFeaturesDto) {
    return this.features.ask(user, dto.itemId, dto.question, dto.layerId);
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  ArrayMaxSize,
  IsArray,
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
import { AiBuildService } from './ai-build.service.js';
import { AiDraftService } from './ai-draft.service.js';
import { AiFeaturesService } from './ai-features.service.js';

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
  ) {}

  @Get('status')
  status(@CurrentUser() user: AuthUser) {
    return this.drafts.status(user);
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

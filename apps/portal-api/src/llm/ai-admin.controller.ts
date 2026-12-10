// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';

import { AdminGuard } from '../admin/admin.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { AiConfigService, type SaveAiConfigInput } from './ai-config.service.js';
import { Optional } from '@nestjs/common';
import { AdminAuditService } from '../admin/admin-audit.service.js';
import { AiQuotaService } from './ai-quota.service.js';
import { AiSettingsService } from './ai-settings.service.js';
import { isAiChatDisabledByEnv, isAiConfigLocked, orgDailyCallLimit, userDailyCallLimit } from './ai-env.js';
import { AI_PROVIDER_IDS, type AiProviderId } from './providers.js';

class SaveAiProviderDto {
  @IsIn(AI_PROVIDER_IDS) provider!: AiProviderId;
  @IsString() @MinLength(1) @MaxLength(200) model!: string;
  /** Required for openai-compatible. Rejected for the others. */
  @IsOptional() @IsString() @MaxLength(2048) baseUrl?: string;
  /**
   * Omit, or send empty, to keep the stored key. Required the
   * first time a provider is saved. Never echoed back.
   */
  @IsOptional() @IsString() @MaxLength(4096) apiKey?: string;
}

class SaveAssistantDto {
  @IsOptional() @IsBoolean() chatEnabled?: boolean;
  /** True or false once the admin has said; null puts back the default for the provider. */
  @IsOptional() @ValidateIf((_o, v) => v !== null) @IsBoolean() toolsSupported?: boolean | null;
  @IsOptional() @ValidateIf((_o, v) => v !== null) @IsInt() @Min(2048) @Max(2_000_000) contextTokens?: number | null;
  @IsOptional() @ValidateIf((_o, v) => v !== null) @IsInt() @Min(1) @Max(1_000_000) orgDailyCalls?: number | null;
  @IsOptional() @ValidateIf((_o, v) => v !== null) @IsInt() @Min(1) @Max(1_000_000) userDailyCalls?: number | null;
}

/**
 * Org-admin provider settings. AdminGuard also refuses API keys,
 * same as the rest of /admin/*. The response never includes the
 * raw key.
 */
@ApiTags('admin', 'ai')
@ApiBearerAuth()
@UseGuards(AdminGuard)
@Controller('admin/ai')
export class AiAdminController {
  constructor(
    private readonly config: AiConfigService,
    private readonly quota: AiQuotaService,
    private readonly settings: AiSettingsService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  @Get()
  async get(@CurrentUser() user: AuthUser) {
    const q = await this.quota.snapshot(user);
    return this.config.getPublic(user.orgId, {
      dailyCapReached: q.orgDailyLimit > 0 && q.orgDailyUsed >= q.orgDailyLimit,
    });
  }

  @Put()
  save(@CurrentUser() user: AuthUser, @Body() dto: SaveAiProviderDto) {
    assertAiConfigWritable();
    const input: SaveAiConfigInput = {
      provider: dto.provider,
      model: dto.model,
    };
    if (dto.baseUrl !== undefined) input.baseUrl = dto.baseUrl;
    if (dto.apiKey !== undefined) input.apiKey = dto.apiKey;
    return this.config.save(user.orgId, user.id, input);
  }

  /** The tool-backed assistant's own switches. Per org, off by default. */
  @Get('assistant')
  async getAssistant(@CurrentUser() user: AuthUser) {
    return this.assistantView(user.orgId, await this.settings.get(user.orgId));
  }

  @Put('assistant')
  async saveAssistant(@CurrentUser() user: AuthUser, @Body() dto: SaveAssistantDto) {
    assertAiConfigWritable();
    const patch: Parameters<AiSettingsService['save']>[2] = {};
    if (dto.chatEnabled !== undefined) patch.chatEnabled = dto.chatEnabled;
    if (dto.toolsSupported !== undefined) patch.toolsSupported = dto.toolsSupported;
    if (dto.contextTokens !== undefined) patch.contextTokens = dto.contextTokens;
    if (dto.orgDailyCalls !== undefined) patch.orgDailyCalls = dto.orgDailyCalls;
    if (dto.userDailyCalls !== undefined) patch.userDailyCalls = dto.userDailyCalls;
    const saved = await this.settings.save(user.orgId, user.id, patch);
    await this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.ai_settings',
      targetType: 'ai',
      targetId: 'assistant',
      outcome: 'succeeded',
      detail: {
        chatEnabled: saved.chatEnabled,
        toolsSupported: saved.toolsSupported === null ? 'default' : saved.toolsSupported,
        ...(saved.orgDailyCalls !== null ? { orgDailyCalls: saved.orgDailyCalls } : {}),
        ...(saved.userDailyCalls !== null ? { userDailyCalls: saved.userDailyCalls } : {}),
      },
    });
    return this.assistantView(user.orgId, saved);
  }

  /** Settings plus what an admin needs to read them: use, caps in force, and any server ceiling. */
  private async assistantView(orgId: string, s: Awaited<ReturnType<AiSettingsService['get']>>) {
    const [usage, limits] = await Promise.all([this.quota.usage(orgId), this.quota.limitsFor(orgId)]);
    return {
      ...s,
      lockedByOperator: isAiChatDisabledByEnv(),
      usage,
      limits: { org: limits.org, user: limits.user, serverOrg: orgDailyCallLimit(), serverUser: userDailyCallLimit() },
    };
  }

  @Delete()
  clear(@CurrentUser() user: AuthUser) {
    assertAiConfigWritable();
    return this.config.clear(user.orgId);
  }
}

function assertAiConfigWritable(): void {
  if (!isAiConfigLocked()) return;
  throw new ForbiddenException({
    statusCode: 403,
    code: 'ai_config_locked',
    error: 'Forbidden',
    message:
      'AI provider settings are locked on this public-testing portal. Change PORTAL_AI_BOOTSTRAP_* in the host env instead.',
  });
}

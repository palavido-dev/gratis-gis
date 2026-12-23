// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ProviderOnlyService } from '../auth/provider-only.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SCOPE_CREATE, SCOPE_EDIT } from './oauth-core.js';
import { OauthPageError, OauthService, type OauthCtx } from './oauth.service.js';

class ConsentDto {
  @IsString() @MaxLength(100) request!: string;
  @IsIn(['approve', 'deny']) decision!: 'approve' | 'deny';
  /** The person ticked "create new content". Unticked unless they say so. */
  @IsOptional() @IsBoolean() allowCreate?: boolean;
  @IsOptional() @IsBoolean() allowEdit?: boolean;
}
class SettingDto {
  @IsBoolean() enabled!: boolean;
}
class CreateSettingDto {
  @IsBoolean() enabled!: boolean;
}
class EditSettingDto {
  @IsBoolean() enabled!: boolean;
}

/**
 * What a signed-in person sees and does about assistant connections:
 * the consent page, their own connected apps, and the admin switch and
 * list. Every answer is for the org and address the request was sent to.
 *
 * Only a person signed in the usual way may connect an assistant: an
 * API key, a print credential or an assistant's own token never mints
 * another connection. The web tier refuses cross-origin writes before
 * they get here, and an org's own domain checks the page origin in the
 * request guard.
 */
@ApiExcludeController()
@Controller('oauth')
export class OauthConsentController {
  constructor(
    private readonly oauth: OauthService,
    @Optional() private readonly audit?: AdminAuditService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly providerOnly?: ProviderOnlyService,
  ) {}

  private async here(req: Request): Promise<OauthCtx> {
    const ctx = await this.oauth.ctxFor(req);
    if (ctx === null) throw new NotFoundException();
    return ctx;
  }

  private requirePerson(me: AuthUser, ctx: OauthCtx): void {
    if (me.orgId !== ctx.orgId) throw new ForbiddenException();
    if (me.authKind !== 'jwt' && me.authKind !== 'custom_session') {
      throw new ForbiddenException('Sign in to the portal to manage assistant connections.');
    }
    if (me.orgRole === 'guest') throw new ForbiddenException();
  }

  /** What the consent page shows for a parked request. */
  @Get('consent')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async consentInfo(@Req() req: Request, @CurrentUser() me: AuthUser, @Query('request') handle: string) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    if (!(await this.oauth.enabled(ctx))) throw new NotFoundException();
    const view = await this.oauth.consentView(ctx, handle);
    if (view === null) throw new NotFoundException();
    return { ...view, email: me.email };
  }

  @Post('consent')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async consent(@Req() req: Request, @CurrentUser() me: AuthUser, @Body() dto: ConsentDto) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    try {
      if (dto.decision === 'deny') return await this.oauth.deny(ctx, dto.request);
      // A connection renews itself for as long as it lives, so it may only
      // be approved by someone signed in through the required provider
      // (the same rule as API keys). Not for the emergency password account.
      const policy = await this.providerOnly?.policyFor(me.orgId);
      if (policy && me.signedInVia !== policy.alias) {
        throw new ForbiddenException(
          'This organization requires its identity provider. Sign in with it to connect an assistant.',
        );
      }
      const view = await this.oauth.consentView(ctx, dto.request);
      // Create is granted only when the client asked, the org allows it and
      // the person ticked it. Never from the page being approved alone.
      const wanted = (view?.scopes ?? ['mcp:read']).filter(
        (s) => (s !== SCOPE_CREATE || dto.allowCreate === true) && (s !== SCOPE_EDIT || dto.allowEdit === true),
      );
      const out = await this.oauth.approve(ctx, me, dto.request, wanted);
      await this.audit?.record({
        orgId: ctx.orgId,
        actorUserId: me.id,
        action: 'assistant.connect',
        targetType: 'assistant',
        targetId: ctx.hostname,
        outcome: 'succeeded',
        detail: { client: view?.clientName ?? 'unknown', verified: view?.verified === true },
      });
      void this.notifications
        ?.notify(me.id, 'assistant_connected', {
          clientName: view?.clientName ?? 'An AI assistant',
          connectedAt: new Date().toISOString(),
          scopes: ['read', ...(wanted.includes(SCOPE_CREATE) ? ['create'] : []), ...(wanted.includes(SCOPE_EDIT) ? ['plan edits'] : [])].join(', '),
          verified: view?.verified === true,
        })
        .catch(() => undefined);
      return out;
    } catch (err) {
      if (err instanceof OauthPageError) throw new NotFoundException();
      throw err;
    }
  }

  /** The address to paste into an assistant, and whether this org allows it. */
  @Get('connector')
  async connector(@Req() req: Request, @CurrentUser() me: AuthUser) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    const enabled = await this.oauth.enabled(ctx);
    return {
      enabled,
      url: enabled ? this.oauth.connectorUrl(ctx) : null,
      isAdmin: me.orgRole === 'admin',
      createEnabled: enabled && (await this.oauth.createEnabled(ctx)),
      editEnabled: enabled && (await this.oauth.editEnabled(ctx)),
    };
  }

  @Get('connections')
  async mine(@Req() req: Request, @CurrentUser() me: AuthUser) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    return await this.oauth.listConnections(ctx, { userId: me.id });
  }

  @Delete('connections/:id')
  @HttpCode(204)
  async disconnect(@Req() req: Request, @CurrentUser() me: AuthUser, @Param('id') id: string) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    const ended = await this.oauth.endConnection(ctx, id, { userId: me.id, anyone: false });
    if (!ended) throw new NotFoundException();
    void this.record(ctx, me, 'assistant.disconnect', id);
  }

  // --- Admin ----------------------------------------------------------------

  @UseGuards(AdminGuard)
  @Get('admin/connections')
  async all(@Req() req: Request, @CurrentUser() me: AuthUser) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    return await this.oauth.listConnections(ctx, {});
  }

  @UseGuards(AdminGuard)
  @Delete('admin/connections/:id')
  @HttpCode(204)
  async disconnectAny(@Req() req: Request, @CurrentUser() me: AuthUser, @Param('id') id: string) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    const ended = await this.oauth.endConnection(ctx, id, { userId: me.id, anyone: true });
    if (!ended) throw new NotFoundException();
    void this.record(ctx, me, 'assistant.disconnect', id);
  }

  @UseGuards(AdminGuard)
  @Put('admin/settings')
  async setting(@Req() req: Request, @CurrentUser() me: AuthUser, @Body() dto: SettingDto) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    await this.oauth.setEnabled(ctx, dto.enabled);
    void this.record(ctx, me, 'assistant.setting', ctx.hostname, { enabled: dto.enabled });
    return { enabled: dto.enabled, url: dto.enabled ? this.oauth.connectorUrl(ctx) : null };
  }

  /** Allow connected assistants to create new content in this org. */
  @UseGuards(AdminGuard)
  @Put('admin/create-setting')
  async createSetting(@Req() req: Request, @CurrentUser() me: AuthUser, @Body() dto: CreateSettingDto) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    // Creating builds on reading: it cannot be on while assistants are off.
    if (dto.enabled && !(await this.oauth.enabled(ctx))) {
      throw new ForbiddenException('Turn on assistant connections first.');
    }
    await this.oauth.setCreateEnabled(ctx, dto.enabled);
    void this.record(ctx, me, 'assistant.create_setting', ctx.hostname, { enabled: dto.enabled });
    return { createEnabled: dto.enabled };
  }

  /** Allow connected assistants to plan edits of existing data in this org. */
  @UseGuards(AdminGuard)
  @Put('admin/edit-setting')
  async editSetting(@Req() req: Request, @CurrentUser() me: AuthUser, @Body() dto: EditSettingDto) {
    const ctx = await this.here(req);
    this.requirePerson(me, ctx);
    if (dto.enabled && !(await this.oauth.enabled(ctx))) {
      throw new ForbiddenException('Turn on assistant connections first.');
    }
    await this.oauth.setEditEnabled(ctx, dto.enabled);
    void this.record(ctx, me, 'assistant.edit_setting', ctx.hostname, { enabled: dto.enabled });
    return { editEnabled: dto.enabled };
  }

  private async record(
    ctx: OauthCtx,
    me: AuthUser,
    action: 'assistant.disconnect' | 'assistant.setting' | 'assistant.create_setting' | 'assistant.edit_setting',
    targetId: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await this.audit?.record({
      orgId: ctx.orgId,
      actorUserId: me.id,
      action,
      targetType: 'assistant',
      targetId,
      outcome: 'succeeded',
      ...(detail ? { detail } : {}),
    });
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Post,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import type { Response } from 'express';

import { Throttle } from '@nestjs/throttler';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { Public } from '../auth/public.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { PrintRenderService } from './print-render.service.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';

class RenderDto {
  @IsUUID() templateId!: string;
  @IsUUID() mapId!: string;
  @IsOptional() @IsObject() parameterValues?: Record<string, string>;
  // The requester's IANA zone and locale, so dates on the sheet are
  // theirs rather than the server's UTC. portal-web checks both again
  // before using them; these bounds keep the preview URL small.
  @IsOptional() @IsString() @MaxLength(64) @Matches(/^[A-Za-z0-9_+/-]+$/)
  timeZone?: string;
  @IsOptional() @IsString() @MaxLength(16) @Matches(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/)
  locale?: string;
}

class ConsumeTokenDto {
  @IsString() @MaxLength(128) token!: string;
}

@ApiTags('print')
@ApiBearerAuth()
@Controller('print')
export class PrintRenderController {
  constructor(private readonly svc: PrintRenderService) {}

  /**
   * Trigger a server-side render. Returns the PDF bytes.
   * Permission-checked: the user must be able to read both the
   * print_template and the map item.
   */
  @Post('render')
  // Each render holds a Chromium session for up to 45 s.
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @AllowWhenReadOnly()
  async render(
    @CurrentUser() user: AuthUser,
    @Body() dto: RenderDto,
    @Res() res: Response,
  ): Promise<void> {
    const notes: { incompleteLayers?: string[] } = {};
    const pdf = await this.svc.render(user, {
      templateId: dto.templateId,
      mapId: dto.mapId,
      ...(dto.parameterValues ? { parameterValues: dto.parameterValues } : {}),
      ...(dto.timeZone ? { timeZone: dto.timeZone } : {}),
      ...(dto.locale ? { locale: dto.locale } : {}),
    }, notes);
    res.setHeader('content-type', 'application/pdf');
    if (notes.incompleteLayers && notes.incompleteLayers.length > 0) {
      res.setHeader(
        'x-print-incomplete-layers',
        encodeURIComponent(JSON.stringify(notes.incompleteLayers)).slice(0, 4000),
      );
    }
    res.setHeader('content-length', String(pdf.byteLength));
    res.setHeader(
      'content-disposition',
      `attachment; filename="map-print.pdf"`,
    );
    res.end(pdf);
  }

  /**
   * Token consumer used by the print-preview route to validate
   * that the calling chromium session is legitimately rendering
   * a job portal-api previously authorized. @Public() because
   * the chromium sidecar can't carry the user's Keycloak token;
   * authorization is via the single-use render token instead.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Post('consume-render-token')
  @AllowWhenReadOnly()
  async consume(@Body() dto: ConsumeTokenDto) {
    const claims = await this.svc.consumeToken(dto.token);
    if (!claims) {
      throw new BadRequestException('Render token is missing or expired');
    }
    return claims;
  }

  /**
   * #159 Phase 2.2 internal load endpoint. Validates the render
   * token AND resolves the template + map items with the user's
   * permissions, returning the full bundle the print-preview
   * route needs. Lets the preview render private maps (not just
   * publicly-shared ones) because portal-api does the permission
   * resolution server-side rather than relying on the chromium
   * sidecar to forward a Bearer token. @Public() because the
   * sidecar still can't carry a Bearer; authorization is via
   * the single-use token.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Post('internal/load-job')
  @AllowWhenReadOnly()
  async loadJob(@Body() dto: ConsumeTokenDto) {
    const bundle = await this.svc.loadJobByToken(dto.token);
    if (!bundle) {
      throw new BadRequestException('Render token is missing or expired');
    }
    return bundle;
  }
}

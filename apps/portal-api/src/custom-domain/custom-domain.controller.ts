// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';

import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { CustomDomainService } from './custom-domain.service.js';

class AddDomainDto {
  @IsString() @MaxLength(300) hostname!: string;
}

/** An org admin manages the org's own web addresses (answers only on a hosted install). */
@ApiTags('admin')
@Controller('admin/custom-domains')
@UseGuards(AdminGuard)
export class CustomDomainController {
  constructor(private readonly domains: CustomDomainService) {}

  @Get()
  list(@CurrentUser() me: AuthUser) {
    return this.domains.list(me).then((domains) => ({ domains }));
  }

  @Post()
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  add(@CurrentUser() me: AuthUser, @Body() dto: AddDomainDto) {
    return this.domains.add(me, dto.hostname);
  }

  @Post(':id/check')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  check(@CurrentUser() me: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.domains.check(me, id);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() me: AuthUser, @Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.domains.remove(me, id);
  }
}

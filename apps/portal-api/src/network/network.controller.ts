// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { NetworkService } from './network.service.js';

class PointDto {
  @IsNumber() @Min(-180) @Max(180) lon!: number;
  @IsNumber() @Min(-90) @Max(90) lat!: number;
}

class TraceAtDto {
  /** Either a pipe (with an optional place along it) or a spot on the map. */
  @IsOptional() @IsString() @MaxLength(200) pipeId?: string;
  @IsOptional() @IsNumber() @Min(0) position?: number;
  @IsOptional() @ValidateNested() @Type(() => PointDto) point?: PointDto;
}

class TraceDto {
  @IsIn(['isolate', 'connected', 'upstream', 'downstream']) kind!: 'isolate' | 'connected' | 'upstream' | 'downstream';
  @ValidateNested() @Type(() => TraceAtDto) at!: TraceAtDto;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) brokenValves?: string[];
  @IsOptional() @IsNumber() @Min(1) @Max(200) reach?: number;
  /** The customer list is 500 long unless a download asks for more (up to 50,000). */
  @IsOptional() @IsInt() @Min(1) @Max(50000) customerListCap?: number;
}

class LinkEndDto {
  @IsString() @MaxLength(200) pipeId!: string;
  @IsOptional() @IsInt() @IsIn([0, 1]) end?: 0 | 1;
  @IsOptional() @IsNumber() @Min(0) position?: number;
}

class LinkDto {
  @ValidateNested() @Type(() => LinkEndDto) from!: LinkEndDto;
  @ValidateNested() @Type(() => LinkEndDto) to!: LinkEndDto;
}

class DismissDto {
  @IsString() @MaxLength(300) key!: string;
  @IsBoolean() dismissed!: boolean;
}

/**
 * Utility network tracing. A Network item names the pipe, valve and structure layers; these routes
 * answer traces and the connectivity check from them. Authorization is the caller's access to the
 * network item and to its layers, exactly as for any read.
 */
@ApiTags('networks')
@ApiBearerAuth()
@Controller('networks')
export class NetworkController {
  constructor(private readonly networks: NetworkService) {}

  /** Shut off, connected, upstream or downstream from a pipe or a spot. Reads only. */
  @Post(':id/trace')
  @AllowWhenReadOnly()
  @HttpCode(200)
  async trace(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: TraceDto,
  ) {
    const at = body.at.point
      ? { point: body.at.point }
      : { pipeId: body.at.pipeId ?? '', ...(body.at.position !== undefined ? { position: body.at.position } : {}) };
    if (!body.at.point && !body.at.pipeId) {
      throw new BadRequestException('Say which pipe or spot to trace from.');
    }
    return this.networks.trace(user, id, {
      kind: body.kind,
      at,
      ...(body.brokenValves ? { brokenValves: body.brokenValves } : {}),
      ...(body.reach !== undefined ? { reach: body.reach } : {}),
      ...(body.customerListCap !== undefined ? { customerListCap: body.customerListCap } : {}),
    });
  }

  /** The connectivity checker: what is wrong or doubtful, worth fixing first at the top. */
  @Get(':id/check')
  async check(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.networks.check(user, id);
  }

  /**
   * The network's settings and features for the phone apps, as newline-delimited JSON streamed a page at a
   * time. `?max=` is the phone's own cap: a bigger network ends with a `tooLarge` line. ETag and 304.
   */
  @Get(':id/package')
  async phonePackage(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('max') maxParam: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const max = Math.min(Math.max(Number.parseInt(maxParam ?? '', 10) || 150_000, 1), 400_000);
    const out = await this.networks.phoneStream(user, id, max, ifNoneMatch);
    res.setHeader('ETag', out.etag);
    if (out.notModified) {
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-cache');
    let gone = false;
    res.on('close', () => {
      gone = true;
      out.release();
    });
    try {
      for await (const line of out.lines) {
        if (gone) break;
        if (!res.write(`${line}\n`)) {
          await new Promise<void>((resolve) => {
            res.once('drain', resolve);
            res.once('close', resolve);
          });
        }
      }
      res.end();
    } catch {
      // Headers are out already: end the stream without an end line, which the phone treats as incomplete.
      res.destroy();
    } finally {
      out.release();
    }
  }

  /** The network as an EPANET .inp file, to open in an engineer's own tools. */
  @Get(':id/export/epanet')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async epanet(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const out = await this.networks.exportEpanet(user, id);
    res.setHeader('Content-Disposition', `attachment; filename="network-${id.slice(0, 8)}.inp"`);
    res.setHeader('X-Export-Pipes', String(out.report.pipes));
    return out.inp;
  }

  /** "Connect them": a virtual join, flagged in the checker. The pipe layers are not edited. */
  @Post(':id/links')
  async addLink(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: LinkDto) {
    const end = (e: LinkEndDto): { pipeId: string; end: 0 | 1 } | { pipeId: string; position: number } => {
      if (e.end !== undefined) return { pipeId: e.pipeId, end: e.end };
      if (e.position !== undefined) return { pipeId: e.pipeId, position: e.position };
      throw new BadRequestException('Say which end, or what place along the pipe, to join to.');
    };
    if (body.from.end === undefined) {
      throw new BadRequestException('The first end of a join must be 0 or 1.');
    }
    if (body.to.end === undefined && body.to.position === undefined) {
      throw new BadRequestException('Say which end, or what place along the pipe, to join to.');
    }
    return this.networks.addLink(user, id, {
      from: { pipeId: body.from.pipeId, end: body.from.end },
      to: end(body.to),
    });
  }

  @Delete(':id/links/:linkId')
  @HttpCode(204)
  async removeLink(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('linkId', ParseUUIDPipe) linkId: string,
  ): Promise<void> {
    await this.networks.removeLink(user, id, linkId);
  }

  /** Dismiss a checker finding ("this dead end is real"), or bring it back. */
  @Post(':id/dismissals')
  @HttpCode(204)
  async dismiss(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DismissDto,
  ): Promise<void> {
    await this.networks.setDismissed(user, id, body.key, body.dismissed);
  }
}

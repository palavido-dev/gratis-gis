// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { MAX_TILE_SIGN_BATCH, TileUploadService } from './tile-upload.service.js';

/** Body of `POST /items/:itemId/tile-layer/upload/start`. */
export class StartTileUploadDto {
  @IsString() @MinLength(1) @MaxLength(255) fileName!: string;
  @IsInt() @Min(1) sizeBytes!: number;
}

/** Body of the calls that only name an upload. */
export class TileUploadHandleDto {
  @IsString() @MinLength(1) @MaxLength(4096) handle!: string;
}

/** Body of `POST /tile-layer/upload/sign`. */
export class SignTileUploadPartsDto {
  @IsString() @MinLength(1) @MaxLength(4096) handle!: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_TILE_SIGN_BATCH)
  @IsInt({ each: true })
  @Min(1, { each: true })
  partNumbers!: number[];
}

/**
 * Resumable browser upload of a tile layer file (#1373). The browser
 * starts an upload for an item, sends the parts straight to storage,
 * then calls `complete` and passes what it returns to
 * `POST /items/:itemId/tile-layer/finalize`.
 */
@ApiTags('tile-layer')
@ApiBearerAuth()
@Controller()
export class TileUploadController {
  constructor(private readonly uploads: TileUploadService) {}

  @Post('items/:itemId/tile-layer/upload/start')
  start(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Body() body: StartTileUploadDto,
  ) {
    return this.uploads.start(user, itemId, body.fileName, body.sizeBytes);
  }

  @Post('tile-layer/upload/sign')
  sign(@CurrentUser() user: AuthUser, @Body() body: SignTileUploadPartsDto) {
    return this.uploads.signParts(user, body.handle, body.partNumbers);
  }

  @Post('tile-layer/upload/status')
  status(@CurrentUser() user: AuthUser, @Body() body: TileUploadHandleDto) {
    return this.uploads.status(user, body.handle);
  }

  @Post('tile-layer/upload/complete')
  complete(@CurrentUser() user: AuthUser, @Body() body: TileUploadHandleDto) {
    return this.uploads.complete(user, body.handle);
  }

  @Post('tile-layer/upload/abort')
  abort(@CurrentUser() user: AuthUser, @Body() body: TileUploadHandleDto) {
    return this.uploads.abort(user, body.handle);
  }
}

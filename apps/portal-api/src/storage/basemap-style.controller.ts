// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { absolutizeStyle, itemFileKeyFromAddress } from './basemap-native-style.js';
import { findItemIdOwningKey } from './storage.controller.js';
import { orgOwner, parseKeyOfKind } from './object-keys.js';
import { StorageService } from './storage.service.js';

/** A style is a few kilobytes; this stops a mistaken huge file being read into memory. */
const MAX_STYLE_BYTES = 2 * 1024 * 1024;

/**
 * The address this request arrived on (scheme, host, port), as the proxy
 * in front passed it on. The addresses written into the style must be
 * the ones the caller already reaches the portal by, because the apps
 * send their sign-in only to their own API address. Trusting the forwarded
 * headers is acceptable here, unlike in the OGC links (see absoluteBase):
 * the route needs a sign-in, answers `private`, and the reply goes only
 * back to the caller, so a forged header can only change the forger's own
 * copy and poisons no shared cache.
 */
export function requestOrigin(req: Request): string {
  const first = (v: string | string[] | undefined): string | undefined =>
    (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim() || undefined;
  const proto = first(req.headers['x-forwarded-proto']) ?? req.protocol ?? 'http';
  const host = first(req.headers['x-forwarded-host']) ?? first(req.headers.host) ?? 'localhost';
  const safeProto = proto === 'http' || proto === 'https' ? proto : 'https';
  // A host name or address with an optional port: nothing that could add a path or credentials.
  const safeHost = /^[A-Za-z0-9.[\]:-]{1,255}$/.test(host) ? host : 'localhost';
  return `${safeProto}://${safeHost}`;
}

/**
 * A hosted basemap's style for the field apps. The stored style has
 * relative addresses (fine in a browser); this returns the same style
 * with every address absolute, which is what the apps' map library
 * needs. See basemap-native-style.ts. Reads follow the same sharing
 * rules as the style file and the basemap item themselves.
 */
@ApiTags('basemaps')
@ApiBearerAuth()
@Controller('basemaps')
export class BasemapStyleController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  @Get(':id/native-style')
  async nativeStyle(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const basemap = await this.items.get(user, id);
    const data = (basemap.data ?? {}) as { kind?: unknown; styleUrl?: unknown };
    if (basemap.type !== 'basemap' || data.kind !== 'style-url' || typeof data.styleUrl !== 'string') {
      throw new NotFoundException('That basemap has no style address.');
    }
    const storageKey = itemFileKeyFromAddress(data.styleUrl);
    if (!storageKey || !parseKeyOfKind(storageKey, 'item-file')) {
      throw new BadRequestException('This basemap does not keep its style on this portal.');
    }
    // The style file is an item of its own, read under its own sharing.
    const fileItemId = await findItemIdOwningKey(this.prisma, storageKey);
    if (!fileItemId) throw new NotFoundException('The style file was not found.');
    const fileItem = await this.items.get(user, fileItemId);
    const shares = await this.prisma.itemShare.findMany({ where: { itemId: fileItemId } });
    if (!this.sharing.canRead(user, fileItem, shares)) throw new NotFoundException('The style file was not found.');

    const upstream = await this.storage.streamObject(storageKey, orgOwner(fileItem.orgId));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of upstream.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.length;
      if (size > MAX_STYLE_BYTES) {
        upstream.body.destroy();
        throw new BadRequestException('The style file is too large.');
      }
      chunks.push(buf);
    }
    let style: unknown;
    try {
      style = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new BadRequestException('The style file is not valid JSON.');
    }
    let out;
    try {
      out = absolutizeStyle(style, requestOrigin(req));
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'The style file is not a style.');
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.send(JSON.stringify(out));
  }
}

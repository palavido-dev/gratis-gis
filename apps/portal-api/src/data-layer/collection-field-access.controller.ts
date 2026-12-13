// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { UuidPathPipe } from '../common/uuid-shape.js';
import { collectionFieldAccess } from './collection-field-access.js';

const ITEM_ID = new UuidPathPipe('Item not found');

@ApiTags('data-collections')
@ApiBearerAuth()
@Controller('items/:id/field-access')
export class CollectionFieldAccessController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly prisma: PrismaService,
    private readonly authSync: AuthSyncService,
  ) {}

  /** What the caller may do on each layer of a data collection (add, edit, delete, and on whose records). */
  @Get()
  get(@CurrentUser() user: AuthUser, @Param('id', ITEM_ID) id: string) {
    return collectionFieldAccess(
      {
        prisma: this.prisma,
        items: this.items,
        sharing: this.sharing,
        principalFor: (uid) => this.authSync.principalForUserId(uid),
      },
      user,
      id,
    );
  }
}

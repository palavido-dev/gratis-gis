// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { DataLayerFeaturesService } from './features.service.js';

/**
 * For each layer of an item, the pick list each rule source name resolves to
 * on the server (as the layer's owner). Field apps fetch the lists by these
 * ids, so a rule fills the same value on the device and at sync. `timeZone` is
 * the org's zone, which devices pass to the rules so today() agrees with the server. A name that
 * is not a pick list the server found is null: the device leaves that rule to
 * the server. Ids only; reading the list still needs access to it.
 */
@ApiTags('features', 'v3')
@ApiBearerAuth()
@Controller('items/:id/rule-lists')
export class DataLayerRuleListsController {
  constructor(
    private readonly items: ItemsService,
    private readonly features: DataLayerFeaturesService,
  ) {}

  @Get()
  async lists(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Query('layer') onlyLayer?: string,
  ): Promise<{ lists: Record<string, Record<string, string | null>>; timeZone: string }> {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') throw new NotFoundException('Not a data_layer item');
    const data = item.data as { version?: number; layers?: Array<{ id: string; rules?: unknown[] }> } | null;
    const lists: Record<string, Record<string, string | null>> = {};
    for (const l of data?.version === 3 ? (data.layers ?? []) : []) {
      if (onlyLayer && l.id !== onlyLayer) continue;
      if (!Array.isArray(l.rules) || l.rules.length === 0) continue;
      lists[l.id] = await this.features.ruleListIds(itemId, l.id);
    }
    return { lists, timeZone: await this.features.orgTimeZone(item.orgId ?? null) };
  }
}

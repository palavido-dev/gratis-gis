// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { dataLayerScope } from '../../engine/data-layer.js';
import type { ItemsService } from '../../items/items.service.js';
import type { SharingService } from '../../items/sharing.service.js';
import { readV3Layers } from '../read-v3-layers.js';

/**
 * Who may use restore to a time on a layer: the layer's owner and an admin
 * of the same organization (v1). Returns the layer's scope. Every restore
 * route calls this first, on every request, including the tile route.
 *
 * `items.get` also returns a public item of another organization, so the
 * organization is checked here as well as in the owner-or-admin policy.
 */
export async function authorizeRestore(
  items: ItemsService,
  sharing: SharingService,
  user: AuthUser,
  itemId: string,
  layerId: string,
): Promise<string> {
  const item = await items.get(user, itemId);
  if (item.type !== 'data_layer') throw new NotFoundException('Layer not found');
  const layers = readV3Layers(item.data);
  if (!layers || !layers.some((l) => l.id === layerId)) throw new NotFoundException('Layer not found');
  if (item.orgId !== user.orgId) throw new NotFoundException('Layer not found');
  if (!sharing.canAdmin(user, item)) {
    throw new ForbiddenException('Only the layer owner or an admin can restore a layer to an earlier time.');
  }
  return dataLayerScope(itemId, layerId);
}

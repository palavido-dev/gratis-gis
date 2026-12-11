// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  CanActivate,
  ForbiddenException,
  Injectable,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { isMultiTenant } from '../common/tenancy.js';
import { isReadOnlySafeMethod } from '../auth/api-key-token.js';
import { ALLOW_WHEN_READ_ONLY_KEY, ALLOW_WHEN_SUSPENDED_KEY } from './allow-when.decorator.js';
import { OrgStateService } from './org-state.service.js';
import { ORG_SUSPENDED_CODE } from './org-state.js';
import { itemIdFromServiceName } from '../featureserver/featureserver-access.service.js';

const UUID_PREFIX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})__/i;

/**
 * The item id a route param names, or null. Three shapes name an item:
 * a bare UUID, `<Title_slug>_<uuid>` (a FeatureServer service name) and
 * `<uuid>__<layerKey>` (an OGC collection id). A param that matches none
 * of them names no item here.
 */
export function itemIdInParam(value: string): string | null {
  const tail = itemIdFromServiceName(value);
  if (tail !== null) return tail;
  const head = UUID_PREFIX.exec(value);
  return head ? head[1]!.toLowerCase() : null;
}

/**
 * Route params that can name an item. A value that is a UUID is looked
 * up once (cached 30 seconds) to find the org that owns it. A param
 * that names something else simply finds no item.
 */
const ITEM_PARAMS = [
  'id',
  'itemId',
  'mapId',
  'layerId',
  'layer',
  'collectionId',
  'recordId',
  'service',
  'styleId',
  'tmsId',
] as const;

type Req = {
  method?: string;
  user?: { orgId?: string; orgRole?: string } | null;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
};

/**
 * Enforces the org lifecycle state on every HTTP request (RB-12).
 * Registered once as a global guard after sign-in. Does nothing unless
 * the install serves many organizations.
 *
 * 1. The caller's own org. Reads need `read`; everything else needs
 *    `write` unless the route is marked `@AllowWhenReadOnly()`. A
 *    suspended org lets an admin use only `@AllowWhenSuspended()`
 *    routes.
 * 2. Another org's public items. When the route names an item (or an
 *    org by `?org=`) of an org other than the caller's, that org must
 *    allow `public`, or the answer is 404. This covers anonymous
 *    callers, and a signed-in user of org B reading org A's public
 *    layer. A write by such a caller also needs `write`, so a
 *    read-only org takes no public submissions.
 */
@Injectable()
export class OrgStateGuard implements CanActivate {
  constructor(
    private readonly states: OrgStateService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (!isMultiTenant() || ctx.getType() !== 'http') return true;
    const req = ctx.switchToHttp().getRequest<Req>();
    const targets = [ctx.getHandler(), ctx.getClass()];
    const readOnlyOk =
      this.reflector.getAllAndOverride<boolean>(ALLOW_WHEN_READ_ONLY_KEY, targets) === true;
    const suspendedOk =
      this.reflector.getAllAndOverride<boolean>(ALLOW_WHEN_SUSPENDED_KEY, targets) === true;
    const isRead = isReadOnlySafeMethod(req.method ?? 'GET');
    const need = isRead || readOnlyOk ? 'read' : 'write';

    const own = req.user?.orgId;
    if (typeof own === 'string' && own.length > 0) {
      const isAdmin = req.user?.orgRole === 'admin';
      if ((await this.states.stateOf(own)) === 'suspended') {
        if (!(suspendedOk && isAdmin)) {
          throw new ForbiddenException({
            statusCode: 403,
            code: ORG_SUSPENDED_CODE,
            message: 'This organization is suspended. An administrator can still export its data.',
          });
        }
      } else {
        await this.states.assert(own, need, { isAdmin });
      }
    }

    for (const other of await this.otherOrgs(req)) {
      if (other === own) continue;
      await this.states.assert(other, 'public');
      if (need === 'write') await this.states.assert(other, 'write');
    }
    return true;
  }

  /**
   * Every org a request names that is not simply the caller's own: the
   * org of `?org=<slug>` and the org of each item the route params name.
   * All of them must pass the state check, so naming a healthy org in
   * the query cannot hide the org that owns the item.
   */
  private async otherOrgs(req: Req): Promise<string[]> {
    const found = new Set<string>();
    const slug = req.query?.org;
    if (typeof slug === 'string' && slug.length > 0) {
      const id = await this.states.orgOfSlug(slug);
      if (id !== null) found.add(id);
    }
    const params = req.params ?? {};
    for (const name of ITEM_PARAMS) {
      const v = params[name];
      if (typeof v === 'string') {
        const itemId = itemIdInParam(v);
        if (itemId === null) continue;
        const id = await this.states.orgOfItem(itemId);
        if (id !== null) found.add(id);
      }
    }
    return [...found];
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import { runAsSystem } from '../common/tenant-context.js';
import { isMultiTenant } from '../common/tenancy.js';
import {
  ORG_READ_ONLY_CODE,
  ORG_SUSPENDED_CODE,
  ORG_UNAVAILABLE_CODE,
  canMoveOrgState,
  normalizeOrgState,
  orgStateAllows,
  type OrgNeed,
  type OrgStateName,
} from './org-state.js';

/** How long a state, or an item's org, is remembered. A suspension
 *  reaches every replica within this time (RB-12 design 4). */
export const ORG_STATE_CACHE_MS = 30_000;
const CACHE_MAX = 5_000;

type Entry<T> = { value: T; at: number };

/**
 * The one place that answers "may this org do this now".
 *
 * The state is read from the database at most once per org per 30
 * seconds per process. `transition` clears the entry on the replica
 * that made the change; the other replicas catch up when their entry
 * expires.
 *
 * In `single` mode every method answers "allowed" with no query.
 */
@Injectable()
export class OrgStateService {
  constructor(private readonly prisma: PrismaService) {}

  private readonly states = new Map<string, Entry<OrgStateName>>();
  private readonly itemOrgs = new Map<string, Entry<string | null>>();
  private readonly slugOrgs = new Map<string, Entry<string | null>>();
  /** Tests set this to control the clock. */
  now: () => number = () => Date.now();

  /** The org's state. `active` when the org is unknown or in single mode. */
  async stateOf(orgId: string): Promise<OrgStateName> {
    if (!isMultiTenant()) return 'active';
    const hit = this.states.get(orgId);
    if (hit && this.now() - hit.at < ORG_STATE_CACHE_MS) return hit.value;
    const row = await runAsSystem('org-state', () =>
      this.prisma.organization.findFirst({ where: { id: orgId }, select: { state: true } }),
    );
    // An org that is not there answers like any other lookup of it.
    const value = row ? normalizeOrgState(row.state) : 'active';
    this.remember(this.states, orgId, value);
    return value;
  }

  /** The org that owns an item, or null. Cached like a state. */
  async orgOfItem(itemId: string): Promise<string | null> {
    const hit = this.itemOrgs.get(itemId);
    if (hit && this.now() - hit.at < ORG_STATE_CACHE_MS) return hit.value;
    const row = await runAsSystem('org-state', () =>
      this.prisma.item.findFirst({ where: { id: itemId }, select: { orgId: true } }),
    );
    const value = row?.orgId ?? null;
    this.remember(this.itemOrgs, itemId, value);
    return value;
  }

  /** The id of the org with this slug, or null. Cached like a state. */
  async orgOfSlug(slug: string): Promise<string | null> {
    const hit = this.slugOrgs.get(slug);
    if (hit && this.now() - hit.at < ORG_STATE_CACHE_MS) return hit.value;
    const row = await runAsSystem('org-state', () =>
      this.prisma.organization.findFirst({ where: { slug }, select: { id: true } }),
    );
    const value = row?.id ?? null;
    this.remember(this.slugOrgs, slug, value);
    return value;
  }

  /** Whether the org may do `need` now. */
  async allows(
    orgId: string,
    need: OrgNeed,
    options: { isAdmin?: boolean } = {},
  ): Promise<boolean> {
    if (!isMultiTenant()) return true;
    return orgStateAllows(await this.stateOf(orgId), need, options);
  }

  /**
   * Throw the right error when the org may not do `need`:
   * - `write` in `read_only`: 403 `org_read_only`.
   * - `public`: 404, as if the page were not there.
   * - suspended: 403 `org_suspended`.
   * - provisioning, deleting: 403 `org_unavailable`.
   */
  async assert(
    orgId: string,
    need: OrgNeed,
    options: { isAdmin?: boolean } = {},
  ): Promise<void> {
    if (!isMultiTenant()) return;
    const state = await this.stateOf(orgId);
    if (orgStateAllows(state, need, options)) return;
    throw refusal(state, need);
  }

  /** Drop what is remembered about an org (after a change here). */
  invalidate(orgId: string): void {
    this.states.delete(orgId);
  }

  /**
   * Move an org to a new state. The only way code changes a state.
   * Refuses a move the lifecycle does not allow. The operator API
   * (RB-10) calls this and adds no rules of its own.
   */
  async transition(
    orgId: string,
    to: OrgStateName,
    reason?: string,
  ): Promise<{ from: OrgStateName; to: OrgStateName }> {
    return runAsSystem('org-state', async () => {
      const row = await this.prisma.organization.findFirst({
        where: { id: orgId },
        select: { state: true },
      });
      if (!row) throw new NotFoundException('Organization not found');
      const from = normalizeOrgState(row.state);
      if (from === to) {
        throw new ConflictException({
          statusCode: 409,
          code: 'org_state_unchanged',
          message: `The organization is already ${to}.`,
        });
      }
      if (!canMoveOrgState(from, to)) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'org_state_move_refused',
          message: `An organization cannot move from ${from} to ${to}.`,
        });
      }
      // Guard on the state we read, so two operators racing cannot
      // both apply a move that was only valid from the old state.
      const res = await this.prisma.organization.updateMany({
        where: { id: orgId, state: from },
        data: { state: to, stateChangedAt: new Date(), stateReason: reason ?? null },
      });
      if (res.count !== 1) {
        throw new ConflictException({
          statusCode: 409,
          code: 'org_state_changed',
          message: 'The organization changed state while this move was made. Try again.',
        });
      }
      this.invalidate(orgId);
      return { from, to };
    });
  }

  private remember<T>(map: Map<string, Entry<T>>, key: string, value: T): void {
    if (map.size >= CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, { value, at: this.now() });
  }
}

function refusal(state: OrgStateName, need: OrgNeed): Error {
  if (need === 'public') return new NotFoundException('Not found');
  if (state === 'read_only') {
    return new ForbiddenException({
      statusCode: 403,
      code: ORG_READ_ONLY_CODE,
      message:
        'This organization is read-only. You can view and export your data, but not change it.',
    });
  }
  if (state === 'suspended') {
    return new ForbiddenException({
      statusCode: 403,
      code: ORG_SUSPENDED_CODE,
      message: 'This organization is suspended. An administrator can still export its data.',
    });
  }
  return new ForbiddenException({
    statusCode: 403,
    code: ORG_UNAVAILABLE_CODE,
    message: 'This organization is not available right now.',
  });
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import type { Organization, Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { OperatorError } from './operator-error.js';
import type { UpdateOrgDto } from './operator.dto.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function orgSummary(o: Organization) {
  return {
    orgId: o.id,
    slug: o.slug,
    name: o.name,
    state: o.state,
    plan: o.plan,
    region: o.region,
    externalRef: o.externalRef,
    createdAt: o.createdAt.toISOString(),
  };
}

/** Reads and small changes to orgs. Provisioning lives in ProvisioningService. */
@Injectable()
export class OperatorOrgsService {
  constructor(private readonly prisma: PrismaService) {}

  /** An org by id. An id that is not a UUID is simply not found. */
  async find(id: string): Promise<Organization> {
    const org = UUID.test(id) ? await this.prisma.organization.findFirst({ where: { id } }) : null;
    if (!org) throw new OperatorError(404, 'org_not_found', 'No such organization.');
    return org;
  }

  async list(opts: { limit?: number; after?: string; state?: string; externalRef?: string }) {
    const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50)));
    const where: Prisma.OrganizationWhereInput = {
      ...(opts.state ? { state: opts.state } : {}),
      ...(opts.externalRef ? { externalRef: opts.externalRef } : {}),
      ...(opts.after && UUID.test(opts.after) ? { id: { gt: opts.after } } : {}),
    };
    const rows = await this.prisma.organization.findMany({
      where,
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      orgs: page.map(orgSummary),
      next: rows.length > limit ? page[page.length - 1]!.id : null,
    };
  }

  async detail(id: string) {
    const org = await this.find(id);
    const [users, items, groups, seen, steps] = await Promise.all([
      this.prisma.user.count({ where: { orgId: org.id, deletedAt: null } }),
      this.prisma.item.count({ where: { orgId: org.id, deletedAt: null } }),
      this.prisma.group.count({ where: { orgId: org.id, deletedAt: null } }),
      this.prisma.user.aggregate({ where: { orgId: org.id }, _max: { lastSeenAt: true } }),
      org.state === 'provisioning'
        ? this.prisma.orgProvisioning.findMany({
            where: { orgId: org.id },
            orderBy: { updatedAt: 'asc' },
          })
        : Promise.resolve([]),
    ]);
    return {
      ...orgSummary(org),
      ownerInviteSentAt: org.ownerInviteSentAt?.toISOString() ?? null,
      counts: { users, items, groups },
      lastActivityAt: seen._max.lastSeenAt?.toISOString() ?? null,
      ...(org.state === 'provisioning'
        ? { provisioning: steps.map((s) => ({ step: s.step, status: s.status, error: s.error })) }
        : {}),
    };
  }

  async update(id: string, dto: UpdateOrgDto) {
    const org = await this.find(id);
    const data: Prisma.OrganizationUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.plan !== undefined) data.plan = dto.plan;
    if (dto.region !== undefined) data.region = dto.region;
    if (dto.externalRef !== undefined) data.externalRef = dto.externalRef;
    if (dto.state !== undefined) {
      if (org.state !== 'trial' && org.state !== 'active') {
        throw new OperatorError(
          409,
          'state_change_refused',
          'This organization is not in a state that can be changed here.',
        );
      }
      data.state = dto.state;
    }
    if (Object.keys(data).length === 0) {
      throw new OperatorError(400, 'nothing_to_change', 'Send at least one field to change.');
    }
    if (org.state === 'provisioning') {
      throw new OperatorError(409, 'org_provisioning', 'This organization is still being set up.');
    }
    const updated = await this.prisma.organization.update({ where: { id: org.id }, data });
    return { before: org, after: updated, fields: Object.keys(data) };
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { GroupAccess, GroupRole } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { isMultiTenant } from '../common/tenancy.js';
import { ownOrgListScope, scopedWhere } from '../common/list-scope.js';
import { AuthSyncService, type AuthUser } from '../auth/auth-sync.service.js';

export interface CreateGroupInput {
  title: string;
  description?: string;
  access?: GroupAccess;
  /** Sent by the create form when a thumbnail was uploaded first. */
  thumbnailUrl?: string | null;
}

export interface UpdateGroupInput {
  title?: string;
  description?: string;
  access?: GroupAccess;
  /** Pass null to clear. */
  thumbnailUrl?: string | null;
}

@Injectable()
export class GroupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authSync: AuthSyncService,
  ) {}

  /** Groups visible to the caller: owner OR member OR org-visible
   *  OR public. The ownerId clause is critical (#102): in our model
   *  group ownership lives on the group row separate from
   *  group_member, so a curator-not-participant pattern is valid --
   *  e.g. a manager creates a group for a team they don't belong
   *  to, or removes their own membership while keeping ownership.
   *  Without this clause, an owner who's not a member of a private
   *  group would lose visibility into the group from their own
   *  groups list. */
  listVisible(user: AuthUser) {
    // Limited like every other list (common/list-scope.ts): where the
    // install requires it, only the caller's own org's groups. A public
    // group of another org is hidden in hosted mode (canSee).
    return this.prisma.group.findMany({
      where: scopedWhere(
        {
          deletedAt: null,
          OR: [
            { ownerId: user.id },
            { members: { some: { userId: user.id } } },
            { orgId: user.orgId, access: { in: ['org', 'public'] } },
            { access: 'public' },
          ],
        },
        ownOrgListScope(user),
      ),
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Trashed groups visible to the caller. Scoped to owner + org admin so
   * a collaborator can't surface or restore someone else's deleted group.
   */
  listTrash(user: AuthUser) {
    return this.prisma.group.findMany({
      where:
        user.orgRole === 'admin'
          ? { orgId: user.orgId, deletedAt: { not: null } }
          : { ownerId: user.id, deletedAt: { not: null } },
      orderBy: { deletedAt: 'desc' },
    });
  }

  async create(user: AuthUser, input: CreateGroupInput) {
    const group = await this.prisma.group.create({
      data: {
        orgId: user.orgId,
        ownerId: user.id,
        title: input.title,
        description: input.description ?? '',
        access: input.access ?? 'private',
        ...(input.thumbnailUrl ? { thumbnailUrl: input.thumbnailUrl } : {}),
        members: {
          create: { userId: user.id, role: 'admin' },
        },
      },
    });
    // The creator's effective groups just grew; their cached principal
    // must not answer the next request with the old list.
    this.authSync.invalidate(user.id);
    return group;
  }

  async update(user: AuthUser, groupId: string, input: UpdateGroupInput) {
    const group = await this.get(user, groupId);
    if (!this.canAdmin(user, group)) {
      throw new ForbiddenException('Only the group owner or an org admin can edit a group');
    }
    return this.prisma.group.update({
      where: { id: groupId },
      data: {
        ...(input.title !== undefined && { title: input.title }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.access !== undefined && { access: input.access }),
        ...(input.thumbnailUrl !== undefined && { thumbnailUrl: input.thumbnailUrl }),
      },
    });
  }

  /** Soft-delete. See docs/soft-delete.md for rationale. */
  async remove(user: AuthUser, groupId: string) {
    const group = await this.get(user, groupId);
    if (!this.canAdmin(user, group)) {
      throw new ForbiddenException('Only the group owner or an org admin can delete a group');
    }
    await this.prisma.group.update({
      where: { id: groupId },
      data: { deletedAt: new Date() },
    });
    // A trashed group stops granting to every member at once; the
    // member list is not worth reading just to forget them one by one.
    this.authSync.invalidateAll();
  }

  async restore(user: AuthUser, groupId: string) {
    const group = await this.get(user, groupId, { includeTrashed: true });
    if (!group.deletedAt) {
      throw new BadRequestException('Group is not in the trash');
    }
    if (!this.canAdmin(user, group)) {
      throw new ForbiddenException('Only the group owner or an org admin can restore a group');
    }
    const restored = await this.prisma.group.update({
      where: { id: groupId },
      data: { deletedAt: null },
    });
    this.authSync.invalidateAll();
    return restored;
  }

  /**
   * Permanent delete. Cascades to group_member rows. Only available for
   * groups already in the trash so there is always a two-step ceremony.
   */
  async purge(user: AuthUser, groupId: string) {
    const group = await this.get(user, groupId, { includeTrashed: true });
    if (!group.deletedAt) {
      throw new BadRequestException('Group must be in the trash before it can be purged');
    }
    if (!this.canAdmin(user, group)) {
      throw new ForbiddenException('Only the group owner or an org admin can purge a group');
    }
    await purgeGroups(this.prisma, [groupId]);
  }

  async get(user: AuthUser, groupId: string, opts: { includeTrashed?: boolean } = {}) {
    const group = await this.prisma.group.findFirst({ where: { id: groupId } });
    if (!group) throw new NotFoundException('Group not found');
    if (group.deletedAt) {
      if (!opts.includeTrashed) throw new NotFoundException('Group not found');
      if (!this.canAdmin(user, group)) throw new NotFoundException('Group not found');
      return group;
    }
    if (!this.canSee(user, group)) throw new NotFoundException('Group not found');
    return group;
  }

  async listMembers(user: AuthUser, groupId: string) {
    // Roster visibility is its own gate, not canSee. canSee lets a
    // caller open a public (or own-org) group without being a member;
    // the roster stays limited to members, the owner, and an admin of
    // THIS group's org.
    const group = await this.prisma.group.findFirst({ where: { id: groupId } });
    if (!group || group.deletedAt) throw new NotFoundException('Group not found');
    // orgRole admin is not membership in every group. A cross-org
    // admin who merely knows the id must not read the roster.
    // NotFound, not Forbidden, so a foreign id is indistinguishable
    // from a missing one.
    const sameOrgAdmin = user.orgRole === 'admin' && group.orgId === user.orgId;
    const isOwner = group.ownerId === user.id;
    const isMember = user.groupIds.includes(groupId);
    if (!sameOrgAdmin && !isOwner && !isMember) {
      throw new NotFoundException('Group not found');
    }

    return this.prisma.groupMember.findMany({
      where: { groupId },
      orderBy: { joinedAt: 'asc' },
      include: {
        user: {
          select: { id: true, username: true, fullName: true, email: true },
        },
      },
    });
  }

  async addMember(user: AuthUser, groupId: string, memberId: string, role: GroupRole = 'member') {
    const group = await this.assertAdminOfGroup(user, groupId);
    // The added user must live in the group's org: groups are an
    // in-org sharing surface, and a member from another tenant
    // would see every item shared to the group across the org
    // boundary. NotFound rather than Forbidden so this endpoint
    // cannot be used to probe which user ids exist in other orgs.
    const member = await this.prisma.user.findFirst({
      where: { id: memberId },
      select: { orgId: true },
    });
    if (!member || member.orgId !== group.orgId) {
      throw new NotFoundException('User not found');
    }
    const membership = await this.prisma.groupMember.upsert({
      where: { groupId_userId: { groupId, userId: memberId } },
      update: { role },
      create: { groupId, userId: memberId, role },
    });
    this.authSync.invalidate(memberId);
    return membership;
  }

  private canSee(
    user: AuthUser,
    group: { id: string; orgId: string; access: string; ownerId: string },
  ) {
    // Same org bound as canAdmin. An admin of org A does not see
    // org B's private or org-access groups; owner / public / org
    // rules still apply on top of that.
    if (group.ownerId === user.id) return true;
    // A member sees their own group, private or not. The list already
    // includes it; without this the detail page answered 404.
    if (user.groupIds.includes(group.id)) return true;
    if (user.orgRole === 'admin' && group.orgId === user.orgId) return true;
    // A public group is open to every org only on a single-org install;
    // a hosted install keeps another org's groups out of sight.
    if (group.access === 'public' && (!isMultiTenant() || group.orgId === user.orgId)) return true;
    if (group.access === 'org' && group.orgId === user.orgId) return true;
    return false;
  }

  /** Owner or org-admin can edit/delete/restore/purge the group. */
  private canAdmin(user: AuthUser, group: { ownerId: string; orgId: string }) {
    if (group.ownerId === user.id) return true;
    return user.orgRole === 'admin' && group.orgId === user.orgId;
  }

  async removeMember(user: AuthUser, groupId: string, memberId: string) {
    await this.assertAdminOfGroup(user, groupId);
    // deleteMany so a second click, or two admins removing the same
    // person, is a 404 and not an unmapped Prisma error (500).
    const r = await this.prisma.groupMember.deleteMany({
      where: { groupId, userId: memberId },
    });
    if (r.count === 0) throw new NotFoundException('That user is not a member of this group');
    this.authSync.invalidate(memberId);
  }

  /**
   * Gate for membership mutations. Resolves the group row and
   * returns it so callers can check invariants against it (org
   * match on add) without a second query.
   */
  private async assertAdminOfGroup(user: AuthUser, groupId: string) {
    const group = await this.prisma.group.findFirst({ where: { id: groupId } });
    // orgRole admin is not a cross-tenant capability: an admin
    // manages membership only inside their own org. The org check
    // runs before any role shortcut and answers NotFound so a
    // foreign group is indistinguishable from a missing one.
    // Trashed groups are also off-limits; restore them first.
    if (!group || group.deletedAt || group.orgId !== user.orgId) {
      throw new NotFoundException('Group not found or you are not a member');
    }
    if (user.orgRole === 'admin') return group;
    // The owner can manage members without a membership row of their
    // own (see listVisible): ownership lives on the group, not here.
    if (group.ownerId === user.id) return group;
    const membership = await this.prisma.groupMember.findFirst({
      where: { groupId, userId: user.id },
    });
    if (!membership) throw new NotFoundException('Group not found or you are not a member');
    if (membership.role !== 'admin') {
      throw new ForbiddenException('Group admin permission required');
    }
    return group;
  }
}

/**
 * Hard-delete groups and the item shares that name them. item_share
 * has no foreign key to group (principalId is polymorphic), so the
 * share rows would otherwise outlive the group. Used by the manual
 * purge here and the nightly trash purge.
 */
export async function purgeGroups(
  prisma: Pick<PrismaService, '$transaction'>,
  groupIds: string[],
): Promise<number> {
  if (groupIds.length === 0) return 0;
  return prisma.$transaction(async (tx) => {
    await tx.itemShare.deleteMany({
      where: { principalType: 'group', principalId: { in: groupIds } },
    });
    const r = await tx.group.deleteMany({ where: { id: { in: groupIds } } });
    return r.count;
  });
}

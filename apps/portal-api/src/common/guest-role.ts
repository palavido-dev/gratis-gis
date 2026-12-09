// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { OrgRole } from '@prisma/client';
import { hostRoutingEnabled } from './tenant-host.js';

/** Guests per organization when GRATIS_GUEST_CAP is not set. */
export const DEFAULT_GUEST_CAP = 25;

export function guestCap(): number {
  const raw = (process.env.GRATIS_GUEST_CAP ?? '').trim();
  if (raw === '') return DEFAULT_GUEST_CAP;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_GUEST_CAP;
}

type Counter = {
  user: { count(args: { where: Record<string, unknown> }): Promise<number> };
  orgInvite: { count(args: { where: Record<string, unknown> }): Promise<number> };
};

/**
 * Called wherever a member row would take the guest role (an invite, a
 * role change). The role exists only where organizations have their own
 * addresses: a guest works at the host's address and nowhere else. An
 * organization holds a limited number of guests, counting people who
 * have been invited and have not answered yet.
 */
export async function assertMayHaveGuest(
  db: Counter,
  orgId: string,
  role: OrgRole | undefined,
  current?: OrgRole,
): Promise<void> {
  if (role !== 'guest' || current === 'guest') return;
  // Off until the guard that keeps a guest to what is shared with them
  // exists (slice 9b removes this switch). Without it a guest would see
  // everything shared with the whole organization.
  if (process.env.GRATIS_GUEST_ROLE !== '1' || !hostRoutingEnabled()) {
    throw new BadRequestException('The guest role is not available on this install.');
  }
  const [members, invited] = await Promise.all([
    db.user.count({ where: { orgId, orgRole: 'guest', deletedAt: null } }),
    db.orgInvite.count({
      where: { orgId, orgRole: 'guest', state: 'pending', expiresAt: { gt: new Date() } },
    }),
  ]);
  if (members + invited >= guestCap()) {
    throw new ConflictException('This organization has reached its limit of guests.');
  }
}

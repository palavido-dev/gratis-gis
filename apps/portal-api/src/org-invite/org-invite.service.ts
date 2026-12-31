// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { OrgRole } from '@prisma/client';

import { isAdminTierLocked } from '../admin/admin-tier-lock.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { KeycloakClaims } from '../auth/jwt.strategy.js';
import { assertMayHaveGuest } from '../common/guest-role.js';
import { runAsOrg } from '../common/tenant-context.js';
import { orgBaseUrl, type RequestHost } from '../common/tenant-host.js';
import { EmailTransport } from '../notifications/email-transport.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** How long an invitation can be accepted. */
export const INVITE_TTL_MS = 14 * 24 * 60 * 60_000;

/** The one refusal for an invitation that cannot be used, whatever the reason. */
export const INVITE_NOT_VALID = 'This invitation is not valid.';

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function normalizeInviteEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Invitations to join an organization.
 *
 * Sending one creates nothing in the login system and answers the same
 * whether or not the address already has a login or is already a
 * member. The person accepts with their own login, at the organization's
 * own address; the member row is made only when that login's verified
 * e-mail equals the invited address. The link carries a random token;
 * only its hash is stored.
 */
@Injectable()
export class OrgInviteService {
  private readonly log = new Logger(OrgInviteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: EmailTransport,
  ) {}

  async invite(me: AuthUser, emailRaw: string, role: OrgRole): Promise<void> {
    if (role === 'admin' && isAdminTierLocked()) {
      throw new ForbiddenException(
        'This portal is in public-testing mode; new admin accounts cannot be created.',
      );
    }
    await assertMayHaveGuest(this.prisma, me.orgId, role);
    // Fails the same way for every address, so it reveals nothing.
    if (!(await this.mail.isAvailable())) {
      throw new ServiceUnavailableException(
        'E-mail is not set up, so an invitation cannot be sent.',
      );
    }
    const email = normalizeInviteEmail(emailRaw);
    const member = await this.prisma.user.findFirst({
      where: { orgId: me.orgId, email: { equals: email, mode: 'insensitive' }, deletedAt: null },
      select: { id: true },
    });
    if (member) return; // same answer, nothing sent

    const token = randomBytes(32).toString('base64url');
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.orgInvite.updateMany({
          where: { orgId: me.orgId, email, state: 'pending' },
          data: { state: 'revoked' },
        });
        await tx.orgInvite.create({
          data: {
            orgId: me.orgId,
            email,
            orgRole: role,
            tokenHash: hashInviteToken(token),
            invitedBy: me.id,
            expiresAt: new Date(Date.now() + INVITE_TTL_MS),
          },
        });
      });
    } catch (err) {
      // Two sends to one address at once: the other one wins. Same answer.
      if ((err as { code?: string }).code === 'P2002') return;
      throw err;
    }
    const org = await this.prisma.organization.findFirst({
      where: { id: me.orgId },
      select: { name: true },
    });
    const orgName = (org?.name ?? '').trim() || me.orgSlug;
    const link = `${orgBaseUrl(me.orgSlug)}/invite/accept?token=${encodeURIComponent(token)}`;
    try {
      await this.mail.send({
        to: email,
        subject: `You are invited to join ${orgName}`.replace(/[\r\n]+/g, ' '),
        text: [
          `You have been invited to join ${orgName}.`,
          '',
          `Open this link and sign in with ${email} to accept:`,
          link,
          '',
          'The link works for 14 days. If you did not expect this, you can ignore this message.',
        ].join('\n'),
        html:
          `<p>You have been invited to join ${escapeHtml(orgName)}.</p>` +
          `<p>Open this link and sign in with ${escapeHtml(email)} to accept:</p>` +
          `<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>` +
          '<p>The link works for 14 days. If you did not expect this, you can ignore this message.</p>',
      });
    } catch (err) {
      this.log.warn(`invitation mail failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async listPending(me: AuthUser) {
    return this.prisma.orgInvite.findMany({
      where: { orgId: me.orgId, state: 'pending', expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, email: true, orgRole: true, createdAt: true, expiresAt: true },
      take: 500,
    });
  }

  async revoke(me: AuthUser, id: string): Promise<void> {
    const r = await this.prisma.orgInvite.updateMany({
      where: { id, orgId: me.orgId, state: 'pending' },
      data: { state: 'revoked' },
    });
    if (r.count !== 1) throw new NotFoundException('Invitation not found.');
  }

  /**
   * Accept an invitation as a signed-in login. The invitation must be
   * for the organization at this address, still pending and unexpired,
   * and the login's e-mail must be verified and equal the invited one.
   * Every other case gets the one refusal.
   */
  async accept(
    host: RequestHost,
    login: KeycloakClaims,
    token: string,
  ): Promise<{ orgSlug: string }> {
    const refuse = (): never => {
      throw new BadRequestException(INVITE_NOT_VALID);
    };
    if (login.email_verified !== true || typeof login.email !== 'string') refuse();
    const email = normalizeInviteEmail(login.email!);
    return runAsOrg(host.orgId, async () =>
      this.prisma.$transaction(async (tx) => {
        const invite = await tx.orgInvite.findFirst({
          where: { tokenHash: hashInviteToken(token), orgId: host.orgId, state: 'pending' },
        });
        if (!invite || invite.expiresAt.getTime() <= Date.now() || invite.email !== email)
          return refuse();

        const existing = await tx.user.findFirst({
          where: { orgId: host.orgId, subject: login.sub },
          select: { id: true, deletedAt: true },
        });
        const taken = await tx.orgInvite.updateMany({
          where: { id: invite.id, state: 'pending' },
          data: { state: 'accepted', acceptedAt: new Date(), acceptedSubject: login.sub },
        });
        if (taken.count !== 1) return refuse();
        // A member removed earlier is kept as a marked row (something still
        // points at it). Accepting a new invitation brings that row back.
        const removed =
          existing?.deletedAt != null
            ? existing
            : existing
              ? null
              : await tx.user.findFirst({
                  // Only a row nobody else's login owns: its subject is empty or this login's.
                  where: {
                    orgId: host.orgId,
                    username: email,
                    kind: 'person',
                    deletedAt: { not: null },
                    OR: [{ subject: null }, { subject: login.sub }],
                  },
                  select: { id: true, deletedAt: true },
                });
        if (removed) {
          // Removal means the same whether or not the row could be deleted: nothing the old
          // membership held (assistant connections, groups) comes back with the row.
          await tx.oauthGrant.updateMany({
            where: { userId: removed.id, revokedAt: null },
            data: { revokedAt: new Date() },
          });
          await tx.groupMember.deleteMany({ where: { userId: removed.id } });
          await tx.user.update({
            where: { id: removed.id },
            data: {
              deletedAt: null,
              disabledAt: null,
              autoDisableAt: null,
              subject: login.sub,
              email,
              fullName: login.name || email,
              orgRole: invite.orgRole,
            },
          });
        } else if (!existing) {
          const clash = await tx.user.findFirst({
            where: { orgId: host.orgId, username: email },
            select: { id: true, subject: true, deletedAt: true, pendingInviteAt: true, kind: true },
          });
          if (clash) {
            // A member row made before it had a login (an import) whose
            // username is this address: this verified login is that person.
            // A row that belongs to another login stays refused. The row
            // takes the invited role and leaves the import's waiting state;
            // it is switched back on only when that wait is why it was off,
            // never when an admin turned it off on purpose.
            // A service account has no sign-in: an invitation never reaches it.
            if (clash.subject !== null || clash.deletedAt !== null || clash.kind === 'service') return refuse();
            const claimed = await tx.user.updateMany({
              where: { id: clash.id, orgId: host.orgId, subject: null, deletedAt: null, kind: 'person' },
              data: {
                subject: login.sub,
                email,
                fullName: login.name || email,
                orgRole: invite.orgRole,
                pendingInviteAt: null,
                ...(clash.pendingInviteAt !== null ? { disabledAt: null } : {}),
              },
            });
            if (claimed.count !== 1) return refuse();
            return { orgSlug: host.slug };
          }
          await tx.user.create({
            data: {
              id: randomUUID(),
              orgId: host.orgId,
              username: email,
              subject: login.sub,
              email,
              fullName: login.name || email,
              orgRole: invite.orgRole,
            },
          });
        }
        return { orgSlug: host.slug };
      }),
    );
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, NotFoundException } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { isAdminTierLocked } from './admin-tier-lock.js';
import { AccountExistsException, KeycloakAdminService } from './keycloak-admin.service.js';

/** What happened to one person. */
export type ImportedInviteOutcome =
  /** A sign-in account was created and the person was enabled. */
  | 'invited'
  /** The person is not waiting for an invite (enabled already, or deleted). Nothing changed. */
  | 'nothing_to_do'
  /** A sign-in account with this username already exists. Left as it is. */
  | 'has_account'
  /** The archive had no real address for this person. */
  | 'no_email'
  /** New admin accounts are blocked on this install. */
  | 'admin_locked'
  /** The address or username is taken by another account. */
  | 'address_unavailable'
  /** The sign-in service failed. The person is still disabled and can be tried again. */
  | 'failed';

export interface ImportedInviteResult {
  id: string;
  username: string;
  outcome: ImportedInviteOutcome;
  /** Only for `invited`: false when the setup email could not be sent. */
  emailSent?: boolean;
}

export interface ImportedPerson {
  id: string;
  username: string;
  email: string;
  fullName: string | null;
  orgRole: string;
  hasAccount: boolean;
}

/** One request never touches more people than this. */
export const IMPORTED_INVITE_MAX = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The address auth-sync invents for an account with no email. */
const PLACEHOLDER_EMAIL = /@local\.gratisgis$/i;

function splitName(fullName: string | null): { firstName?: string; lastName?: string } {
  const parts = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
  const [first, ...rest] = parts;
  return rest.length > 0
    ? { firstName: first!.slice(0, 60), lastName: rest.join(' ').slice(0, 60) }
    : { firstName: first!.slice(0, 60) };
}

/**
 * Gives people an organization import created a way to sign in.
 *
 * The importer writes them as disabled portal rows with no Keycloak
 * account. Enabling such a row in Admin does nothing, because the
 * person has no account to sign in with. This creates the account the
 * way an ordinary invite does (the org slug and role attributes, plus
 * Keycloak's set-password email), then enables the row.
 *
 * The caller supplies the org context: the HTTP request already runs
 * as the caller's org, and the operator command wraps the call in
 * `runAsOrg`. Everything here reads and writes only that org's rows.
 */
@Injectable()
export class ImportedInviteService {
  private readonly log = new Logger(ImportedInviteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly kc: KeycloakAdminService,
    private readonly audit: AdminAuditService,
  ) {}

  /**
   * People of the org an import created who have not been invited yet.
   * `hasAccount` is true for a disabled person who does have one (an
   * admin turned them off): they are listed so the page can say why
   * they are not invitable, but are never enabled by an invite.
   */
  async list(orgId: string, max = 500): Promise<ImportedPerson[]> {
    const rows = await this.prisma.user.findMany({
      where: { orgId, pendingInviteAt: { not: null }, deletedAt: null },
      orderBy: { username: 'asc' },
      take: Math.min(Math.max(1, max), 2000),
      select: { id: true, username: true, email: true, fullName: true, orgRole: true },
    });
    const out: ImportedPerson[] = [];
    for (const r of rows) {
      out.push({
        ...r,
        orgRole: String(r.orgRole),
        hasAccount: (await this.kc.findUserIdByUsername(r.username)) !== null,
      });
    }
    return out;
  }

  /**
   * Invite every disabled person of the org, in batches. For the
   * operator command, which has no per-request cap to respect.
   */
  async inviteAllWaiting(
    org: { id: string; slug: string },
    opts: { sendSetupEmail?: boolean; actorUserId: string | null },
  ): Promise<ImportedInviteResult[]> {
    const rows = await this.prisma.user.findMany({
      where: { orgId: org.id, pendingInviteAt: { not: null }, deletedAt: null },
      orderBy: { username: 'asc' },
      select: { id: true },
    });
    const out: ImportedInviteResult[] = [];
    for (let i = 0; i < rows.length; i += IMPORTED_INVITE_MAX) {
      out.push(
        ...(await this.invite(org, {
          ids: rows.slice(i, i + IMPORTED_INVITE_MAX).map((r) => r.id),
          ...(opts.sendSetupEmail !== undefined ? { sendSetupEmail: opts.sendSetupEmail } : {}),
          actorUserId: opts.actorUserId,
        })),
      );
    }
    return out;
  }

  /**
   * Invite the given people (local ids) or, with `ids` omitted, every
   * disabled person who has no account yet, up to the per-request cap.
   * An id that is not a person of this org answers 404 when it is the
   * only one asked for, and is left out of a bigger batch with the
   * same words, so the answer never tells a foreign id from a missing one.
   */
  async invite(
    org: { id: string; slug: string },
    opts: { ids?: string[]; sendSetupEmail?: boolean; actorUserId: string | null },
  ): Promise<ImportedInviteResult[]> {
    const sendEmail = opts.sendSetupEmail ?? true;
    const requested = opts.ids ? [...new Set(opts.ids)].slice(0, IMPORTED_INVITE_MAX) : null;
    // A value that is not an id cannot name a person: same answer as an unknown id.
    const valid = requested ? requested.filter((id) => UUID.test(id)) : null;
    const people =
      valid && valid.length === 0
        ? []
        : await this.prisma.user.findMany({
            where: {
              orgId: org.id,
              deletedAt: null,
              ...(valid ? { id: { in: valid } } : { pendingInviteAt: { not: null } }),
            },
            orderBy: { username: 'asc' },
            take: IMPORTED_INVITE_MAX,
            select: {
              id: true,
              username: true,
              email: true,
              fullName: true,
              orgRole: true,
              pendingInviteAt: true,
            },
          });
    if (requested && requested.length === 1 && people.length === 0) {
      throw new NotFoundException('User not found');
    }

    const results: ImportedInviteResult[] = [];
    for (const p of people) {
      const base = { id: p.id, username: p.username };
      const done = async (
        outcome: ImportedInviteOutcome,
        extra: { emailSent?: boolean } = {},
      ): Promise<void> => {
        results.push({ ...base, outcome, ...extra });
        // record() logs and swallows its own errors, so waiting for it
        // cannot change the outcome. The row is in the table before
        // invite() returns. Leaving the write floating let the response win.
        await this.audit.record({
          orgId: org.id,
          actorUserId: opts.actorUserId,
          action: 'user.invite',
          targetType: 'user',
          targetId: p.id,
          outcome:
            outcome === 'invited' || outcome === 'nothing_to_do' || outcome === 'has_account'
              ? 'succeeded'
              : outcome === 'failed'
                ? 'failed'
                : 'denied',
          detail: { role: String(p.orgRole), imported: true, result: outcome },
        });
      };

      if (p.pendingInviteAt === null) {
        results.push({ ...base, outcome: 'nothing_to_do' });
        continue;
      }
      if (PLACEHOLDER_EMAIL.test(p.email)) {
        await done('no_email');
        continue;
      }
      if (p.orgRole === 'admin' && isAdminTierLocked()) {
        await done('admin_locked');
        continue;
      }
      try {
        if ((await this.kc.findUserIdByUsername(p.username)) !== null) {
          // Already has an account: not waiting for an invite any more.
          // Left disabled if an admin turned them off.
          await this.prisma.user.updateMany({
            where: { id: p.id, orgId: org.id },
            data: { pendingInviteAt: null },
          });
          await done('has_account');
          continue;
        }
        const name = splitName(p.fullName);
        const created = await this.kc.createUser({
          username: p.username,
          email: p.email,
          ...name,
          orgRole: p.orgRole as 'guest' | 'viewer' | 'contributor' | 'admin',
          org: org.slug,
          enabled: true,
          // Sent below instead, so a mail failure is told apart from a
          // failure to create the account.
          sendSetupEmail: false,
        });
        let emailSent = false;
        if (sendEmail) {
          try {
            await this.kc.sendExecuteActionsEmail(created.id, ['UPDATE_PASSWORD', 'VERIFY_EMAIL']);
            emailSent = true;
          } catch {
            this.log.warn(`Setup email failed for imported user ${p.id}`);
          }
        }
        // Only now does the person come off disabled and leave the
        // waiting list: the account exists.
        await this.prisma.user.updateMany({
          where: { id: p.id, orgId: org.id },
          data: { disabledAt: null, pendingInviteAt: null },
        });
        await done('invited', { emailSent });
      } catch (err) {
        if (err instanceof AccountExistsException) {
          await done('address_unavailable');
        } else {
          this.log.warn(`Invite of imported user ${p.id} failed`);
          await done('failed');
        }
      }
    }
    return results;
  }
}

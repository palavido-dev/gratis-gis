// SPDX-License-Identifier: AGPL-3.0-or-later
import { isServiceUsername } from '../auth/service-account.js';
import { NOT_PLACEHOLDER_EMAIL } from '../auth/placeholder-email.js';
import { assertMayHaveGuest } from '../common/guest-role.js';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsOptional,
  IsArray,
  IsString,
  ArrayMaxSize,
  MaxLength,
  Matches,
  MinLength,
} from 'class-validator';

import { AdminGuard } from './admin.guard.js';
import {
  AccountExistsException,
  KeycloakAdminService,
  type KeycloakUserRep,
} from './keycloak-admin.service.js';
import { keycloakAccountInOrg, keycloakOrgAttribute } from './keycloak-org.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AuthSyncService, type AuthUser } from '../auth/auth-sync.service.js';
import { disableLocalAccount, enableLocalAccount } from '../auth/account-disable.js';
import {
  EMERGENCY_PROTECTED_MESSAGE,
  isEmergencyAccount,
  leavesNoWorkingAdmin,
  readAdminRules,
  withAdminFloor,
} from '../auth/last-admin.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ownOrgListScope, scopedWhere } from '../common/list-scope.js';
import { isMultiTenant } from '../common/tenancy.js';
import { hostRoutingEnabled } from '../common/tenant-host.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { AdminAuditService } from './admin-audit.service.js';
import { isAdminTierLocked } from './admin-tier-lock.js';
import {
  IMPORTED_INVITE_MAX,
  ImportedInviteService,
  type ImportedInviteResult,
  type ImportedPerson,
} from './imported-invite.service.js';

/** Keycloak user enriched with portal-specific fields we track ourselves. */
export type AdminUserRep = KeycloakUserRep & {
  /**
   * ISO timestamp of the last authenticated request we saw from this
   * user, or null if they've never signed in to the portal. Stamped
   * by AuthSyncService on every authenticated request.
   */
  lastSeenAt: string | null;
  /**
   * Optional auto-disable timestamp (#85). When non-null and in
   * the past, the user is rejected at request time and disabled
   * in Keycloak by the housekeeping cron. ISO date string on
   * the wire; null = no auto-disable (default).
   */
  autoDisableAt: string | null;
  /**
   * Master-admin protection flag (#134). When true, every API
   * mutation against this user is refused. The frontend uses this
   * to disable the Role / Disable / Delete / Reset controls and
   * show a small lock badge so the affordance state matches what
   * the server will accept. Always false for newly-created users;
   * flip via direct DB only.
   */
  isProtected: boolean;
  /**
   * The portal's own user id, which items and groups use as their
   * owner. Equal to the Keycloak id except for seeded accounts. Only
   * set by the list; null when the person has no local row yet.
   */
  localId?: string | null;
};

type OrgRole = 'guest' | 'viewer' | 'contributor' | 'admin';

class InviteUserDto {
  @IsString() @MinLength(2) @MaxLength(60) username!: string;
  @IsEmail() @Matches(NOT_PLACEHOLDER_EMAIL, { message: 'email must be a real address' }) email!: string;
  @IsOptional() @IsString() @MaxLength(60) firstName?: string;
  @IsOptional() @IsString() @MaxLength(60) lastName?: string;
  @IsOptional() @IsEnum(['guest', 'viewer', 'contributor', 'admin']) orgRole?: OrgRole;
  /** Defaults to true: the normal invitation flow. */
  @IsOptional() @IsBoolean() sendSetupEmail?: boolean;
}

class InviteImportedDto {
  /** Portal ids of the people to invite. Omit to invite everyone who is waiting. */
  @IsOptional() @IsArray() @ArrayMaxSize(IMPORTED_INVITE_MAX) @IsString({ each: true })
  ids?: string[];
  /** Defaults to true. Turn off for an org that signs in through SSO only. */
  @IsOptional() @IsBoolean() sendSetupEmail?: boolean;
}

class UpdateUserDto {
  @IsOptional() @IsString() @MaxLength(60) firstName?: string;
  @IsOptional() @IsString() @MaxLength(60) lastName?: string;
  @IsOptional() @IsEmail() @Matches(NOT_PLACEHOLDER_EMAIL, { message: 'email must be a real address' }) email?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsEnum(['guest', 'viewer', 'contributor', 'admin']) orgRole?: OrgRole;
  /**
   * Optional auto-disable timestamp (#85). ISO date string sets,
   * null clears, omit to leave untouched. Refused for org admins
   * to avoid lockout; the controller validates this before the
   * write hits the DB.
   */
  @IsOptional() @IsDateString() autoDisableAt?: string | null;
}

/** Role order, used to tell a demotion from a promotion. */
const ROLE_RANK: Record<'guest' | 'viewer' | 'contributor' | 'admin', number> = {
  guest: -1,
  viewer: 0,
  contributor: 1,
  admin: 2,
};

/**
 * Admin-only CRUD endpoints for managing users in the built-in
 * Keycloak realm. All paths are gated by AdminGuard: non-admins
 * get a 403 regardless of whether the resource exists.
 *
 * Responses are the raw Keycloak user representation plus a
 * convenience `fullName`. Frontends should treat `attributes.org_role`
 * as the authoritative role; promoting/demoting is done via
 * PATCH with { orgRole }.
 */
@ApiTags('admin', 'users')
@ApiBearerAuth()
@Controller('admin/users')
@UseGuards(AdminGuard)
export class AdminUsersController {
  constructor(
    private readonly kc: KeycloakAdminService,
    private readonly prisma: PrismaService,
    private readonly authSync: AuthSyncService,
    @Optional() private readonly audit?: AdminAuditService,
    @Optional() private readonly imported?: ImportedInviteService,
  ) {}

  private async note(
    me: AuthUser,
    action: 'user.invite' | 'user.role' | 'user.enabled' | 'user.auto_disable' | 'user.delete' | 'user.password_reset',
    targetId: string,
    outcome: 'succeeded' | 'failed' | 'denied',
    detail?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.audit) return;
    await this.audit.record({
      orgId: me.orgId,
      actorUserId: me.id,
      action,
      targetType: 'user',
      targetId,
      outcome,
      ...(detail ? { detail } : {}),
    });
  }

  @Get('_meta')
  meta(): { configured: boolean } {
    // Member rows are read from the portal's own tables, so the realm
    // admin client is not needed for the list.
    return { configured: hostRoutingEnabled() || this.kc.isConfigured() };
  }

  @Get()
  async list(
    @CurrentUser() me: AuthUser,
    @Query('q') q?: string,
    @Query('first') first?: string,
    @Query('max') max?: string,
  ): Promise<AdminUserRep[]> {
    if (hostRoutingEnabled()) return this.listMembers(me, q, first, max);
    // `first` and `max` count users of the caller's org, not realm
    // rows. The realm can hold several orgs, so Keycloak is paged here
    // until `max` of them are found; filtering one realm page after
    // the fact hid every user past it.
    const skip = parseListParam(first, 'first', 0, 0, 1_000_000);
    const want = parseListParam(max, 'max', 100, 1, 1000);
    const PAGE = 200;
    const out: AdminUserRep[] = [];
    let inOrg = 0;
    for (let kcFirst = 0; out.length < want; kcFirst += PAGE) {
      const opts: { search?: string; first: number; max: number } = {
        first: kcFirst,
        max: PAGE,
      };
      if (q) opts.search = q;
      const kcUsers = await this.kc.listUsers(opts);
      for (const u of await this.inOrgRows(me, kcUsers)) {
        if (inOrg++ < skip) continue;
        out.push(u);
        if (out.length >= want) break;
      }
      if (kcUsers.length < PAGE) break;
    }
    return out;
  }

  /**
   * Organizations with their own addresses: the list is the org's own
   * member rows. The login behind a row (name, e-mail, password) is
   * the person's and is not read from or written to Keycloak here.
   */
  private async listMembers(
    me: AuthUser,
    q: string | undefined,
    first: string | undefined,
    max: string | undefined,
  ): Promise<AdminUserRep[]> {
    const skip = parseListParam(first, 'first', 0, 0, 1_000_000);
    const take = parseListParam(max, 'max', 100, 1, 1000);
    const term = q?.trim();
    const rows = await this.prisma.user.findMany({
      where: {
        orgId: me.orgId,
        deletedAt: null,
        // Service accounts have their own page.
        kind: 'person',
        ...(term
          ? {
              OR: [
                { username: { contains: term, mode: 'insensitive' as const } },
                { email: { contains: term, mode: 'insensitive' as const } },
                { fullName: { contains: term, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      },
      orderBy: [{ username: 'asc' }, { id: 'asc' }],
      skip,
      take,
    });
    return rows.map(memberRep);
  }

  /** One Keycloak page joined with the local rows, caller's org only. */
  private async inOrgRows(
    me: AuthUser,
    kcUsers: KeycloakUserRep[],
  ): Promise<AdminUserRep[]> {
    // Pull lastSeenAt + autoDisableAt in one query for the
    // usernames we just got back, rather than N+1 per user. We
    // join by USERNAME, not id: seeded users carry a different
    // local user.id than their Keycloak sub (auth-sync upserts
    // by username and never rewrites the id), so a join by id
    // misses every seeded account and renders them as "Never"
    // logged in. Username is stable in both systems. orgId rides
    // along so the filter below can apply the same org bound
    // loadTarget uses for mutations.
    const usernames = kcUsers
      .map((u) => u.username)
      .filter((u): u is string => typeof u === 'string');
    const local = usernames.length
      ? await this.prisma.user.findMany({
          where: { username: { in: usernames }, orgId: me.orgId },
          select: {
            id: true,
            username: true,
            orgId: true,
            lastSeenAt: true,
            autoDisableAt: true,
            isProtected: true,
            orgRole: true,
          },
        })
      : [];
    const byUsername = new Map(local.map((u) => [u.username, u]));
    // The realm may hold every org. Return only the caller's org.
    return kcUsers
      .filter((u) => {
        const row = u.username ? byUsername.get(u.username) : undefined;
        return inCallerOrg(me, u, row?.orgId);
      })
      .map((u) => {
        const row = u.username ? byUsername.get(u.username) : undefined;
        return {
          ...u,
          // The role the person really has in the portal. Provider groups
          // can set it without touching the Keycloak account, so the
          // account's own attribute may say something else.
          ...(row ? { attributes: { ...(u.attributes ?? {}), org_role: [row.orgRole] } } : {}),
          lastSeenAt: row?.lastSeenAt?.toISOString() ?? null,
          autoDisableAt: row?.autoDisableAt?.toISOString() ?? null,
          isProtected: row?.isProtected ?? false,
          // The portal's own id for this person. It differs from the
          // Keycloak id for seeded accounts, and it is the id items
          // and groups use as their owner.
          localId: row?.id ?? null,
        };
      });
  }

  /**
   * People an import created who cannot sign in yet: disabled, with
   * or without a Keycloak account (`hasAccount`). Only the caller's org.
   */
  @Get('imported')
  async listImported(@CurrentUser() me: AuthUser): Promise<ImportedPerson[]> {
    // Those invites create Keycloak accounts with an org attribute,
    // which a shared login does not use. Nobody is offered the button.
    if (hostRoutingEnabled()) return [];
    return this.importedService().list(me.orgId);
  }

  /** Invite everyone who is waiting, or the people named in `ids`. */
  @Post('imported/invite')
  @HttpCode(200)
  async inviteImported(
    @CurrentUser() me: AuthUser,
    @Body() dto: InviteImportedDto,
  ): Promise<{ results: ImportedInviteResult[] }> {
    if (hostRoutingEnabled()) throw new NotFoundException('Not available');
    const results = await this.importedService().invite(
      { id: me.orgId, slug: me.orgSlug },
      {
        ...(dto.ids ? { ids: dto.ids } : {}),
        ...(dto.sendSetupEmail !== undefined ? { sendSetupEmail: dto.sendSetupEmail } : {}),
        actorUserId: me.id,
      },
    );
    return { results };
  }

  /** Invite one person. A person of another org answers 404. */
  @Post('imported/:id/invite')
  @HttpCode(200)
  async inviteOneImported(
    @CurrentUser() me: AuthUser,
    @Param('id') id: string,
    @Body() dto: InviteImportedDto,
  ): Promise<ImportedInviteResult> {
    if (hostRoutingEnabled()) throw new NotFoundException('Not available');
    const [result] = await this.importedService().invite(
      { id: me.orgId, slug: me.orgSlug },
      {
        ids: [id],
        ...(dto.sendSetupEmail !== undefined ? { sendSetupEmail: dto.sendSetupEmail } : {}),
        actorUserId: me.id,
      },
    );
    if (!result) throw new NotFoundException('User not found');
    return result;
  }

  private importedService(): ImportedInviteService {
    if (!this.imported) throw new NotFoundException('Not available');
    return this.imported;
  }

  @Get(':id')
  async get(
    @CurrentUser() me: AuthUser,
    @Param('id') id: string,
  ): Promise<KeycloakUserRep> {
    if (hostRoutingEnabled()) return memberRep(await this.loadMember(me, id));
    // A missing user answers with the same words as a user of another
    // org below, so the answer does not tell the two apart.
    const kcUser = await this.kc.getUser(id).catch((err: unknown) => {
      if (err instanceof NotFoundException) throw new NotFoundException('User not found');
      throw err;
    });
    const local = kcUser.username
      ? await this.prisma.user.findFirst({
          where: { username: kcUser.username, orgId: me.orgId },
          select: { orgId: true },
        })
      : null;
    // 404, not 403, so a guessed id in another org looks the same as
    // a missing user. Mutations already refuse a foreign org via
    // loadTarget; this closes the read that returned the record.
    if (!inCallerOrg(me, kcUser, local?.orgId)) {
      throw new NotFoundException('User not found');
    }
    return kcUser;
  }

  @Post()
  invite(
    @CurrentUser() me: AuthUser,
    @Body() dto: InviteUserDto,
  ): Promise<KeycloakUserRep> {
    if (hostRoutingEnabled()) {
      // People join an organization through its invitations, which
      // check the e-mail they sign in with. This route made accounts.
      throw new BadRequestException(
        'Invite people by e-mail from the invitations panel on this page.',
      );
    }
    // #134: when the org is in public-testing mode (PORTAL_LOCK_ADMIN_TIER)
    // refuse any invite that would mint a new admin. Combined with the
    // per-user isProtected flag on the master account this closes the
    // create-admin-then-take-over escalation path. The flag is checked
    // here AND in update() so neither create-as-admin nor promote-after
    // is reachable.
    if (isServiceUsername(dto.username)) {
      throw new BadRequestException('That name is reserved for service accounts.');
    }
    if (dto.orgRole === 'admin' && isAdminTierLocked()) {
      throw new ForbiddenException(
        'This portal is in public-testing mode; new admin accounts cannot be created.',
      );
    }
    // Orgs are single-tenant per realm in the current model, so new
    // users inherit the inviting admin's org slug. When we go multi-
    // tenant, an explicit org claim moves onto the DTO.
    const input: Parameters<typeof this.kc.createUser>[0] = {
      username: dto.username,
      email: dto.email,
      sendSetupEmail: dto.sendSetupEmail ?? true,
      enabled: true,
      // The Keycloak `org` user-attribute (and the JWT `org` claim
      // it produces) is the org SLUG, not the id. auth-sync looks
      // up Organization by slug; passing the UUID here causes it
      // to create a phantom Organization with slug=name=UUID for
      // the invitee on their first login.
      org: me.orgSlug,
    };
    if (dto.firstName !== undefined) input.firstName = dto.firstName;
    if (dto.lastName !== undefined) input.lastName = dto.lastName;
    if (dto.orgRole !== undefined) input.orgRole = dto.orgRole;
    return this.kc.createUser(input).then(
      async (created) => {
        await this.note(me, 'user.invite', created.id, 'succeeded', {
          role: dto.orgRole ?? 'viewer',
        });
        return created;
      },
      async (err: unknown) => {
        if (isMultiTenant() && err instanceof AccountExistsException) {
          return this.inviteOfTakenAddress(me, input);
        }
        await this.note(me, 'user.invite', '', 'failed', { role: dto.orgRole ?? 'viewer' });
        throw err;
      },
    );
  }

  /**
   * Many organizations: an invite whose username or email already has
   * an account. Accounts are shared by the whole install, so the answer
   * names the caller's own organization only. Either way nothing is
   * created, changed or sent.
   *
   * - The account is in the caller's organization: 409 already_member.
   * - Otherwise: 409 address_unavailable, with neutral words.
   */
  private async inviteOfTakenAddress(
    me: AuthUser,
    input: Parameters<typeof this.kc.createUser>[0],
  ): Promise<never> {
    const role = input.orgRole ?? 'viewer';
    let inOrg: boolean;
    try {
      inOrg = await this.accountInCallerOrg(me, input.username, input.email);
    } catch (err) {
      await this.note(me, 'user.invite', '', 'failed', { role });
      throw err;
    }
    const code = inOrg ? 'already_member' : 'address_unavailable';
    await this.note(me, 'user.invite', '', 'denied', { role, code });
    throw new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      code,
      message:
        code === 'already_member'
          ? 'This person is already a member of your organization.'
          : 'This address cannot be invited. Ask the person to contact support.',
    });
  }

  /** Whether an account with this username or email is in the caller's organization. */
  private async accountInCallerOrg(me: AuthUser, username: string, email: string): Promise<boolean> {
    const local = await this.prisma.user.findFirst({
      where: {
        orgId: me.orgId,
        OR: [
          { username: { equals: username, mode: 'insensitive' } },
          { email: { equals: email, mode: 'insensitive' } },
        ],
      },
      select: { id: true },
    });
    if (local) return true;
    // Invited but never signed in: only Keycloak knows them.
    const accounts = await this.kc.findAccountsByUsernameOrEmail(username, email);
    return accounts.some((a) => keycloakAccountInOrg(a, me));
  }

  @Patch(':id')
  async update(
    @CurrentUser() me: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
  ): Promise<AdminUserRep> {
    // #133 / #134: every potential lockout / take-over pathway flows
    // through this PATCH, so the gating lives here. The helper reads
    // the target's local row + protected flag, compares against the
    // caller's identity, and throws BadRequestException / Forbidden
    // before the Keycloak write happens. Mutations that don't change
    // role / enabled / autoDisableAt skip the count + self checks
    // (a name edit doesn't lock anyone out).
    //
    // Conditional-spread the optional keys because the project's
    // exactOptionalPropertyTypes treats `?:` as "may be omitted",
    // not "may be undefined".
    if (hostRoutingEnabled()) return this.updateMember(me, id, dto);
    const intent: Parameters<typeof this.assertMutationAllowed>[2] = {};
    if (dto.orgRole !== undefined) intent.orgRole = dto.orgRole;
    if (dto.enabled !== undefined) intent.enabled = dto.enabled;
    if (dto.autoDisableAt !== undefined) intent.autoDisableAt = dto.autoDisableAt;
    const { localUser: target } = await this.assertMutationAllowed(me, id, intent);

    // Drop any undefined optional keys so the service's read-modify-
    // write logic doesn't overwrite existing values with undefined.
    const patch: Parameters<typeof this.kc.updateUser>[1] = {};
    if (dto.firstName !== undefined) patch.firstName = dto.firstName;
    if (dto.lastName !== undefined) patch.lastName = dto.lastName;
    if (dto.email !== undefined) patch.email = dto.email;
    if (dto.enabled !== undefined) patch.enabled = dto.enabled;
    if (dto.orgRole !== undefined) patch.orgRole = dto.orgRole;

    // autoDisableAt (#85) lives on our local user row, not in
    // Keycloak. Persist it BEFORE the Keycloak update so a
    // failure on the Keycloak side doesn't strand the local
    // change. Org admins are refused to avoid lockout: setting
    // an auto-disable on the only admin would brick the org.
    //
    // We resolve the local row by username, not by `id`. Seeded
    // users carry a different local user.id than their Keycloak
    // sub (auth-sync upserts by username and never rewrites the
    // id), so a path lookup by Keycloak id misses for any user
    // whose local row predated Keycloak. Username is stable in
    // both systems.
    if (dto.autoDisableAt !== undefined) {
      const kcUser = await this.kc.getUser(id);
      if (!kcUser?.username) throw new NotFoundException('User not found');
      const localUser = await this.prisma.user.findFirst({
        where: { username: kcUser.username, orgId: me.orgId },
        select: { id: true, orgRole: true, orgId: true },
      });
      const targetRole = dto.orgRole ?? localUser?.orgRole;
      if (dto.autoDisableAt !== null && targetRole === 'admin') {
        throw new BadRequestException(
          'Auto-disable cannot be set on an org admin. Demote the user first.',
        );
      }
      const nextAutoDisable =
        dto.autoDisableAt === null ? null : new Date(dto.autoDisableAt);
      // If the admin is setting (or leaving) an auto-disable
      // timestamp that is already in the past, force the Keycloak
      // `enabled` flag off in the same patch. Without this, the
      // SSO login flow keeps succeeding until the housekeeping
      // cron next runs (which may be never if the org has not
      // turned scheduled housekeeping on). The auth-sync layer
      // would still 401 every API call from such a user, but the
      // UX is broken: they sign in to portal-web cleanly and only
      // hit the gate the moment a portal-api request fires. This
      // closes that gap so "auto-disable on May 8" actually
      // blocks the May 9 sign-in regardless of cron state.
      // Skipped when the admin is also explicitly toggling the
      // enabled flag in this same request, so a deliberate
      // "re-enable but keep the date" stays as the admin asked.
      if (
        nextAutoDisable !== null &&
        nextAutoDisable.getTime() <= Date.now() &&
        patch.enabled === undefined
      ) {
        patch.enabled = false;
      }
      if (localUser) {
        if (localUser.orgId !== me.orgId) {
          throw new NotFoundException('User not found');
        }
        await this.prisma.user.update({
          where: { id: localUser.id },
          data: { autoDisableAt: nextAutoDisable },
        });
        this.authSync.invalidate(localUser.id);
      } else {
        // Genuinely no local row (user has never signed in).
        // Bootstrap one so the auto-disable timer is persisted;
        // auth-sync will pick this row up on first login because
        // it keys on username.
        const fullName =
          [kcUser.firstName, kcUser.lastName]
            .filter((s): s is string => typeof s === 'string' && s.length > 0)
            .join(' ') || kcUser.username;
        await this.prisma.user.create({
          data: {
            id,
            orgId: me.orgId,
            username: kcUser.username,
            email: kcUser.email ?? '',
            fullName,
            orgRole: dto.orgRole ?? 'viewer',
            autoDisableAt: nextAutoDisable,
          },
        });
      }
    }
    // API keys and scheduled scripts never ask Keycloak, so the local
    // row has to follow. Changes that take access away are written
    // before the Keycloak call, so a Keycloak failure leaves the
    // account with less access rather than more. Changes that give
    // access back are written after Keycloak accepts them.
    const demotes =
      target !== null &&
      dto.orgRole !== undefined &&
      ROLE_RANK[dto.orgRole] < ROLE_RANK[target.orgRole];
    if (target && ((demotes && dto.orgRole !== undefined) || patch.enabled === false)) {
      await this.takeAccessAway(me, target, demotes ? dto.orgRole : undefined, patch.enabled === false);
    }
    if (target && (demotes || patch.enabled === false)) {
      this.authSync.invalidate(target.id);
    }

    let kcUserAfter: KeycloakUserRep;
    try {
      kcUserAfter = await this.kc.updateUser(id, patch);
    } catch (err) {
      if (dto.orgRole !== undefined) {
        await this.note(me, 'user.role', id, 'failed', { role: dto.orgRole });
      }
      if (dto.enabled !== undefined || patch.enabled !== undefined) {
        await this.note(me, 'user.enabled', id, 'failed', {
          enabled: patch.enabled === true,
        });
      }
      if (dto.autoDisableAt !== undefined) {
        await this.note(me, 'user.auto_disable', id, 'failed', {
          cleared: dto.autoDisableAt === null,
        });
      }
      throw err;
    }
    if (target) {
      if (dto.orgRole !== undefined && !demotes) {
        await this.prisma.user.update({
          where: { id: target.id },
          data: { orgRole: dto.orgRole },
        });
      }
      if (patch.enabled === true) {
        await enableLocalAccount(this.prisma, target.id);
      }
      this.authSync.invalidate(target.id);
    }
    // Enrich with the local-only fields so the FE row update gets a
    // complete AdminUserRep (matches what /admin/users list returns).
    // Without this, the dialog's spread merge keeps the stale
    // autoDisableAt from before the save and the picker re-opens
    // empty even though the DB has the new value.
    const username = kcUserAfter.username ?? '';
    const local = username
      ? await this.prisma.user.findFirst({
          where: { username },
          select: {
            lastSeenAt: true,
            autoDisableAt: true,
            isProtected: true,
          },
        })
      : null;
    if (dto.orgRole !== undefined) {
      await this.note(me, 'user.role', id, 'succeeded', { role: dto.orgRole });
    }
    if (dto.enabled !== undefined || patch.enabled !== undefined) {
      await this.note(me, 'user.enabled', id, 'succeeded', {
        enabled: patch.enabled === true,
      });
    }
    if (dto.autoDisableAt !== undefined) {
      await this.note(me, 'user.auto_disable', id, 'succeeded', {
        cleared: dto.autoDisableAt === null,
      });
    }
    return {
      ...kcUserAfter,
      lastSeenAt: local?.lastSeenAt?.toISOString() ?? null,
      autoDisableAt: local?.autoDisableAt?.toISOString() ?? null,
      isProtected: local?.isProtected ?? false,
    };
  }

  /**
   * Remove a user from both Keycloak and the local mirror. Idempotent
   * with respect to Keycloak: a user that's already missing upstream
   * (dev-realm reset, prior partial delete, manual cleanup) is treated
   * as success and we still purge our local row. The local cleanup
   * keys on USERNAME so seeded accounts -- whose local user.id differs
   * from the Keycloak sub -- get cleaned up too.
   *
   * If the user has no Keycloak entry AND no local row matching by id
   * or username, we 404 the caller; this preserves the "operating on
   * a thing that doesn't exist" semantics for the rare malicious /
   * stale path while making the common case (just-purged user) work.
   */
  @Delete(':id')
  @HttpCode(204)
  async remove(
    @CurrentUser() me: AuthUser,
    @Param('id') id: string,
  ): Promise<void> {
    if (hostRoutingEnabled()) return this.removeMember(me, id);
    // #133 / #134: delete is a special-case "demote and then erase";
    // gate it through the same self / sole-admin / protected checks.
    // We model delete as "would remove an active admin" so the
    // sole-admin floor catches it the same way demote does.
    try {
      await this.assertMutationAllowed(me, id, { kind: 'delete' });
    } catch (err) {
      // A user already removed in Keycloak 404s in the guard, which
      // made the local-only cleanup below unreachable. Allow it for a
      // local row of this org that is not protected and not the caller.
      if (!(err instanceof NotFoundException)) throw err;
      const ghost = await this.prisma.user
        .findFirst({ where: { id }, select: { id: true, orgId: true, isProtected: true } })
        .catch(() => null);
      if (!ghost || ghost.orgId !== me.orgId || ghost.isProtected || ghost.id === me.id) {
        throw err;
      }
    }

    // First try to grab the Keycloak record so we know the username
    // for local cleanup. Either the user is there (we'll delete) or
    // they aren't (we'll fall through to local cleanup by id alone).
    let username: string | null = null;
    try {
      const kc = await this.kc.getUser(id);
      username = kc.username ?? null;
    } catch {
      // Treat any failure as "not in Keycloak"; if it was a real
      // upstream / token error the local cleanup path is still safe
      // and the next admin action will surface the auth issue.
    }

    // Local row: by id first (the modern path where local user.id ===
    // Keycloak sub), then by username (seeded users have different
    // ids, see docs/data-model.md).
    const local =
      (await this.prisma.user.findFirst({ where: { id, kind: 'person' } }).catch(() => null)) ??
      (username ? await this.prisma.user.findFirst({ where: { username, kind: 'person' } }) : null);

    if (local) {
      // Items and groups point at their owner with ON DELETE RESTRICT,
      // so the local delete would fail after Keycloak had already
      // dropped the account. Refuse before touching anything. Items in
      // the trash count too: they still have an owner.
      const [ownedItems, ownedGroups] = await Promise.all([
        this.prisma.item.count({ where: { ownerId: local.id } }),
        this.prisma.group.count({ where: { ownerId: local.id } }),
      ]);
      if (ownedItems > 0 || ownedGroups > 0) {
        await this.note(me, 'user.delete', id, 'failed');
        throw new ConflictException(
          `This user still owns ${ownedItems} item(s), counting any in the trash, ` +
            `and ${ownedGroups} group(s). Reassign them to someone else first.`,
        );
      }
      // Lock the account out locally before anything else, so a
      // failure further down never leaves working API keys behind.
      await this.takeAccessAway(me, local, undefined, true);
      this.authSync.invalidate(local.id);
    }

    let deletedUpstream = false;
    try {
      await this.kc.deleteUser(id);
      deletedUpstream = true;
    } catch (err) {
      // 404 from Keycloak is the dev-realm-reset case: nothing to
      // delete upstream, fall through and clean up our side. Anything
      // else is a real failure -- bubble up.
      if (!(err instanceof NotFoundException)) {
        throw err;
      }
    }

    let deletedLocal = false;
    if (local) {
      try {
        await this.prisma.user.delete({ where: { id: local.id } });
      } catch {
        // Something came to point at the row after the check above
        // (an item created in between). Keep the row as a deleted
        // tombstone instead of failing half way: sign-in and keys are
        // already refused for it.
        await this.prisma.user.update({
          where: { id: local.id },
          data: { deletedAt: new Date() },
        });
      }
      this.authSync.invalidate(local.id);
      deletedLocal = true;
    }

    // If neither side had the user, surface a 404 so the caller knows
    // they were operating on a fully ghost row -- the UI can refresh
    // its list to re-sync.
    if (!deletedUpstream && !deletedLocal) {
      await this.note(me, 'user.delete', id, 'failed');
      throw new NotFoundException(
        `User ${id} not found in Keycloak or local store.`,
      );
    }
    await this.note(me, 'user.delete', id, 'succeeded');
  }

  /**
   * Trigger Keycloak's "required actions" email flow. Default set
   * resets the password and asks the user to verify their email.
   */
  @Post(':id/reset-password')
  @HttpCode(204)
  async resetPassword(
    @CurrentUser() me: AuthUser,
    @Param('id') id: string,
  ): Promise<void> {
    if (hostRoutingEnabled()) {
      // The password belongs to the person's login, which may open
      // other organizations too. Only they can reset it. Another org's
      // member answers like a missing one.
      await this.loadMember(me, id);
      throw new ForbiddenException(
        'A password belongs to the person\'s own login. They can reset it from the sign-in page.',
      );
    }
    // #134: a protected user's password is theirs alone -- never
    // reset by another admin (including the protected user
    // themselves through this UI). If the protected user genuinely
    // needs a reset they go through the Keycloak Account Console
    // directly. This closes the "tester clicks Reset on the master
    // admin's row and now owns the inbox-bound reset link" path.
    const target = await this.loadTarget(me, id);
    if (target.localUser?.isProtected) {
      throw new ForbiddenException(
        'This account is protected; password reset is not available through the admin UI.',
      );
    }
    // While the provider is required the emergency admin's password is the
    // only way in if the provider is down, and a reset link to a mailbox
    // someone else controls would hand it over. Only that person changes it.
    if (target.localUser && !target.isSelf) {
      const rules = await readAdminRules(this.prisma, me.orgId);
      if (rules.required !== null && isEmergencyAccount(rules, target.localUser)) {
        await this.note(me, 'user.password_reset', id, 'denied');
        throw new ForbiddenException(
          "While the provider is required, only the emergency admin can change that password. Ask them to change it from their own account page.",
        );
      }
    }
    await this.kc.sendExecuteActionsEmail(id, [
      'UPDATE_PASSWORD',
      'VERIFY_EMAIL',
    ]);
    await this.note(me, 'user.password_reset', id, 'succeeded');
  }

  /**
   * Per-user access dump for admins (#89). Returns every item the
   * target user can see, categorised by HOW they see it (owner /
   * direct share / via group / org-wide / public), plus their
   * group memberships. Used by the "View access" dialog on
   * /admin/users for both routine audit and the troubleshooting
   * case where someone says "I can't see X" -- the admin can
   * confirm in one place.
   *
   * Org isolation: the calling admin is restricted to their own
   * org. We refuse the request when the target user's orgId
   * doesn't match the caller's, so an admin in org A can't probe
   * a user in org B even by guessing UUIDs.
   *
   * Truncation: each list is capped at MAX_ROWS rows. The flags
   * on `truncated` let the UI hint "more rows hidden". Power
   * users with thousands of shares would otherwise blow the
   * dialog past the point of usability.
   */
  @Get(':id/access')
  async access(
    @CurrentUser() me: AuthUser,
    @Param('id') id: string,
  ): Promise<UserAccessResponse> {
    const MAX_ROWS = 200;
    // Resolve the local user via Keycloak username, not the path
    // :id. Seeded accounts have a local user.id that doesn't equal
    // the Keycloak sub (auth-sync upserts by username and never
    // rewrites the id), so an id-based lookup misses for any user
    // who existed before they first signed in. Username is the
    // stable join key.
    const hosted = hostRoutingEnabled();
    const kcUser = hosted ? null : await this.kc.getUser(id).catch(() => null);
    if (!hosted && !kcUser?.username) throw new NotFoundException('User not found');
    const target = await this.prisma.user.findFirst({
      where: hosted
        ? { id, orgId: me.orgId, deletedAt: null, kind: 'person' }
        : { username: kcUser!.username, orgId: me.orgId, kind: 'person' },
      select: {
        id: true,
        username: true,
        email: true,
        fullName: true,
        orgId: true,
        orgRole: true,
      },
    });
    // Same org gate as get(). Without it, the no-local-row branch
    // below handed out the name and email of any realm user.
    if (hosted ? !target : !inCallerOrg(me, kcUser!, target?.orgId)) {
      throw new NotFoundException('User not found');
    }
    if (!target) {
      if (!kcUser) throw new NotFoundException('User not found');
      // Genuinely never signed in -- Keycloak has the user but no
      // local row exists. Return a friendly empty bundle so the UI
      // can render "no portal activity yet" instead of a 404.
      const fullName =
        [kcUser.firstName, kcUser.lastName]
          .filter((s): s is string => typeof s === 'string' && s.length > 0)
          .join(' ') || null;
      return {
        user: {
          id,
          username: kcUser.username,
          fullName,
          email: kcUser.email ?? '',
          orgRole: 'viewer',
        },
        owned: [],
        directShared: [],
        groupShared: [],
        orgAccessibleCount: 0,
        publicAccessibleCount: 0,
        groups: [],
        truncated: { owned: false, directShared: false, groupShared: false },
        maxRows: MAX_ROWS,
        neverSignedIn: true,
      };
    }
    if (target.orgId !== me.orgId) {
      throw new NotFoundException('User not found');
    }

    // Resolve group memberships once: we need them both for the
    // "groups this user is in" tab AND to look up which items they
    // can see via group shares. Excludes soft-deleted groups: they
    // don't grant access in auth-sync either.
    // Group's display field is `title` in the schema; the UI
    // calls it "name" for clarity, so we map at the response edge.
    const memberships = await this.prisma.groupMember.findMany({
      where: { userId: target.id, group: { deletedAt: null } },
      select: {
        role: true,
        group: {
          select: {
            id: true,
            title: true,
            description: true,
            _count: { select: { members: true } },
          },
        },
      },
      orderBy: { group: { title: 'asc' } },
    });
    const groupIds = memberships.map((m) => m.group.id);

    // Run the four item queries in parallel. Each is bounded at
    // MAX_ROWS + 1 so we can detect truncation cheaply.
    const itemSelect = {
      id: true,
      title: true,
      type: true,
      access: true,
      updatedAt: true,
    } as const;
    const [owned, directShared, groupShared, orgCount, publicCount] =
      await Promise.all([
        this.prisma.item.findMany({
          where: {
            ownerId: target.id,
            orgId: target.orgId,
            deletedAt: null,
          },
          select: itemSelect,
          orderBy: { updatedAt: 'desc' },
          take: MAX_ROWS + 1,
        }),
        this.prisma.itemShare.findMany({
          where: {
            principalType: 'user',
            principalId: target.id,
            item: { orgId: target.orgId, deletedAt: null },
          },
          select: {
            permission: true,
            expiresAt: true,
            item: { select: itemSelect },
          },
          orderBy: { item: { updatedAt: 'desc' } },
          take: MAX_ROWS + 1,
        }),
        groupIds.length === 0
          ? Promise.resolve([])
          : this.prisma.itemShare.findMany({
              where: {
                principalType: 'group',
                principalId: { in: groupIds },
                item: { orgId: target.orgId, deletedAt: null },
              },
              select: {
                permission: true,
                expiresAt: true,
                principalId: true,
                item: { select: itemSelect },
              },
              orderBy: { item: { updatedAt: 'desc' } },
              take: MAX_ROWS + 1,
            }),
        // Org-wide / public counts: just numbers. Enumerating them
        // would dwarf the response and the admin can't revoke them
        // per-user anyway (item-level setting).
        this.prisma.item.count({
          where: { access: 'org', orgId: target.orgId, deletedAt: null },
        }),
        // Counted like the lists the user sees, so the number never
        // covers another organization's items.
        this.prisma.item.count({
          where: scopedWhere({ access: 'public', deletedAt: null }, ownOrgListScope(target)),
        }),
      ]);

    // Merge group shares by item: a single item can be shared to
    // multiple groups the user belongs to. Collapse to one row per
    // item with the via-groups list so the UI doesn't show duplicate
    // rows.
    const groupNameById = new Map(
      memberships.map((m) => [m.group.id, m.group.title]),
    );
    const groupSharedByItem = new Map<
      string,
      {
        item: typeof groupShared[number]['item'];
        permission: string;
        expiresAt: Date | null;
        viaGroups: Array<{ id: string; name: string }>;
      }
    >();
    for (const row of groupShared) {
      const existing = groupSharedByItem.get(row.item.id);
      const groupName = groupNameById.get(row.principalId) ?? row.principalId;
      if (existing) {
        existing.viaGroups.push({ id: row.principalId, name: groupName });
        // Promote permission to the highest of the group shares so
        // the UI label reflects what the user can actually do; we
        // mirror the SharePermission ordering used elsewhere
        // (view < download < edit < admin).
        if (
          permissionRank(row.permission) > permissionRank(existing.permission)
        ) {
          existing.permission = row.permission;
        }
        if (
          existing.expiresAt &&
          (!row.expiresAt || row.expiresAt > existing.expiresAt)
        ) {
          existing.expiresAt = row.expiresAt;
        }
      } else {
        groupSharedByItem.set(row.item.id, {
          item: row.item,
          permission: row.permission,
          expiresAt: row.expiresAt,
          viaGroups: [{ id: row.principalId, name: groupName }],
        });
      }
    }

    // Per-item de-duplication: an item should only appear once,
    // under its strongest access path. Order: owner > direct share
    // > group share. A user who owns an item gains nothing from a
    // group share or a direct share to themselves -- showing those
    // redundant rows just clutters the dialog and confuses the
    // "what does revoking this share/group do?" mental model.
    const ownedIds = new Set(owned.map((i) => i.id));
    const directIds = new Set(directShared.map((s) => s.item.id));
    const filteredDirectShared = directShared.filter(
      (s) => !ownedIds.has(s.item.id),
    );
    const filteredGroupShared = Array.from(groupSharedByItem.values()).filter(
      (g) => !ownedIds.has(g.item.id) && !directIds.has(g.item.id),
    );

    return {
      user: {
        id: target.id,
        username: target.username,
        fullName: target.fullName ?? null,
        email: target.email,
        orgRole: target.orgRole,
      },
      owned: owned.slice(0, MAX_ROWS).map((i) => ({
        id: i.id,
        title: i.title,
        type: i.type,
        access: i.access,
        updatedAt: i.updatedAt.toISOString(),
      })),
      directShared: filteredDirectShared.slice(0, MAX_ROWS).map((s) => ({
        id: s.item.id,
        title: s.item.title,
        type: s.item.type,
        access: s.item.access,
        updatedAt: s.item.updatedAt.toISOString(),
        permission: s.permission,
        expiresAt: s.expiresAt?.toISOString() ?? null,
      })),
      groupShared: filteredGroupShared.slice(0, MAX_ROWS).map((g) => ({
        id: g.item.id,
        title: g.item.title,
        type: g.item.type,
        access: g.item.access,
        updatedAt: g.item.updatedAt.toISOString(),
        permission: g.permission,
        expiresAt: g.expiresAt?.toISOString() ?? null,
        viaGroups: g.viaGroups,
      })),
      orgAccessibleCount: orgCount,
      publicAccessibleCount: publicCount,
      groups: memberships.map((m) => ({
        id: m.group.id,
        name: m.group.title,
        description: m.group.description ?? null,
        memberRole: m.role,
        memberCount: m.group._count.members,
      })),
      truncated: {
        owned: owned.length > MAX_ROWS,
        directShared: filteredDirectShared.length > MAX_ROWS,
        groupShared: filteredGroupShared.length > MAX_ROWS,
      },
      maxRows: MAX_ROWS,
      neverSignedIn: false,
    };
  }

  // ----------------------------------------------------------------
  // #133 / #134: lockout + take-over guards
  // ----------------------------------------------------------------

  /** A member row of the caller's org. Any other id answers like a missing one. */
  private async loadMember(me: AuthUser, id: string): Promise<MemberRow> {
    const row = isUuidShape(id)
      ? await this.prisma.user.findFirst({ where: { id, orgId: me.orgId, deletedAt: null, kind: 'person' } })
      : null;
    if (!row) throw new NotFoundException('User not found');
    return row;
  }

  /**
   * Organizations with their own addresses: role, on/off and the
   * auto-disable date change on this organization's member row only.
   * Name, e-mail and password belong to the person's login, which may
   * open other organizations, so an org admin cannot change them.
   */
  private async updateMember(
    me: AuthUser,
    id: string,
    dto: UpdateUserDto,
  ): Promise<AdminUserRep> {
    if (dto.firstName !== undefined || dto.lastName !== undefined || dto.email !== undefined) {
      throw new BadRequestException(
        "Name and e-mail belong to the person's own login. They change them in their account settings.",
      );
    }
    const intent: Parameters<typeof this.assertMutationAllowed>[2] = {};
    if (dto.orgRole !== undefined) intent.orgRole = dto.orgRole;
    if (dto.enabled !== undefined) intent.enabled = dto.enabled;
    if (dto.autoDisableAt !== undefined) intent.autoDisableAt = dto.autoDisableAt;
    const { localUser: target } = await this.assertMutationAllowed(me, id, intent);
    if (!target) throw new NotFoundException('User not found');

    let nextAutoDisable: Date | null | undefined;
    let enabled = dto.enabled;
    if (dto.autoDisableAt !== undefined) {
      const targetRole = dto.orgRole ?? target.orgRole;
      if (dto.autoDisableAt !== null && targetRole === 'admin') {
        throw new BadRequestException(
          'Auto-disable cannot be set on an org admin. Demote the user first.',
        );
      }
      nextAutoDisable = dto.autoDisableAt === null ? null : new Date(dto.autoDisableAt);
      if (nextAutoDisable !== null && nextAutoDisable.getTime() <= Date.now() && enabled === undefined) {
        enabled = false;
      }
    }
    const demotes = dto.orgRole !== undefined && ROLE_RANK[dto.orgRole] < ROLE_RANK[target.orgRole];
    // Taking access away is written first, giving it back last, as in
    // the single-organization path.
    if ((demotes && dto.orgRole !== undefined) || enabled === false) {
      await this.takeAccessAway(me, target, demotes ? dto.orgRole : undefined, enabled === false);
    }
    this.authSync.invalidate(target.id);
    if (dto.orgRole !== undefined && !demotes) {
      await this.prisma.user.update({ where: { id: target.id }, data: { orgRole: dto.orgRole } });
    }
    if (nextAutoDisable !== undefined) {
      await this.prisma.user.update({ where: { id: target.id }, data: { autoDisableAt: nextAutoDisable } });
    }
    if (enabled === true) await enableLocalAccount(this.prisma, target.id);
    this.authSync.invalidate(target.id);

    if (dto.orgRole !== undefined) await this.note(me, 'user.role', id, 'succeeded', { role: dto.orgRole });
    if (enabled !== undefined) await this.note(me, 'user.enabled', id, 'succeeded', { enabled });
    if (dto.autoDisableAt !== undefined) {
      await this.note(me, 'user.auto_disable', id, 'succeeded', { cleared: dto.autoDisableAt === null });
    }
    return memberRep(await this.loadMember(me, id));
  }

  /**
   * Organizations with their own addresses: remove the person from this
   * organization. Their login, and any other organization they belong
   * to, are not touched.
   */
  private async removeMember(me: AuthUser, id: string): Promise<void> {
    const { localUser: local } = await this.assertMutationAllowed(me, id, { kind: 'delete' });
    if (!local) throw new NotFoundException('User not found');
    const [ownedItems, ownedGroups] = await Promise.all([
      this.prisma.item.count({ where: { ownerId: local.id } }),
      this.prisma.group.count({ where: { ownerId: local.id } }),
    ]);
    if (ownedItems > 0 || ownedGroups > 0) {
      await this.note(me, 'user.delete', id, 'failed');
      throw new ConflictException(
        `This user still owns ${ownedItems} item(s), counting any in the trash, ` +
          `and ${ownedGroups} group(s). Reassign them to someone else first.`,
      );
    }
    await this.takeAccessAway(me, local, undefined, true);
    this.authSync.invalidate(local.id);
    try {
      await this.prisma.user.delete({ where: { id: local.id } });
    } catch {
      // Something points at the row. Keep it as a tombstone: sign-in
      // and keys are already refused for it. Sign-in answers as for a
      // stranger, and a new invitation brings the member back.
      // Assistant connections and group memberships go too, as they would with the row.
      await this.prisma.$transaction(async (tx) => {
        await tx.oauthGrant.updateMany({
          where: { userId: local.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.groupMember.deleteMany({ where: { userId: local.id } });
        await tx.user.update({ where: { id: local.id }, data: { deletedAt: new Date() } });
      });
    }
    this.authSync.invalidate(local.id);
    await this.note(me, 'user.delete', id, 'succeeded');
  }

  /**
   * Resolve a route-param user id to the Keycloak record and the
   * matching local user row (by username, since seeded accounts
   * have local id != Keycloak sub). Used by every mutation gate so
   * the protected flag + role count come from a single source of
   * truth instead of being re-fetched per call.
   *
   * Throws NotFoundException if neither side has the user. Returns
   * `localUser: null` for users who exist in Keycloak but have
   * never signed in (no local row yet) -- those users are by
   * definition not protected and not the master admin.
   */
  private async loadTarget(
    me: AuthUser,
    id: string,
  ): Promise<{
    kcUser: KeycloakUserRep;
    localUser: {
      id: string;
      orgId: string;
      orgRole: 'guest' | 'viewer' | 'contributor' | 'admin';
      isProtected: boolean;
      username: string;
    } | null;
    isSelf: boolean;
  }> {
    if (hostRoutingEnabled()) {
      const row = await this.loadMember(me, id);
      return {
        kcUser: memberRep(row),
        localUser: {
          id: row.id,
          orgId: row.orgId,
          orgRole: row.orgRole,
          isProtected: row.isProtected,
          username: row.username,
        },
        isSelf: row.id === me.id,
      };
    }
    const kcUser = await this.kc.getUser(id).catch((err: unknown) => {
      // The same answer as a user of another org, below.
      if (err instanceof NotFoundException) throw new NotFoundException('User not found');
      throw err;
    });
    if (!kcUser?.username) {
      throw new NotFoundException('User not found');
    }
    const localUser = await this.prisma.user.findFirst({
      where: { username: kcUser.username, orgId: me.orgId },
      select: {
        id: true,
        orgId: true,
        orgRole: true,
        isProtected: true,
        username: true,
      },
    });
    // Defense in depth: a target whose local row is in a different
    // org from the caller can't be touched, even if the AdminGuard
    // route was somehow reached cross-org. It answers like an unknown
    // id, the same as the GET routes.
    // A user who has never signed in has no local row, so the
    // Keycloak `org` attribute decides; same rule as the GET routes.
    if (!inCallerOrg(me, kcUser, localUser?.orgId)) {
      throw new NotFoundException('User not found');
    }
    // Self-identity check via username (stable across Keycloak sub
    // / local id mismatches that plague seeded users).
    const isSelf =
      kcUser.username === me.username ||
      (localUser !== null && localUser.username === me.username);
    return { kcUser, localUser, isSelf };
  }

  /**
   * Core gating helper. Inputs describe the intended mutation; the
   * helper throws if any of the following would happen:
   *
   *  1. The target is a protected user (master admin). No mutation
   *     against them is allowed through the API, ever, regardless
   *     of caller. Flag is set via direct DB only.
   *
   *  2. The mutation would demote / disable / delete the CALLER
   *     themselves. Self-demote / self-disable is the classic
   *     accidental-lockout footgun; we force the user to ask a
   *     different admin instead.
   *
   *  3. The mutation would leave the org with zero active admins.
   *     Active = orgRole='admin' AND enabled (Keycloak side) AND
   *     no past-due autoDisableAt. We count what the post-mutation
   *     world would look like; only refuse when it would be empty.
   *
   *  4. The mutation would create a new admin and the deploy is in
   *     public-testing mode (PORTAL_LOCK_ADMIN_TIER=true). Covers
   *     PATCH role->admin; the create-as-admin path is gated
   *     separately in invite().
   *
   * `intent.kind === 'delete'` is treated as a demote+disable; it
   * removes the user entirely so they no longer count as an admin.
   */
  /**
   * The local part of taking access away from a person: a lower role,
   * a turned-off account, or both. For an admin it runs under the
   * organization-wide admin lock and is refused when no other admin who can
   * get in would remain (the rule in `last-admin.ts`), so two administrators
   * removing each other at the same moment cannot leave the organization
   * with none. While the provider is required the emergency admin is refused
   * here too. The count in `assertMutationAllowed` is only an early, friendly
   * answer; this locked one decides, so do not remove it.
   */
  private async takeAccessAway(
    me: AuthUser,
    target: { id: string; orgRole: OrgRole; username?: string | null },
    lowerTo: OrgRole | undefined,
    disable: boolean,
  ): Promise<void> {
    const removesAdmin = target.orgRole === 'admin' && ((lowerTo !== undefined && lowerTo !== 'admin') || disable);
    await withAdminFloor(this.prisma, { orgId: me.orgId, guard: removesAdmin, target, protectEmergency: removesAdmin }, async (tx) => {
      if (lowerTo !== undefined) {
        await tx.user.update({ where: { id: target.id }, data: { orgRole: lowerTo } });
      }
      if (disable) await disableLocalAccount({ $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as never, target.id);
    });
  }

  private async assertMutationAllowed(
    me: AuthUser,
    targetId: string,
    intent: {
      orgRole?: 'guest' | 'viewer' | 'contributor' | 'admin';
      enabled?: boolean;
      autoDisableAt?: string | null;
      kind?: 'delete';
    },
  ): Promise<Awaited<ReturnType<AdminUsersController['loadTarget']>>> {
    const target = await this.loadTarget(me, targetId);
    const { localUser, isSelf } = target;
    await assertMayHaveGuest(this.prisma, me.orgId, intent.orgRole, localUser?.orgRole);

    // (1) Protected master admin: untouchable through any API
    // surface. The error message is intentionally generic so we
    // don't leak which accounts are flagged.
    if (localUser?.isProtected) {
      throw new ForbiddenException(
        'This account is protected and cannot be modified through the admin UI.',
      );
    }

    // What does the mutation do? Translate the intent fields into
    // a single "post-mutation snapshot" we can check the floor
    // against.
    const willDemote =
      intent.orgRole !== undefined &&
      intent.orgRole !== 'admin' &&
      localUser?.orgRole === 'admin';
    const willDisable = intent.enabled === false;
    const willAutoDisable =
      intent.autoDisableAt !== undefined &&
      intent.autoDisableAt !== null &&
      new Date(intent.autoDisableAt).getTime() <= Date.now();
    const willDelete = intent.kind === 'delete';
    const willPromoteToAdmin =
      intent.orgRole === 'admin' && localUser?.orgRole !== 'admin';

    // (4) Public-testing mode: no minting new admins. The invite()
    // path checks this separately for create; this catches promote.
    if (willPromoteToAdmin && isAdminTierLocked()) {
      throw new ForbiddenException(
        'This portal is in public-testing mode; new admin accounts cannot be created.',
      );
    }

    // (2) Self-* refusal. Calling out the action by name keeps the
    // error specific so the FE can disable the right control.
    if (isSelf) {
      if (willDemote) {
        throw new BadRequestException(
          'You cannot change your own role. Ask another admin to do this.',
        );
      }
      if (willDisable) {
        throw new BadRequestException(
          'You cannot disable your own account. Ask another admin to do this.',
        );
      }
      if (willAutoDisable) {
        throw new BadRequestException(
          'You cannot set an auto-disable date on your own account.',
        );
      }
      if (willDelete) {
        throw new BadRequestException(
          'You cannot delete your own account. Ask another admin to do this.',
        );
      }
    }

    // (3) Sole-admin floor. Skipped when the mutation doesn't
    // affect an admin (no demote / disable / delete / auto-disable
    // on an admin row). The existing autoDisableAt-on-admin guard
    // in update() still fires too -- redundant but safe.
    const wouldRemoveAdminCount =
      localUser?.orgRole === 'admin' &&
      (willDemote || willDisable || willAutoDisable || willDelete);
    if (wouldRemoveAdminCount && localUser) {
      // An early, friendly answer using the same rule as the locked check in
      // takeAccessAway, which is the one that decides.
      const rules = await readAdminRules(this.prisma, me.orgId);
      if (rules.required !== null && isEmergencyAccount(rules, localUser)) {
        throw new BadRequestException(EMERGENCY_PROTECTED_MESSAGE);
      }
      if (await leavesNoWorkingAdmin(this.prisma, me.orgId, localUser, rules)) {
        throw new BadRequestException(
          rules.required !== null
            ? 'Refusing to remove the last admin who can sign in through the provider. Another admin has to sign in through it first.'
            : 'Refusing to remove the last active admin in this organization. Promote another user to admin first.',
        );
      }
    }
    return target;
  }
}

/**
 * Whether a Keycloak user belongs to the calling admin's org.
 *
 * Two signals, both required to agree when both are present:
 *
 *  - The Keycloak `org` user-attribute (the JWT `org` claim). Invite
 *    writes `me.orgSlug` here. A pre-fix invite may still carry the
 *    org UUID; that matches `me.orgId` the same way auth-sync does.
 *  - The local user row's `orgId`, which is how `loadTarget` /
 *    `assertMutationAllowed` decide org for mutations.
 *
 * A hit on either signal is enough when the other is absent (an
 * invitee who has never signed in has no local row; a local row
 * whose attribute was never backfilled still belongs to its org).
 * A contradiction, or no signal at all, is not a match: realm users
 * from another org, and unscoped service accounts, stay out of the
 * response.
 */

/**
 * A paging parameter of the user list. Missing means the default;
 * anything but a whole number in range is a 400 (Number('x') used to
 * reach Keycloak as "NaN" and come back as a 502).
 */
export function parseListParam(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  maxValue: number,
): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new BadRequestException(`${name} must be a whole number.`);
  }
  return Math.min(Math.max(Number(raw), min), maxValue);
}

function inCallerOrg(
  me: AuthUser,
  kcUser: KeycloakUserRep,
  localOrgId: string | null | undefined,
): boolean {
  // Hosting many organizations: the Keycloak `org` attribute is not
  // trusted on its own. A person with no member row in the caller's
  // organization is not in it, whatever the attribute says.
  if (isMultiTenant() && localOrgId == null) return false;
  const kcOrg = keycloakOrgAttribute(kcUser);
  const kcMatches = keycloakAccountInOrg(kcUser, me);
  const kcConflicts = kcOrg !== undefined && !kcMatches;
  const localMatches = localOrgId != null && localOrgId === me.orgId;
  const localConflicts = localOrgId != null && localOrgId !== me.orgId;
  if (kcConflicts || localConflicts) return false;
  return kcMatches || localMatches;
}

/**
 * Read the public-testing-mode env flag. Looked up per call so a
 * deploy can flip it via env (compose restart) without rebuilding
 * the image. Truthy values: '1', 'true', 'yes', 'on' (case-
 * insensitive). Default is false: the portal acts as a normal
 * single-org private instance unless the operator explicitly opts
 * into testing mode.
 */
/**
 * Permission ordering for picking the "highest" permission across
 * multiple group shares of the same item. Mirrors the
 * SharePermission ladder used everywhere else in the codebase.
 */
function permissionRank(p: string): number {
  switch (p) {
    case 'view':
      return 1;
    case 'download':
      return 2;
    case 'edit':
      return 3;
    case 'admin':
      return 4;
    default:
      return 0;
  }
}

/**
 * Wire shape for GET /admin/users/:id/access. Kept colocated with
 * the controller so the frontend can import it from the BFF.
 */
export interface UserAccessResponse {
  user: {
    id: string;
    username: string;
    fullName: string | null;
    email: string;
    orgRole: 'guest' | 'viewer' | 'contributor' | 'admin';
  };
  /** Items this user owns. Cannot be revoked here: use reassign. */
  owned: Array<UserAccessItemRow>;
  /** Items shared directly to this user. Bulk-revocable. */
  directShared: Array<UserAccessItemRow & {
    permission: string;
    expiresAt: string | null;
  }>;
  /** Items the user can see because of group membership. The
   *  "via" list names every group that grants access; the UI
   *  routes the admin to the Groups tab to act on it. */
  groupShared: Array<UserAccessItemRow & {
    permission: string;
    expiresAt: string | null;
    viaGroups: Array<{ id: string; name: string }>;
  }>;
  /** How many additional items the user sees via access='org'.
   *  Not enumerated to keep the response small; admin can't
   *  revoke per-user anyway. */
  orgAccessibleCount: number;
  /** How many items the user sees because they're access='public'. */
  publicAccessibleCount: number;
  /** Group memberships. Bulk-revocable from the Groups tab. */
  groups: Array<{
    id: string;
    name: string;
    description: string | null;
    memberRole: string;
    memberCount: number;
  }>;
  truncated: {
    owned: boolean;
    directShared: boolean;
    groupShared: boolean;
  };
  /** Cap value the controller used; renders as "showing the most
   *  recent N" copy on the UI. */
  maxRows: number;
  /** True when the target user is in Keycloak but has never signed
   *  in to the portal. All lists are empty in this case; the UI
   *  should explain "no portal activity yet" rather than treating
   *  the empty result as ordinary. */
  neverSignedIn: boolean;
}

interface UserAccessItemRow {
  id: string;
  title: string;
  type: string;
  access: string;
  updatedAt: string;
}

type MemberRow = NonNullable<Awaited<ReturnType<PrismaService['user']['findFirst']>>>;

/** A member row in the shape the users page reads. */
function memberRep(row: MemberRow): AdminUserRep {
  const [firstName, ...rest] = row.fullName.split(' ');
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    ...(firstName ? { firstName } : {}),
    ...(rest.length ? { lastName: rest.join(' ') } : {}),
    fullName: row.fullName,
    enabled: row.disabledAt === null,
    createdTimestamp: row.createdAt.getTime(),
    attributes: { org_role: [row.orgRole] },
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    autoDisableAt: row.autoDisableAt?.toISOString() ?? null,
    isProtected: row.isProtected,
    localId: row.id,
  };
}

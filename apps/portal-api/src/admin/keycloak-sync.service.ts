// SPDX-License-Identifier: AGPL-3.0-or-later
import { isPlaceholderEmail, placeholderEmail } from '../auth/placeholder-email.js';
import { readIdpGroupMappings } from '../auth/idp-group-roles.js';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { OrgRole } from '@prisma/client';

import { AuthSyncService } from '../auth/auth-sync.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { startStartupTask } from './startup-retry.js';
import { KeycloakAdminService, type KeycloakUserRep } from './keycloak-admin.service.js';
import { disableLocalAccount, enableLocalAccount } from '../auth/account-disable.js';
import { adminAccessRisk } from '../auth/last-admin.js';
import { isMultiTenant } from '../common/tenancy.js';
import { hostRoutingEnabled } from '../common/tenant-host.js';
import { runAsSystem } from '../common/tenant-context.js';

/**
 * Eager Keycloak -> Prisma user mirror.
 *
 * Background. The Prisma `user` table is a mirror of the Keycloak
 * realm. Historically that mirror was populated lazily by
 * AuthSyncService on the first authenticated request from each user.
 * That worked while users only changed by signing in, but breaks the
 * moment a user is added to or removed from Keycloak without ever
 * logging in again:
 *
 *   - Newly seeded / invited users (Last login = "Never") didn't show
 *     up in the principal picker until they signed in for the first
 *     time, so an author couldn't share an item with them.
 *   - Users removed from Keycloak (or renamed via username swap) kept
 *     lingering in Prisma forever, surfacing as ghosts in the picker
 *     and as orphan principals on existing share rows.
 *
 * `reconcile()` closes that gap. It pages through every realm user,
 * upserts each into Prisma keyed on username (matching the auth-sync
 * key choice for seed-vs-IdP coexistence), and soft-deletes any
 * Prisma row whose realm entry is gone. Soft-delete (rather than
 * hard delete) keeps existing FKs valid: the user's items still
 * resolve, the share rows that pointed at them stay as audit
 * history, and a future "delete permanently" admin action can run
 * the existing reassign-then-cascade flow (#138).
 *
 * Triggered from three places:
 *   - portal-api boot (app.module bootstrap hook), so the picker is
 *     correct from the first page load even on a fresh process;
 *   - the housekeeping cron (hourly), so drift gets corrected
 *     between boots;
 *   - an admin "Sync now" button on /admin/users, for the impatient
 *     case where someone just invited a user and wants the picker
 *     to know about them right away.
 *
 * Idempotent and safe to call repeatedly. Failures (Keycloak
 * unreachable, admin client not configured) are logged and
 * swallowed: a stale mirror is preferable to a broken portal-api.
 */
@Injectable()
export class KeycloakSyncService implements OnApplicationBootstrap {
  /**
   * The sync mirrors a decision made in Keycloak, so it still turns the
   * account off, but it says so loudly when that leaves an organization
   * with no admin who can get in, or takes the emergency admin away while
   * the provider is required.
   */
  private async warnIfStrands(userId: string): Promise<void> {
    try {
      const who = await this.prisma.user.findFirst({
        where: { id: userId },
        select: { orgId: true, username: true, orgRole: true },
      });
      if (!who) return;
      const risk = await adminAccessRisk(this.prisma, who.orgId, { id: userId, username: who.username, orgRole: who.orgRole });
      if (risk === 'emergency') {
        this.log.warn(`Keycloak turned off the emergency admin of organization ${who.orgId} while the provider is required. Nobody can sign in with a password until another emergency admin is chosen.`);
      } else if (risk === 'last') {
        this.log.warn(`Keycloak turned off the last admin who can get in to organization ${who.orgId}. Give another admin access, or turn the account back on in Keycloak.`);
      }
    } catch {
      // A failed check must never stop the sync.
    }
  }

  private readonly log = new Logger(KeycloakSyncService.name);

  /**
   * Boot-time reconcile. Runs after every module is initialised so
   * the Prisma + KC services are both ready, and fires asynchronously
   * (not awaited) so a slow Keycloak doesn't tail-latency the api's
   * "ready to serve" moment. The picker uses a stale mirror until the
   * first run completes; this is the same delay as the cron-only
   * version, just front-loaded for the common case where an admin
   * just restarted the api specifically because they invited
   * someone.
   *
   * Failures here are non-fatal: if Keycloak is unreachable on boot,
   * the api still serves with whatever the mirror was at shutdown.
   * The next housekeeping cron tick (or admin "Sync now" click) will
   * pick the work back up.
   */
  onApplicationBootstrap(): void {
    // A run that is skipped (Keycloak refused the admin token, or was
    // not up yet) is tried again for a few minutes, so a deploy whose
    // admin scope lands just after this process starts still ends with
    // a filled-in user mirror.
    void startStartupTask({
      label: 'Keycloak user reconcile at boot',
      log: this.log,
      attempt: async () => {
        if (!this.kc.isConfigured()) return true;
        try {
          const result = await runAsSystem('boot:keycloak-reconcile', () => this.reconcileAll());
          return !result.skipped;
        } catch (err) {
          this.log.warn(`boot reconcile threw: ${err instanceof Error ? err.message : String(err)}`);
          return true;
        }
      },
      beforeRetry: () => this.kc.forgetAdminToken(),
    }).catch((err) => {
      this.log.warn(`boot reconcile threw: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * Per-page limit when calling Keycloak's /users endpoint.
   * Keycloak's default cap is 100; bumping past that requires
   * the realm-management `view-users` role which we already have.
   * Larger pages mean fewer round trips at the cost of one bigger
   * JSON parse; 200 is a good middle ground for realms up to
   * ~10k users where reconcile completes in a handful of pages.
   */
  private static readonly PAGE_SIZE = 200;

  /**
   * Soft cap on how many users we'll process in one reconcile run.
   * Keeps a runaway realm (or a misconfiguration that returns
   * bogus rows in a loop) from holding the event loop indefinitely.
   * If a realm legitimately exceeds this we'll log a warning and
   * truncate; the next run will keep the mirror consistent for
   * the prefix that fits.
   */
  private static readonly MAX_USERS_PER_RUN = 50_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly kc: KeycloakAdminService,
    private readonly authSync: AuthSyncService,
  ) {}

  /**
   * Reconcile the entire realm against Prisma. Returns counts so the
   * caller (boot hook, cron, admin button) can log or render them.
   * Throws nothing on the happy path; on Keycloak failure returns
   * `skipped: true` and logs.
   */
  reconcileAll(): ReturnType<KeycloakSyncService['reconcileAllInContext']> {
    // Sees every org's users and every org row: system work, whoever calls.
    return runAsSystem('keycloak-reconcile', () => this.reconcileAllInContext());
  }

  private async reconcileAllInContext(): Promise<{
    skipped: boolean;
    pagesScanned: number;
    realmUsersSeen: number;
    inserted: number;
    updated: number;
    softDeleted: number;
    skippedNoOrgAttr: number;
    skippedUnknownOrg: number;
    /**
     * Multi mode only: realm users whose local row belongs to another
     * org than their `org` attribute names. Left as they are.
     */
    skippedOrgMismatch?: number;
  }> {
    const multi = isMultiTenant();
    if (!this.kc.isConfigured()) {
      this.log.warn('reconcileAll skipped: Keycloak admin client is not configured');
      return {
        skipped: true,
        pagesScanned: 0,
        realmUsersSeen: 0,
        inserted: 0,
        updated: 0,
        softDeleted: 0,
        skippedNoOrgAttr: 0,
        skippedUnknownOrg: 0,
        ...(multi ? { skippedOrgMismatch: 0 } : {}),
      };
    }

    // Organizations with their own addresses: a realm user is a login,
    // not a member of any organization. See mirrorLoginFields.
    if (hostRoutingEnabled()) return this.mirrorLoginFields();

    const tStart = Date.now();
    let pagesScanned = 0;
    let realmUsersSeen = 0;
    let skippedNoOrgAttr = 0;
    let skippedUnknownOrg = 0;
    let skippedOrgMismatch = 0;
    let inserted = 0;
    let updated = 0;

    // Resolve org slug -> id once up front so per-user work is a
    // hash lookup, not a DB roundtrip per row.
    const orgs = await this.prisma.organization.findMany({
      select: { id: true, slug: true, idpGroupMappings: true },
    });
    const mappingsByOrg = new Map(
      orgs.map((o) => [o.id, readIdpGroupMappings(o.idpGroupMappings)]),
    );
    const orgIdBySlug = new Map(orgs.map((o) => [o.slug, o.id]));
    // Accounts invited before the slug fix carry the org's id in the
    // `org` attribute. auth-sync and the admin controller accept that
    // form, so reconcile has to as well; otherwise the user counts as
    // unseen and the soft-delete pass locks them out on every run.
    const orgIds = new Set(orgs.map((o) => o.id));
    // Every username the realm scan returned, whatever its attributes.
    // A row is only tombstoned when the realm has no such user at all.
    const seenInRealm = new Set<string>();

    // Track "username -> Keycloak id (sub)" we've seen across all
    // pages, scoped by org. We need this set at the end to identify
    // Prisma rows that no longer exist in the realm and should be
    // soft-deleted. Keyed by orgId to keep the soft-delete pass
    // org-scoped (a Prisma row in org A shouldn't be tombstoned
    // because realm scan didn't find their username in org B).
    const seenByOrg = new Map<string, Set<string>>();
    for (const orgId of orgIdBySlug.values()) seenByOrg.set(orgId, new Set());

    // Page through realm users. The listUsers helper accepts
    // first/max; we walk until a page returns fewer rows than the
    // page size, which is Keycloak's signal for "end of list".
    let first = 0;
    let pageCount = 0;
    while (realmUsersSeen < KeycloakSyncService.MAX_USERS_PER_RUN) {
      let page: KeycloakUserRep[];
      // Taken before the request: anything changed locally after this
      // moment is newer than what Keycloak is about to tell us.
      const fetchedAt = new Date();
      try {
        page = await this.kc.listUsers({
          first,
          max: KeycloakSyncService.PAGE_SIZE,
        });
      } catch (err) {
        this.log.warn(
          `reconcileAll: page ${pageCount} fetch failed (${
            err instanceof Error ? err.message : String(err)
          }); aborting run`,
        );
        return {
          skipped: true,
          pagesScanned,
          realmUsersSeen,
          inserted,
          updated,
          softDeleted: 0,
          skippedNoOrgAttr,
          skippedUnknownOrg,
          ...(multi ? { skippedOrgMismatch } : {}),
        };
      }
      pagesScanned++;
      pageCount++;
      if (page.length === 0) break;
      realmUsersSeen += page.length;

      // Multi mode: the org each page user's local row is in now, read
      // once per page, so a realm attribute never moves a user to
      // another org (see the check before the upsert below).
      const localByUsername = await this.localRowsFor(page);

      for (const kcUser of page) {
        seenInRealm.add(kcUser.username.toLowerCase());
        // Some users may legitimately be disabled (offboarding in
        // progress). They stay in the mirror so existing FKs / shares
        // can resolve their display name, and `enabled` is copied to
        // the local `disabled_at` below so API keys and scheduled
        // scripts follow a disable made in the Keycloak console.
        const orgSlug = readSingleAttr(kcUser, 'org');
        if (!orgSlug) {
          skippedNoOrgAttr++;
          continue;
        }
        const orgId = orgIdBySlug.get(orgSlug) ?? (orgIds.has(orgSlug) ? orgSlug : undefined);
        if (!orgId) {
          // The user is in a realm org we've never seen locally.
          // A deployment serves one organization, so in practice this
          // means the realm carries a group the portal was never told
          // about, or nobody from it has signed in yet, so Prisma has
          // not auto-created the row.
          // Skipping is correct: we can't reconcile a user against
          // an org we don't have a row for. Auth-sync will create
          // the org on the user's first real sign-in and the next
          // reconcile run will pick them up. In multi mode neither
          // path creates an org; provisioning does, so a user here
          // points at a realm org with no local row: an error.
          if (multi) {
            this.log.error(
              `reconcileAll: skipped user ${kcUser.id}: realm org ${JSON.stringify(orgSlug)} has no local organization`,
            );
          }
          skippedUnknownOrg++;
          continue;
        }

        // The sign-in method is a property of one session, which this pass
        // does not have, and a person dropped from every provider group
        // has no stored groups left to recognise them by. So in an org
        // that maps groups, an existing row keeps the role its last
        // sign-in set; auth-sync writes the role from each token, so a
        // role changed in the Keycloak console still arrives that way.
        // A new row takes the stored role.
        const keepsRole =
          localByUsername?.get(kcUser.username) !== undefined &&
          Object.keys(mappingsByOrg.get(orgId) ?? {}).length > 0;
        const role = readRole(kcUser);
        const fullName = combineName(kcUser.firstName, kcUser.lastName, kcUser.username);

        // Mirror auth-sync's choice: key by username so a seeded
        // row and a realm-authenticated row resolve to the same
        // local id. New rows adopt the Keycloak sub as the local
        // id so a freshly invited user gets the IdP's identifier
        // straight through.
        // Soft-delete handling: when we re-encounter a user whose
        // local row is currently tombstoned (deletedAt set), clear
        // the tombstone so they reappear in the picker. This
        // matters for the rename / temporary-disable flow.
        // auth-sync's placeholder for an account with no email, so the
        // two writers do not overwrite each other on every pass.
        const email = (isPlaceholderEmail(kcUser.email) ? undefined : kcUser.email) ?? placeholderEmail(kcUser.username);
        // Counted as seen before the write: a user whose row fails to
        // write below must not be tombstoned by the soft-delete pass.
        seenByOrg.get(orgId)?.add(kcUser.username.toLowerCase());
        // Multi mode: a row that already belongs to another org is not
        // moved and not updated. A disable made in Keycloak still
        // reaches it, so the mismatch cannot keep a user enabled.
        const local = localByUsername?.get(kcUser.username);
        if (multi && local && local.orgId !== orgId) {
          skippedOrgMismatch++;
          this.log.error(
            `reconcileAll: not moving user ${local.id} (${JSON.stringify(kcUser.username)}) from org ${local.orgId} to org ${orgId} named by its Keycloak attribute`,
          );
          if (kcUser.enabled === false && local.disabledAt === null) {
            await this.warnIfStrands(local.id);
            await disableLocalAccount(this.prisma, local.id);
            this.authSync.invalidate(local.id);
          }
          continue;
        }
        let result: Awaited<ReturnType<typeof this.prisma.user.upsert>>;
        try {
          result = await this.prisma.user.upsert({
            // Found by username first (a seeded row keeps its own id);
            // a new person is created with the Keycloak id.
            where: { id: local?.id ?? kcUser.id },
            update: {
              username: kcUser.username,
              subject: kcUser.id,
              email,
              fullName,
              ...(keepsRole ? {} : { orgRole: role }),
              // Multi mode never writes orgId on an update; the check
              // above skips a mismatch read on this page.
              ...(multi ? {} : { orgId }),
              // Clear tombstone if previously soft-deleted: the user
              // is back in the realm so they should be visible again.
              // Don't touch lastSeenAt here: this is a sync from
              // Keycloak metadata, not a real user request, and we
              // don't want to falsely refresh the activity signal.
              deletedAt: null,
            },
            create: {
              id: kcUser.id,
              subject: kcUser.id,
              orgId,
              username: kcUser.username,
              email,
              fullName,
              orgRole: role,
              // No lastSeenAt on create either: the user hasn't hit
              // the API yet from our perspective. Leaving it null
              // means /admin/housekeeping renders them as "Never"
              // which is the truth.
            },
          });
        } catch (err) {
          // One bad row (for example a user renamed in Keycloak whose
          // id is already taken locally) used to abort the whole run,
          // so later users and the soft-delete pass never ran.
          this.log.warn(
            `Keycloak sync skipped user ${kcUser.username}: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        // Multi mode, defense in depth: the row was created in another
        // org after this page's read. The update did not move it.
        if (multi && result.orgId !== orgId) {
          skippedOrgMismatch++;
          this.log.error(
            `reconcileAll: not moving user ${result.id} (${JSON.stringify(kcUser.username)}) from org ${result.orgId} to org ${orgId} named by its Keycloak attribute`,
          );
          continue;
        }

        // Keycloak is the source of truth for `enabled`. Disabling
        // revokes the user's keys; enabling clears the marker only.
        if (kcUser.enabled === false && result.disabledAt === null) {
          await this.warnIfStrands(result.id);
          await disableLocalAccount(this.prisma, result.id);
          this.authSync.invalidate(result.id);
        } else if (kcUser.enabled === true && result.disabledAt !== null) {
          // Only a disable older than this page. An admin may have
          // disabled the user after Keycloak answered.
          if (await enableLocalAccount(this.prisma, result.id, fetchedAt)) {
            this.authSync.invalidate(result.id);
          }
        }

        // The upsert helper doesn't tell us whether it inserted or
        // updated. We approximate by comparing createdAt to now:
        // a row whose createdAt is within the last second is
        // almost certainly a fresh insert.
        if (Date.now() - result.createdAt.getTime() < 1_000) inserted++;
        else updated++;

        if (first + page.indexOf(kcUser) >= KeycloakSyncService.MAX_USERS_PER_RUN) {
          this.log.warn(
            `reconcileAll: hit MAX_USERS_PER_RUN cap (${KeycloakSyncService.MAX_USERS_PER_RUN}); truncating`,
          );
          break;
        }
      }

      if (page.length < KeycloakSyncService.PAGE_SIZE) break;
      first += KeycloakSyncService.PAGE_SIZE;
    }

    // Soft-delete pass. For each org we processed, find Prisma users
    // whose username was NOT in the realm scan and mark them as
    // soft-deleted. Skip already-tombstoned rows so we don't
    // bump deletedAt on every run. We deliberately don't hard-delete:
    // FK references (items, share rows, group memberships) stay
    // valid, and a future admin action can purge for real.
    let softDeleted = 0;
    // Keycloak leaves client service-account users out of the user
    // list, so the scan never "sees" them. Without this set the pass
    // tombstoned them on every run (the snapshot tooling's
    // portal-api-admin account was locked out on each boot). If the
    // set cannot be read, skip the pass for this run: tombstoning on
    // a guess locks live accounts out, and the next run retries.
    let serviceAccounts: Set<string> | null;
    try {
      serviceAccounts = await this.kc.listServiceAccountUsernames();
    } catch (err) {
      serviceAccounts = null;
      this.log.warn(
        `reconcileAll: service-account lookup failed (${
          err instanceof Error ? err.message : String(err)
        }); skipping the soft-delete pass this run`,
      );
    }
    const serviceAccountNames = serviceAccounts ?? new Set<string>();
    const passOrgs = serviceAccounts ? seenByOrg : new Map<string, Set<string>>();
    for (const [orgId, seenUsernames] of passOrgs) {
      const candidates = await this.prisma.user.findMany({
        where: {
          orgId,
          deletedAt: null,
          // A service account has no realm account by design.
          kind: 'person',
          // An imported person who has not been invited has no realm
          // account yet. That is not "removed from the realm".
          pendingInviteAt: null,
        },
        select: { id: true, username: true },
      });
      const stale = candidates.filter((u) => {
        const name = u.username.toLowerCase();
        return !seenUsernames.has(name) && !seenInRealm.has(name) && !serviceAccountNames.has(name);
      });
      if (stale.length === 0) continue;
      const now = new Date();
      const result = await this.prisma.user.updateMany({
        where: { id: { in: stale.map((u) => u.id) } },
        data: { deletedAt: now },
      });
      softDeleted += result.count;
      // Drop cached JWT principals so a soft-deleted user cannot
      // keep calling the API for the rest of the auth-sync TTL
      // (SEC-jwt-deletedAt).
      for (const u of stale) this.authSync.invalidate(u.id);
      this.log.log(
        `reconcileAll: soft-deleted ${result.count} stale users in org ${orgId}: ${stale
          .map((u) => u.username)
          .join(', ')}`,
      );
    }

    const elapsed = Date.now() - tStart;
    this.log.log(
      `reconcileAll done in ${elapsed}ms: pages=${pagesScanned} realmUsers=${realmUsersSeen} inserted=${inserted} updated=${updated} softDeleted=${softDeleted} skipped(noOrg)=${skippedNoOrgAttr} skipped(unknownOrg)=${skippedUnknownOrg}${
        multi ? ` skipped(orgMismatch)=${skippedOrgMismatch}` : ''
      }`,
    );

    return {
      skipped: false,
      pagesScanned,
      realmUsersSeen,
      inserted,
      updated,
      softDeleted,
      skippedNoOrgAttr,
      skippedUnknownOrg,
      ...(multi ? { skippedOrgMismatch } : {}),
    };
  }

  /**
   * Organizations with their own addresses. Membership lives in the
   * member rows, so nothing here reads the realm's `org` or `org_role`
   * attributes, creates a row, moves one or tombstones one. It only
   * copies a login's own fields (e-mail, name) to the member rows
   * that carry its subject, and turns those rows off when the login is
   * turned off. A login turned back on does not turn a member row on:
   * an organization may have switched that member off itself.
   */
  private async mirrorLoginFields(): Promise<{
    skipped: boolean;
    pagesScanned: number;
    realmUsersSeen: number;
    inserted: number;
    updated: number;
    softDeleted: number;
    skippedNoOrgAttr: number;
    skippedUnknownOrg: number;
    skippedOrgMismatch?: number;
  }> {
    let pagesScanned = 0;
    let realmUsersSeen = 0;
    let updated = 0;
    let first = 0;
    while (realmUsersSeen < KeycloakSyncService.MAX_USERS_PER_RUN) {
      let page: KeycloakUserRep[];
      try {
        page = await this.kc.listUsers({ first, max: KeycloakSyncService.PAGE_SIZE });
      } catch (err) {
        this.log.warn(
          `reconcileAll: page ${pagesScanned} fetch failed (${
            err instanceof Error ? err.message : String(err)
          }); aborting run`,
        );
        return this.mirrorResult(true, pagesScanned, realmUsersSeen, updated);
      }
      pagesScanned++;
      if (page.length === 0) break;
      realmUsersSeen += page.length;
      const logins = new Map(page.map((u) => [u.id, u]));
      const rows = await this.prisma.user.findMany({
        where: { subject: { in: [...logins.keys()] } },
        select: { id: true, subject: true, email: true, fullName: true, disabledAt: true },
      });
      for (const row of rows) {
        const login = row.subject === null ? undefined : logins.get(row.subject);
        if (!login) continue;
        try {
          // A login with no e-mail leaves the row's e-mail as it is.
          const email = login.email ?? row.email;
          const fullName = combineName(login.firstName, login.lastName, login.username);
          let changed = false;
          if (email !== row.email || fullName !== row.fullName) {
            await this.prisma.user.update({ where: { id: row.id }, data: { email, fullName } });
            updated++;
            changed = true;
          }
          if (login.enabled === false && row.disabledAt === null) {
            await this.warnIfStrands(row.id);
            await disableLocalAccount(this.prisma, row.id);
            changed = true;
          }
          if (changed) this.authSync.invalidate(row.id);
        } catch (err) {
          this.log.warn(
            `Keycloak sync skipped member ${row.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (page.length < KeycloakSyncService.PAGE_SIZE) break;
      first += KeycloakSyncService.PAGE_SIZE;
    }
    this.log.log(
      `reconcileAll (member rows) pages=${pagesScanned} realmUsers=${realmUsersSeen} updated=${updated}`,
    );
    return this.mirrorResult(false, pagesScanned, realmUsersSeen, updated);
  }

  private mirrorResult(skipped: boolean, pagesScanned: number, realmUsersSeen: number, updated: number) {
    return {
      skipped,
      pagesScanned,
      realmUsersSeen,
      inserted: 0,
      updated,
      softDeleted: 0,
      skippedNoOrgAttr: 0,
      skippedUnknownOrg: 0,
      skippedOrgMismatch: 0,
    };
  }

  /**
   * The local rows for one page of realm users, by exact username (the
   * same match the sign-in path uses).
   */
  private async localRowsFor(
    page: KeycloakUserRep[],
  ): Promise<Map<string, { id: string; orgId: string; disabledAt: Date | null }>> {
    const rows = await this.prisma.user.findMany({
      where: { username: { in: page.map((u) => u.username) } },
      select: { id: true, username: true, orgId: true, disabledAt: true },
    });
    return new Map(rows.map((r) => [r.username, r]));
  }
}

/** Read a single-valued user attribute from Keycloak's array shape. */
function readSingleAttr(user: KeycloakUserRep, key: string): string | undefined {
  const arr = user.attributes?.[key];
  if (!Array.isArray(arr)) return undefined;
  const first = arr[0];
  return typeof first === 'string' && first.length > 0 ? first : undefined;
}

/**
 * Pull the user's org role from `attributes.org_role`, defaulting to
 * 'viewer' when absent. Translates the legacy 'publisher' value to
 * 'contributor' to match the renamed enum (#69), so a stale realm
 * export doesn't crash the upsert with an invalid enum value.
 */
function readRole(user: KeycloakUserRep): OrgRole {
  const raw = readSingleAttr(user, 'org_role');
  if (raw === 'publisher') return 'contributor';
  if (raw === 'admin' || raw === 'contributor' || raw === 'viewer') return raw;
  return 'viewer';
}

/**
 * Build a display name from Keycloak's first/last fields, falling
 * back to username when neither is set. Mirrors the helper in
 * KeycloakAdminService so the two upsert paths produce identical
 * fullName values.
 */
function combineName(
  first: string | undefined,
  last: string | undefined,
  username: string,
): string {
  const parts = [first, last].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0,
  );
  return parts.length > 0 ? parts.join(' ') : username;
}
